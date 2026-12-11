//! End-to-end tests against a real PostgreSQL server in Docker.
//!
//! Needs a running Docker daemon and the `postgres:14` image (pulled on first
//! use), so it is ignored by default. Run it with:
//!
//!     cargo test -p pgbm-core --test docker_e2e -- --ignored --nocapture

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pgbm_core::backup::{BackupOptions, run_backup};
use pgbm_core::events::{Event, Phase, Reporter};
use pgbm_core::restore::{RestoreOptions, list_archive, run_restore};
use serde_json::json;

const IMAGE: &str = "postgres:14";
const ROWS: i64 = 5000;

/// A throwaway PostgreSQL server, removed on drop.
struct Server {
    name: String,
    port: u16,
}

impl Server {
    fn start() -> Self {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let name = format!("pgbm-e2e-{}", std::process::id());
        let out = Command::new("docker")
            .args(["run", "-d", "--name", &name])
            .args(["-e", "POSTGRES_USER=app", "-e", "POSTGRES_PASSWORD=secret", "-e", "POSTGRES_DB=shop"])
            .args(["-p", &format!("127.0.0.1:{port}:5432"), IMAGE])
            .output()
            .unwrap();
        assert!(out.status.success(), "docker run: {}", String::from_utf8_lossy(&out.stderr));
        let server = Self { name, port };

        // The image restarts once during init, so retry the seed until it sticks.
        let seed = format!(
            "create table orders(id int primary key, note text); \
             insert into orders select g, md5(g::text) from generate_series(1, {ROWS}) g; \
             create schema audit; create table audit.log(at timestamptz default now(), msg text); \
             insert into audit.log(msg) values ('it''s a test');"
        );
        for _ in 0..60 {
            if server.psql("shop", &seed).is_ok() {
                return server;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        panic!("server never became ready");
    }

    fn psql(&self, db: &str, sql: &str) -> Result<String, String> {
        let out = Command::new("docker")
            .args(["exec", &self.name, "psql", "-U", "app", "-d", db, "-tAX", "-v", "ON_ERROR_STOP=1", "-c", sql])
            .output()
            .unwrap();
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).into_owned())
        }
    }

    fn count(&self, db: &str, table: &str) -> i64 {
        self.psql(db, &format!("select count(*) from {table}")).unwrap().parse().unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = Command::new("docker").args(["rm", "-f", &self.name]).output();
    }
}

/// Collects every event, for assertions.
fn recorder() -> (Reporter, Arc<Mutex<Vec<Event>>>) {
    let events = Arc::new(Mutex::new(vec![]));
    let sink = events.clone();
    (Reporter::new(move |e| sink.lock().unwrap().push(e)), events)
}

fn saw_phase(events: &Mutex<Vec<Event>>, phase: Phase) -> bool {
    events.lock().unwrap().iter().any(|e| matches!(e, Event::Phase { phase: p } if *p == phase))
}

