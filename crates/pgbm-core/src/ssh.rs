//! SSH local port-forwarding, by running the system `ssh` binary so that
//! ~/.ssh/config, the agent and known_hosts all keep working.

use std::net::IpAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;

use crate::paths::expand_home;
use crate::{Result, fail, net, process};

/// SSH settings as the UI sends them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshOptions {
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    /// Identity file; a .pem key pair works as-is.
    #[serde(default)]
    pub key: Option<String>,
    /// Extra `-o` options, e.g. `StrictHostKeyChecking=no`.
    #[serde(default)]
    pub opts: Vec<String>,
    #[serde(default)]
    pub auth: SshAuth,
    /// The SSH password, or the key file's passphrase. Sent with the job, never stored.
    #[serde(default)]
    pub secret: Option<String>,
}

/// How to log in to the SSH server.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshAuth {
    /// A key file, the default keys or the agent; `secret` unlocks a protected key.
    #[default]
    Key,
    /// The account's password, given in `secret`.
    Password,
}

fn default_ssh_port() -> u16 {
    22
}

/// Validated SSH settings.
#[derive(Debug, Clone)]
pub struct SshConfig {
    pub host: String,
    pub user: Option<String>,
    pub port: u16,
    pub key: Option<PathBuf>,
    pub opts: Vec<String>,
    pub auth: SshAuth,
    pub secret: Option<String>,
}

impl SshConfig {
    pub fn from_options(o: &SshOptions) -> Result<Self> {
        if o.host.trim().is_empty() {
            return fail("an SSH tunnel needs a server address");
        }
        let secret = o.secret.clone().filter(|s| !s.is_empty());
        if o.auth == SshAuth::Password && secret.is_none() {
            return fail("password login to the SSH server needs the password");
        }
        let key = match o.key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            Some(k) if o.auth == SshAuth::Key => Some(resolve_identity_file(k)?),
            _ => None,
        };
        Ok(Self {
            host: o.host.trim().to_owned(),
            user: o.user.as_deref().map(str::trim).filter(|u| !u.is_empty()).map(str::to_owned),
            port: o.port,
            key,
            opts: o.opts.clone(),
            auth: o.auth,
            secret,
        })
    }
}

/// Fail early on what ssh would reject later anyway: a missing key file, or
/// permissions loose enough that ssh refuses to load it.
pub fn resolve_identity_file(p: &str) -> Result<PathBuf> {
    let path = expand_home(p);
    let path = std::path::absolute(&path).unwrap_or(path);
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(_) => return fail(format!("identity file not found: {}", path.display())),
    };
    if !meta.is_file() {
        return fail(format!("identity file is not a regular file: {}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        if mode & 0o077 != 0 {
            return fail(format!(
                "identity file {} is too permissive (mode {:o}); ssh will refuse it. Run: chmod 600 {}",
                path.display(),
                mode & 0o777,
                path.display()
            ));
        }
    }
    Ok(path)
}

/// A running `ssh -N -L …`. Dropping it kills ssh.
pub struct Tunnel {
    pub port: u16,
    child: Child,
    stderr: Arc<Mutex<String>>,
}

impl Tunnel {
    /// What ssh has said so far. After the tunnel is up this is where
    /// per-channel failures show, e.g. "administratively prohibited" when the
    /// server has AllowTcpForwarding off.
    pub fn stderr(&self) -> String {
        self.stderr.lock().map(|s| without_noise(&s)).unwrap_or_default()
    }

    /// Why the SSH server could not open the forwarded connection to the
    /// database, if it said so ("channel 1: open failed: connect failed: …").
    pub fn remote_open_failure(&self) -> Option<String> {
        let said = self.stderr();
        let line = said.lines().rev().find(|l| l.contains("open failed:"))?;
        let reason = line.split_once("open failed:").map(|(_, r)| r.trim())?;
        Some(reason.strip_prefix("connect failed:").map(str::trim).unwrap_or(reason).to_owned())
    }

    pub async fn close(mut self) {
        let _ = self.child.kill().await;
    }
}

