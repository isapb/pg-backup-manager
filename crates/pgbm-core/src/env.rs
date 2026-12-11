//! Check that the external tools the engine relies on are present.
//!
//! `pg_dump`, `pg_restore` and `psql` run inside a throwaway `postgres:<version>`
//! container, so Docker is required. `ssh` is only needed for tunnelled
//! connections.

use serde::Serialize;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct ToolStatus {
    pub name: &'static str,
    /// The binary was found and ran.
    pub installed: bool,
    /// Ready to use. For Docker this also means the daemon answered.
    pub ready: bool,
    pub version: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Environment {
    pub docker: ToolStatus,
    pub ssh: ToolStatus,
}

pub async fn check() -> Environment {
    let (docker, ssh) = tokio::join!(check_docker(), check_ssh());
    Environment { docker, ssh }
}

/// Run a command, returning (success, stdout, stderr), or None if it could not start.
async fn probe(cmd: &str, args: &[&str]) -> Option<(bool, String, String)> {
    let out = Command::new(cmd).args(args).kill_on_drop(true).output().await.ok()?;
    Some((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).trim().to_owned(),
        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
    ))
}

async fn check_docker() -> ToolStatus {
    let mut s = ToolStatus { name: "docker", installed: false, ready: false, version: None, detail: None };

    // The client version works even when the daemon is down.
    match probe("docker", &["version", "--format", "{{.Client.Version}}"]).await {
        None => {
            s.detail = Some("docker was not found on PATH".into());
            return s;
        }
        Some((_, out, _)) => {
            s.installed = true;
            s.version = (!out.is_empty()).then_some(out);
        }
    }

    match probe("docker", &["info", "--format", "{{.ServerVersion}}"]).await {
        Some((true, _, _)) => s.ready = true,
        Some((false, _, err)) => {
            s.detail = Some(last_line(&err).unwrap_or("the docker daemon is not running").to_owned())
        }
        None => s.detail = Some("docker info could not run".into()),
    }
    s
}

async fn check_ssh() -> ToolStatus {
    // `ssh -V` prints its version to stderr.
    match probe("ssh", &["-V"]).await {
        Some((_, out, err)) => {
            let v = if err.is_empty() { out } else { err };
            ToolStatus { name: "ssh", installed: true, ready: true, version: last_line(&v).map(str::to_owned), detail: None }
        }
        None => ToolStatus {
            name: "ssh",
            installed: false,
            ready: false,
            version: None,
            detail: Some("ssh was not found on PATH; it is only needed for SSH tunnels".into()),
        },
    }
}

fn last_line(s: &str) -> Option<&str> {
    s.lines().rev().map(str::trim).find(|l| !l.is_empty())
}

/// GUI apps on macOS start with a minimal PATH (no Homebrew, no Docker
/// Desktop), so `docker` would not be found. Append the usual locations.
/// Call once at startup, before any other thread exists.
pub fn augment_path() {
    #[cfg(target_os = "macos")]
    {
        let extra = [
            "/usr/local/bin",
            "/opt/homebrew/bin",
            "/Applications/Docker.app/Contents/Resources/bin",
        ];
        let current = std::env::var_os("PATH").unwrap_or_default();
        let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(&current).collect();
        for d in extra {
            let d = std::path::PathBuf::from(d);
            if !dirs.contains(&d) && d.is_dir() {
                dirs.push(d);
            }
        }
        if let Ok(joined) = std::env::join_paths(dirs) {
            // SAFETY: called at startup before other threads read the environment.
            unsafe { std::env::set_var("PATH", joined) };
        }
    }
}