fn temp_dir() -> PathBuf {
    let d = std::env::temp_dir().join(format!("pgbm-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Client containers this test process started and did not clean up.
fn leftover_client_containers() -> String {
    let out = Command::new("docker")
        .args(["ps", "-a", "--filter", &format!("name=pgbm-{}-", std::process::id()), "--format", "{{.Names}}"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn backup_opts(v: serde_json::Value) -> BackupOptions {
    serde_json::from_value(v).unwrap()
}

fn restore_opts(v: serde_json::Value) -> RestoreOptions {
    serde_json::from_value(v).unwrap()
}

fn starts_with(path: &Path, magic: &[u8]) -> bool {
    std::fs::read(path).unwrap().starts_with(magic)
}

#[tokio::test]
#[ignore = "needs Docker"]
async fn end_to_end() {
    let server = Server::start();
    let out = temp_dir();
    let out_s = out.display().to_string();

    // ---- 1. container target, custom format, credentials from the container env
    let (rep, events) = recorder();
    let custom = run_backup(
        &backup_opts(json!({ "dbContainer": server.name, "pgVersion": "14", "outDir": out_s, "format": "c" })),
        "",
        &rep,
    )
    .await
    .expect("backup from container");
    assert!(starts_with(&custom.path, b"PGDMP"), "custom dump has the PGDMP magic");
    assert!(custom.path.file_name().unwrap().to_string_lossy().starts_with(&format!("shop_{}_", server.name)));
    assert!(saw_phase(&events, Phase::Dumping));
    assert!(events.lock().unwrap().iter().any(|e| matches!(e, Event::Progress { .. })));
    println!("custom:    {} ({} bytes, {:.1}s)", custom.path.display(), custom.bytes, custom.seconds);

    // ---- 2. localhost target via the network-mode probing, plain SQL + gzip
    let plain = run_backup(
        &backup_opts(json!({
            "dbHost": "localhost", "dbPort": server.port, "dbUser": "app", "dbName": "shop",
            "pgVersion": "14", "outDir": out_s, "format": "p", "gzip": true
        })),
        "secret",
        &Reporter::silent(),
    )
    .await
    .expect("backup from localhost");
    assert!(plain.path.to_string_lossy().ends_with(".sql.gz"));
    assert!(starts_with(&plain.path, &[0x1f, 0x8b]), "gzip magic");
    println!("plain.gz:  {} via {}", plain.path.display(), plain.route);

    // ---- 3. directory format with parallel jobs (bind mount, uid/gid mapping)
    let dir = run_backup(
        &backup_opts(json!({
            "dbContainer": server.name, "pgVersion": "14", "outDir": out_s, "format": "d", "jobs": 2, "compression": 9
        })),
        "",
        &Reporter::silent(),
    )
    .await
    .expect("directory backup");
    assert!(dir.path.join("toc.dat").is_file());
    println!("directory: {} ({} bytes)", dir.path.display(), dir.bytes);

    // ---- 4. list the custom archive without a database
    let toc = list_archive(&custom.path.display().to_string(), IMAGE, &Reporter::silent()).await.expect("list");
    assert!(toc.contains("TABLE DATA public orders"), "toc lists orders:\n{toc}");

    // ---- 5. restore each into a new database, creating it first
    let target = |db: &str| json!({ "dbContainer": server.name, "dbName": db, "pgVersion": "14", "createDb": true });

    let mut o = target("shop_custom");
    o["file"] = json!(custom.path);
    let (rep, events) = recorder();
    run_restore(&restore_opts(o), "", &rep).await.expect("restore custom");
    assert!(saw_phase(&events, Phase::Preparing));
    assert_eq!(server.count("shop_custom", "orders"), ROWS);
    assert_eq!(server.psql("shop_custom", "select msg from audit.log").unwrap(), "it's a test");

    // plain gzip, over localhost like its backup
    let o = json!({
        "dbHost": "127.0.0.1", "dbPort": server.port, "dbUser": "app", "dbName": "shop_plain",
        "pgVersion": "14", "createDb": true, "file": plain.path
    });
    run_restore(&restore_opts(o), "secret", &Reporter::silent()).await.expect("restore plain.gz");
    assert_eq!(server.count("shop_plain", "orders"), ROWS);

    let mut o = target("shop_dir");
    o["file"] = json!(dir.path);
    o["jobs"] = json!(2);
    run_restore(&restore_opts(o), "", &Reporter::silent()).await.expect("restore directory");
    assert_eq!(server.count("shop_dir", "orders"), ROWS);

    // custom again with parallel jobs: spooled into the container first
    let mut o = target("shop_jobs");
    o["file"] = json!(custom.path);
    o["jobs"] = json!(2);
    run_restore(&restore_opts(o), "", &Reporter::silent()).await.expect("restore custom with jobs");
    assert_eq!(server.count("shop_jobs", "orders"), ROWS);

    // ---- 6. drop and recreate over an existing database
    server.psql("shop_custom", "insert into orders values (999999, 'extra')").unwrap();
    let mut o = target("shop_custom");
    o["file"] = json!(custom.path);
    o["dropDb"] = json!(true);
    run_restore(&restore_opts(o), "", &Reporter::silent()).await.expect("drop + restore");
    assert_eq!(server.count("shop_custom", "orders"), ROWS, "the extra row is gone");

    // ---- 7. a wrong password is reported as such
    let err = run_backup(
        &backup_opts(json!({
            "dbHost": "localhost", "dbPort": server.port, "dbUser": "app", "dbName": "shop",
            "pgVersion": "14", "outDir": out_s
        })),
        "wrong",
        &Reporter::silent(),
    )
    .await
    .expect_err("wrong password fails");
    assert!(err.to_string().contains("password authentication failed"), "{err}");

    // ---- 8. cancelling (dropping the future) leaves no client container behind
    let slow = backup_opts(json!({ "dbContainer": server.name, "pgVersion": "14", "outDir": out_s }));
    let cancelled = tokio::time::timeout(Duration::from_millis(400), run_backup(&slow, "", &Reporter::silent())).await;
    assert!(cancelled.is_err(), "the backup should still have been running");
    let mut left = String::new();
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        left = leftover_client_containers();
        if left.is_empty() {
            break;
        }
    }
    assert!(left.is_empty(), "client containers left running: {left}");

    // Only the three successful dumps remain: the cancelled one was cleaned up.
    let files = std::fs::read_dir(&out).unwrap().count();
    assert_eq!(files, 3, "unexpected files in {}", out.display());

    let _ = std::fs::remove_dir_all(&out);
}

#[tokio::test]
#[ignore = "needs Docker"]
async fn reports_whether_an_image_is_downloaded() {
    use pgbm_core::docker::image_present;
    assert!(image_present("postgres:14").await.expect("docker running"));
    assert!(!image_present("postgres:0-pgbm-never-published").await.expect("docker running"));
}