pub async fn open_tunnel(
    ssh: &SshConfig,
    db_host: &str,
    db_port: u16,
    local_port: u16,
    bind_addrs: &[IpAddr],
) -> Result<Tunnel> {
    let mut args: Vec<String> = vec!["-N".into(), "-T".into()];
    // ssh keeps the FIRST value it sees for an option, so the caller's own
    // options go before our defaults and can override them.
    for o in &ssh.opts {
        args.extend(["-o".into(), o.clone()]);
    }
    for addr in bind_addrs {
        let a = if addr.is_ipv6() { format!("[{addr}]") } else { addr.to_string() };
        args.extend(["-L".into(), format!("{a}:{local_port}:{db_host}:{db_port}")]);
    }
    args.extend(["-p".into(), ssh.port.to_string()]);
    if let Some(key) = &ssh.key {
        // IdentitiesOnly stops ssh offering every agent key first, which causes
        // "Too many authentication failures" on hosts with a low MaxAuthTries.
        args.extend(["-i".into(), key.display().to_string(), "-o".into(), "IdentitiesOnly=yes".into()]);
    }
    let mut defaults = vec![
        "ExitOnForwardFailure=yes",
        "ServerAliveInterval=15",
        "ServerAliveCountMax=3",
        // Trust a host on first use, but still refuse one whose key changed.
        "StrictHostKeyChecking=accept-new",
    ];
    if ssh.secret.is_some() {
        // The secret is answered through SSH_ASKPASS, once: a wrong one fails
        // instead of being offered again and again.
        defaults.push("NumberOfPasswordPrompts=1");
    } else {
        // No terminal to answer prompts in a desktop app: fail instead of hanging.
        defaults.push("BatchMode=yes");
    }
    if ssh.auth == SshAuth::Password {
        defaults.extend(["PreferredAuthentications=keyboard-interactive,password", "PubkeyAuthentication=no"]);
    }
    for o in defaults {
        args.extend(["-o".into(), o.into()]);
    }
    args.push(match &ssh.user {
        Some(u) => format!("{u}@{}", ssh.host),
        None => ssh.host.clone(),
    });

    let mut cmd = process::command("ssh");
    // Kept until the login is over; deletes the helper script on drop.
    let _askpass = match &ssh.secret {
        Some(secret) => Some(askpass::configure(&mut cmd, secret)?),
        None => None,
    };
    let mut child = cmd
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| process::spawn_error("ssh", e))?;

    let stderr = Arc::new(Mutex::new(String::new()));
    if let Some(pipe) = child.stderr.take() {
        let sink = stderr.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(mut s) = sink.lock() {
                    s.push_str(&line);
                    s.push('\n');
                }
            }
        });
    }

    let mut tunnel = Tunnel { port: local_port, child, stderr };
    // Wait for the forward to accept connections, but give up as soon as ssh
    // exits (a refused login fails in well under a second).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut up = false;
    let mut exited = false;
    while tokio::time::Instant::now() < deadline {
        if tunnel.child.try_wait().ok().flatten().is_some() {
            exited = true;
            break;
        }
        if net::can_connect("127.0.0.1", local_port, Duration::from_millis(500)).await {
            up = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !up || exited {
        // Give the stderr reader a moment to catch ssh's last words.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let said = tunnel.stderr();
        let what = if exited { "could not open the SSH tunnel" } else { "timed out waiting for the SSH tunnel" };
        let mut msg = if said.is_empty() { what.to_owned() } else { format!("{what}:\n{said}") };
        if let Some(hint) = login_hint(&said, ssh) {
            msg.push_str("\n\n");
            msg.push_str(&hint);
        }
        return fail(msg);
    }
    Ok(tunnel)
}


/// ssh's chatter that is not about the problem.
fn without_noise(s: &str) -> String {
    s.lines()
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty() && !l.starts_with("Warning: Permanently added"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Plain-language advice for the usual reasons ssh fails to log in.
fn login_hint(said: &str, ssh: &SshConfig) -> Option<String> {
    let host = &ssh.host;
    let s = said.to_lowercase();
    let hint = if s.contains("remote host identification has changed") || s.contains("host key verification failed") {
        format!(
            "The SSH server's host key is not the one this computer remembers (common when a cloud server is replaced \
             and its address reused). If that is expected, forget the old key with: ssh-keygen -R {host}"
        )
    } else if s.contains("permission denied") || s.contains("too many authentication failures") {
        match (ssh.auth, ssh.secret.is_some()) {
            (SshAuth::Password, _) => "The SSH server refused the login. Check the SSH user and password; some servers \
                 only accept keys (PasswordAuthentication no)."
                .to_owned(),
            (SshAuth::Key, true) => "The SSH server refused the login. Check the SSH user, the key file and its passphrase."
                .to_owned(),
            (SshAuth::Key, false) => "The SSH server refused the login. Check the SSH user and key file. If the key is \
                 protected by a passphrase, enter it, or load the key in your ssh-agent (ssh-add <key>)."
                .to_owned(),
        }
    } else if s.contains("could not resolve hostname") || s.contains("name or service not known") {
        format!("The SSH server address \"{host}\" could not be resolved. Check it for typos.")
    } else if s.contains("connection timed out") || s.contains("connection refused") || s.contains("no route to host") {
        format!(
            "Could not reach the SSH server at {host}:{}. Check the address and port, and that a firewall or \
             security group allows SSH from this computer.",
            ssh.port
        )
    } else if s.contains("bad permissions") || s.contains("unprotected private key") {
        "ssh refused the key file because other users can read it. Run: chmod 600 <key file>".to_owned()
    } else {
        return None;
    };
    Some(hint)
}

/// Answering ssh's password / passphrase prompt without a terminal.
///
/// ssh runs the program in `SSH_ASKPASS` and reads the answer from its
/// stdout. The secret itself travels in an environment variable of the ssh
/// process (readable only by this user), never in a file or an argument.
pub mod askpass {
    use crate::Result;
    use tokio::process::Command;

    /// Environment variable holding the secret for the helper.
    pub const SECRET_VAR: &str = "PGBM_SSH_SECRET";
    /// Set on the app's own binary when it is run as the helper (Windows).
    pub const MODE_VAR: &str = "PGBM_ASKPASS";

    /// Call first thing in `main`: when the binary was started by ssh as its
    /// askpass helper, print the secret and return true (the caller exits).
    pub fn run_if_helper() -> bool {
        if std::env::var_os(MODE_VAR).is_none() {
            return false;
        }
        println!("{}", std::env::var(SECRET_VAR).unwrap_or_default());
        true
    }

    pub struct Helper {
        #[cfg(unix)]
        dir: std::path::PathBuf,
    }

    #[cfg(unix)]
    impl Drop for Helper {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Point `cmd` (ssh) at a helper that answers with `secret`.
    pub fn configure(cmd: &mut Command, secret: &str) -> Result<Helper> {
        let helper = install()?;
        cmd.env("SSH_ASKPASS_REQUIRE", "force").env(SECRET_VAR, secret);
        // OpenSSH before 8.4 ignores SSH_ASKPASS_REQUIRE and only uses the
        // helper when DISPLAY is set.
        if std::env::var_os("DISPLAY").is_none() {
            cmd.env("DISPLAY", ":0");
        }
        #[cfg(unix)]
        cmd.env("SSH_ASKPASS", helper.dir.join("askpass"));
        #[cfg(not(unix))]
        cmd.env("SSH_ASKPASS", std::env::current_exe()?).env(MODE_VAR, "1");
        Ok(helper)
    }

    /// A private script that prints the secret: `$TMP/pgbm-askpass-…/askpass`, mode 0700.
    #[cfg(unix)]
    fn install() -> Result<Helper> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);

        let dir = std::env::temp_dir().join(format!("pgbm-askpass-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let helper = Helper { dir };
        let script = format!("#!/bin/sh\nprintf '%s\\n' \"${SECRET_VAR}\"\n");
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o700).open(helper.dir.join("askpass"))?;
        std::io::Write::write_all(&mut f, script.as_bytes())?;
        Ok(helper)
    }

    #[cfg(not(unix))]
    fn install() -> Result<Helper> {
        Ok(Helper {})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> SshConfig {
        SshConfig {
            host: "bastion.example.com".into(),
            user: None,
            port: 22,
            key: None,
            opts: vec![],
            auth: SshAuth::Key,
            secret: None,
        }
    }

    #[test]
    fn hints_for_common_failures() {
        assert!(login_hint("user@host: Permission denied (publickey).", &cfg()).unwrap().contains("ssh-agent"));
        assert!(login_hint("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", &cfg())
            .unwrap()
            .contains("ssh-keygen -R bastion.example.com"));
        assert!(login_hint("ssh: connect to host x port 22: Connection timed out", &cfg()).unwrap().contains("security group"));
        assert!(login_hint("something else", &cfg()).is_none());
    }

    #[test]
    fn strips_known_hosts_noise() {
        let s = "Warning: Permanently added '[h]:22' (ED25519) to the list of known hosts.\nchannel 1: open failed: connect failed: Connection refused\n";
        assert_eq!(without_noise(s), "channel 1: open failed: connect failed: Connection refused");
    }
}
