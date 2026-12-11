//! Backups and restores through a real SSH tunnel: a private, unprivileged `sshd` on a high
//! port, forwarding to a PostgreSQL server in Docker.
//!
//! Needs Docker, the `postgres:14` image and OpenSSH's `sshd` binary, so it is
//! ignored by default. Run it with:
//!
//!     cargo test -p pgbm-core --test ssh_e2e -- --ignored --nocapture

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use pgbm_core::backup::{BackupOptions, run_backup};
use std::sync::{Arc, Mutex};

use pgbm_core::events::{Event, Reporter};
use pgbm_core::restore::{RestoreOptions, run_restore};
use serde_json::json;

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn sh(cmd: &mut Command) -> std::process::Output {
    cmd.output().unwrap()
}

/// sshd plus a PostgreSQL container, both torn down on drop.
struct Lab {
    dir: PathBuf,
    ssh_port: u16,
    pg_port: u16,
    pg_name: String,
    sshd_pid: Option<u32>,
}

impl Lab {
    fn start() -> Self {
        // Tests run in parallel: one lab each.
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let tag = format!("pgbm-ssh-e2e-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let dir = std::env::temp_dir().join(&tag);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut lab = Lab { dir, ssh_port: free_port(), pg_port: free_port(), pg_name: tag, sshd_pid: None };

        for (key, pass) in [("host_key", ""), ("client_key", ""), ("pass_key", "hunter2")] {
            let out = sh(Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", pass, "-f"]).arg(lab.dir.join(key)));
            assert!(out.status.success(), "ssh-keygen");
        }
        let keys = [lab.read("client_key.pub"), lab.read("pass_key.pub")].concat();
        std::fs::write(lab.dir.join("authorized_keys"), keys).unwrap();

        let d = lab.dir.display();
        let config = format!(
            "Port {}\nListenAddress 127.0.0.1\nHostKey {d}/host_key\nPidFile {d}/sshd.pid\n\
             AuthorizedKeysFile {d}/authorized_keys\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n\
             UsePAM no\nStrictModes no\nAllowTcpForwarding yes\n",
            lab.ssh_port
        );
        std::fs::write(lab.dir.join("sshd_config"), config).unwrap();
        let sshd = ["/usr/bin/sshd", "/usr/sbin/sshd"].into_iter().find(|p| Path::new(p).exists()).expect("sshd binary");
        let out = sh(Command::new(sshd).arg("-f").arg(lab.dir.join("sshd_config")).arg("-E").arg(lab.dir.join("sshd.log")));
        assert!(out.status.success(), "sshd: {}", String::from_utf8_lossy(&out.stderr));
        std::thread::sleep(Duration::from_millis(300));
        lab.sshd_pid = lab.read("sshd.pid").trim().parse().ok();

        let out = sh(Command::new("docker")
            .args(["run", "-d", "--name", &lab.pg_name, "-e", "POSTGRES_USER=app", "-e", "POSTGRES_PASSWORD=secret"])
            .args(["-e", "POSTGRES_DB=shop", "-p", &format!("127.0.0.1:{}:5432", lab.pg_port), "postgres:14"]));
        assert!(out.status.success(), "docker run");
        for _ in 0..60 {
            let ok = sh(Command::new("docker").args(["exec", &lab.pg_name, "psql", "-U", "app", "-d", "shop", "-c", "create table t(x int)"]));
            if ok.status.success() {
                return lab;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        panic!("postgres never became ready");
    }

    /// Run SQL on the server directly (not through the tunnel).
    fn psql(&self, db: &str, sql: &str) -> String {
        let out = sh(Command::new("docker").args(["exec", &self.pg_name, "psql", "-U", "app", "-d", db, "-tAX", "-c", sql]));
        assert!(out.status.success(), "psql {sql}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// What the Restore page sends, through the tunnel to the server's loopback.
    fn restore_options(&self, file: &Path, db: &str, extra: serde_json::Value) -> RestoreOptions {
        let mut o = json!({
            "ssh": {
                "host": "127.0.0.1", "port": self.ssh_port, "key": self.dir.join("client_key"),
                "opts": ["UserKnownHostsFile=/dev/null"]
            },
            "dbHost": "127.0.0.1", "dbPort": self.pg_port, "dbUser": "app", "dbName": db,
            "pgVersion": "14", "file": file
        });
        o.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value(o).unwrap()
    }

    fn read(&self, f: &str) -> String {
        std::fs::read_to_string(self.dir.join(f)).unwrap_or_default()
    }

    fn options(&self, key: &str, db_host: &str, db_port: u16) -> BackupOptions {
        serde_json::from_value(json!({
            "ssh": {
                "host": "127.0.0.1", "port": self.ssh_port, "key": self.dir.join(key),
                "opts": ["UserKnownHostsFile=/dev/null"]
            },
            "dbHost": db_host, "dbPort": db_port, "dbUser": "app", "dbName": "shop",
            "pgVersion": "14", "outDir": self.dir.join("out")
        }))
        .unwrap()
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        if let Some(pid) = self.sshd_pid {
            let _ = Command::new("kill").arg(pid.to_string()).output();
        }
        let _ = Command::new("docker").args(["rm", "-f", &self.pg_name]).output();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
#[ignore = "needs Docker and sshd"]
async fn backup_through_ssh_tunnel() {
    let lab = Lab::start();
    let rep = Reporter::silent();

    // 1. Works, with the database on the SSH server's own loopback.
    let ok = run_backup(&lab.options("client_key", "127.0.0.1", lab.pg_port), "secret", &rep).await.expect("ssh backup");
    assert!(std::fs::read(&ok.path).unwrap().starts_with(b"PGDMP"));
    assert!(ok.route.starts_with("ssh 127.0.0.1"), "{}", ok.route);

    // 2. The SSH server cannot reach the database: say so, not "network error".
    let err = run_backup(&lab.options("client_key", "db.does-not-exist.invalid", 5432), "secret", &rep)
        .await
        .expect_err("unreachable database");
    let msg = err.to_string();
    assert!(msg.contains("SSH tunnel to 127.0.0.1 is up") && msg.contains("db.does-not-exist.invalid:5432"), "{msg}");

    // 3. A passphrase key without an agent is refused quickly, with advice.
    let started = std::time::Instant::now();
    let mut o = lab.options("pass_key", "127.0.0.1", lab.pg_port);
    o.target.ssh.as_mut().unwrap().opts.push("IdentityAgent=none".into());
    let err = run_backup(&o, "secret", &rep).await.expect_err("passphrase key without agent");
    assert!(err.to_string().contains("ssh-agent"), "{err}");
    assert!(started.elapsed() < Duration::from_secs(10), "failed login took {:?}", started.elapsed());

    // 4. The same key with its passphrase typed in: answered through SSH_ASKPASS.
    o.target.ssh.as_mut().unwrap().secret = Some("hunter2".into());
    let ok = run_backup(&o, "secret", &rep).await.expect("passphrase given");
    assert!(std::fs::read(&ok.path).unwrap().starts_with(b"PGDMP"));

    // 5. A wrong passphrase fails quickly, and the helper script is gone.
    o.target.ssh.as_mut().unwrap().secret = Some("wrong".into());
    let started = std::time::Instant::now();
    let err = run_backup(&o, "secret", &rep).await.expect_err("wrong passphrase");
    assert!(err.to_string().contains("passphrase"), "{err}");
    assert!(started.elapsed() < Duration::from_secs(10), "wrong passphrase took {:?}", started.elapsed());
    let leftovers = std::fs::read_dir(std::env::temp_dir())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(&format!("pgbm-askpass-{}-", std::process::id())))
        .count();
    assert_eq!(leftovers, 0, "askpass helper left behind");
}

/// Prints the engine's log with timings when PGBM_E2E_VERBOSE is set.
fn reporter() -> Reporter {
    if std::env::var_os("PGBM_E2E_VERBOSE").is_none() {
        return Reporter::silent();
    }
    let t0 = std::time::Instant::now();
    Reporter::new(move |e| match e {
        Event::Progress { .. } => {}
        e => eprintln!("{:>7.2}s {e:?}", t0.elapsed().as_secs_f64()),
    })
}

#[tokio::test]
#[ignore = "needs Docker and sshd"]
async fn restore_through_ssh_tunnel() {
    let lab = Lab::start();
    let rep = reporter();
    lab.psql(
        "shop",
        "create table items(id int primary key, name text not null); \
         insert into items select g, 'item ' || g from generate_series(1, 5000) g; \
         create index items_name on items(name);",
    );
    let count = |db: &str| lab.psql(db, "select count(*) from items");

    // Back up through the tunnel in custom and plain formats.
    let mut custom = lab.options("client_key", "127.0.0.1", lab.pg_port);
    custom.format = pgbm_core::backup::DumpFormat::Custom;
    let custom = run_backup(&custom, "secret", &rep).await.expect("custom backup").path;
    let mut plain = lab.options("client_key", "127.0.0.1", lab.pg_port);
    plain.format = pgbm_core::backup::DumpFormat::Plain;
    let plain = run_backup(&plain, "secret", &rep).await.expect("plain backup").path;

    // 1. The page's defaults (clean, no owner, single transaction) plus
    //    "create database if missing", into a database that does not exist yet.
    let defaults = json!({"createDb": true, "clean": true, "noOwner": true, "singleTransaction": true});
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let print = reporter();
    let watched = Reporter::new(move |e| {
        print.emit(e.clone());
        sink.lock().unwrap().push(e);
    });
    let r = run_restore(&lab.restore_options(&custom, "shop_copy", defaults.clone()), "secret", &watched)
        .await
        .expect("restore over ssh");
    assert_eq!(r.db_name, "shop_copy");
    assert!(r.route.starts_with("ssh 127.0.0.1"), "{}", r.route);
    assert_eq!(count("shop_copy"), "5000");
    assert_eq!(lab.psql("shop_copy", "select count(*) from pg_indexes where indexname = 'items_name'"), "1");
    // The progress ring has something to show: bytes read against the file size.
    let size = std::fs::metadata(&custom).unwrap().len();
    assert!(
        events.lock().unwrap().iter().any(|e| matches!(e, Event::Progress { bytes, total: Some(t), .. } if *t == size && *bytes == size)),
        "no final progress event"
    );

    // 2. Again over the now existing database: --clean replaces, no duplicates.
    lab.psql("shop_copy", "insert into items values (99999, 'stray')");
    run_restore(&lab.restore_options(&custom, "shop_copy", defaults.clone()), "secret", &rep)
        .await
        .expect("second restore over ssh");
    assert_eq!(count("shop_copy"), "5000");

    // 3. Parallel jobs (the archive is spooled into the container first).
    let parallel = json!({"createDb": true, "clean": true, "noOwner": true, "jobs": 4});
    run_restore(&lab.restore_options(&custom, "shop_par", parallel), "secret", &rep).await.expect("parallel restore over ssh");
    assert_eq!(count("shop_par"), "5000");

    // 4. Plain SQL through psql, in one transaction.
    let plain_opts = json!({"createDb": true, "singleTransaction": true});
    run_restore(&lab.restore_options(&plain, "shop_plain", plain_opts), "secret", &rep).await.expect("plain restore over ssh");
    assert_eq!(count("shop_plain"), "5000");

    // 5. A failing single-transaction restore leaves nothing behind.
    lab.psql("postgres", "create database shop_conflict");
    lab.psql("shop_conflict", "create table items(id int primary key)"); // conflicts with the dump
    let err = run_restore(
        &lab.restore_options(&custom, "shop_conflict", json!({"singleTransaction": true})),
        "secret",
        &rep,
    )
    .await
    .expect_err("restore over a conflicting table");
    assert!(err.to_string().contains("pg_restore exited"), "{err}");
    assert_eq!(lab.psql("shop_conflict", "select count(*) from items"), "0");

    // 6. Wrong password: a clear message, through the tunnel.
    let err = run_restore(&lab.restore_options(&custom, "shop_copy", json!({})), "wrong", &rep)
        .await
        .expect_err("wrong password");
    assert!(err.to_string().contains("password authentication failed"), "{err}");
}
