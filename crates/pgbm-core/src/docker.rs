//! Docker helpers: images, throwaway client containers, and inspecting a
//! local PostgreSQL server container. Port of the docker parts of `pgdocker.ts`.

use std::net::Ipv4Addr;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::events::{Phase, Reporter};
use crate::process::{self, Output};
use crate::{Result, args, fail};

/// Names a client container and kills it if dropped before [`disarm`]ed.
///
/// Killing the `docker run` CLI does not stop the container it started, so
/// every client container gets a name we can `docker kill` when a job is
/// cancelled or fails half way.
///
/// [`disarm`]: ContainerGuard::disarm
pub struct ContainerGuard {
    name: String,
    armed: bool,
}

impl ContainerGuard {
    pub fn new() -> Self {
        static N: AtomicU64 = AtomicU64::new(0);
        let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let name = format!("pgbm-{}-{t}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        Self { name, armed: true }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// The container exited on its own; nothing to clean up.
    pub fn disarm(&mut self) {
        self.armed = false;
    }

    /// `docker run --rm --name <name> -e PGPASSWORD` — the start of every client run.
    pub fn run_args(&self) -> Vec<String> {
        args!["run", "--rm", "--name", self.name, "-e", "PGPASSWORD"]
    }
}

impl Default for ContainerGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for ContainerGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let name = self.name.clone();
        // Drop can't await; a thread keeps the child from becoming a zombie.
        std::thread::spawn(move || {
            let _ = process::std_command("docker")
                .args(["kill", &name])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        });
    }
}

/// Run a client tool in a throwaway container to completion.
pub async fn run_client<S: AsRef<str>>(image: &str, docker_args: &[String], argv: &[S], password: &str) -> Result<Output> {
    let mut guard = ContainerGuard::new();
    let mut a = guard.run_args();
    a.extend_from_slice(docker_args);
    a.push(image.to_owned());
    a.extend(argv.iter().map(|s| s.as_ref().to_owned()));
    let out = process::run("docker", &a, &[("PGPASSWORD", password)]).await;
    guard.disarm();
    out
}

/// Whether `image` is already downloaded. Fails when Docker is not running.
pub async fn image_present(image: &str) -> Result<bool> {
    let have = process::run("docker", &["image", "inspect", "--format", "{{.Id}}", image], &[]).await?;
    if have.ok() {
        return Ok(true);
    }
    // `docker image inspect` also fails when the daemon is down; say so plainly.
    if have.stderr.contains("Cannot connect to the Docker daemon") || have.stderr.contains("error during connect") {
        return fail(format!("Docker is not running:\n{}", have.why()));
    }
    Ok(false)
}

/// Pull `image` unless it is already present, so the first run shows why it is slow.
pub async fn ensure_image(image: &str, rep: &Reporter) -> Result<()> {
    if image_present(image).await? {
        return Ok(());
    }
    rep.phase(Phase::PullingImage);
    rep.info(format!("pulling {image} (first use only)"));
    let pulled = process::run("docker", &["pull", image], &[]).await?;
    if !pulled.ok() {
        return fail(format!("could not pull {image}:\n{}", pulled.why()));
    }
    Ok(())
}

/// The default bridge network's gateway, when Docker reports one (plain Linux Docker).
pub async fn bridge_gateway() -> Option<Ipv4Addr> {
    let out = process::run(
        "docker",
        &["network", "inspect", "bridge", "-f", "{{range .IPAM.Config}}{{.Gateway}}{{end}}"],
        &[],
    )
    .await
    .ok()?;
    if !out.ok() {
        return None;
    }
    out.stdout.trim().parse().ok()
}

/// A local PostgreSQL container the client container will join.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerTarget {
    pub name: String,
    pub network: String,
    /// How the client container addresses it: DNS name, or IP on the default bridge.
    pub host: String,
    pub port: u16,
    /// POSTGRES_* values from its environment, used as defaults.
    pub default_user: Option<String>,
    pub default_password: Option<String>,
    pub default_db: Option<String>,
}

/// Look up a running PostgreSQL container so a client container can join its
/// network directly, rather than bouncing out through a published host port.
pub async fn inspect_db_container(name: &str, port_override: Option<u16>, rep: &Reporter) -> Result<ContainerTarget> {
    let fmt = [
        "{{.State.Running}}",
        "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}",
        "{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}",
        "{{range .Config.Env}}{{println .}}{{end}}",
    ]
    .join("\n");

    let out = process::run("docker", &["inspect", name, "-f", fmt.as_str()], &[]).await?;
    if !out.ok() {
        let first = out.stderr.lines().next().unwrap_or("").trim();
        return fail(format!("no such container \"{name}\"{}", if first.is_empty() { String::new() } else { format!(": {first}") }));
    }

    let mut lines = out.stdout.split('\n');
    let running = lines.next().unwrap_or("");
    let networks_line = lines.next().unwrap_or("");
    let ports_line = lines.next().unwrap_or("");
    let env_lines: Vec<&str> = lines.collect();

    if running.trim() != "true" {
        return fail(format!("container \"{name}\" is not running"));
    }

    let networks: Vec<(String, String)> = networks_line
        .split_whitespace()
        .filter_map(|pair| pair.split_once('=').map(|(n, ip)| (n.to_owned(), ip.to_owned())))
        .filter(|(n, _)| n != "none")
        .collect();
    if networks.is_empty() {
        return fail(format!("container \"{name}\" is not attached to any docker network"));
    }

    // User-defined networks have DNS, so the server can be addressed by name;
    // the default "bridge" network has none, so there we need its IP.
    let (net_name, ip) = networks.iter().find(|(n, _)| n != "bridge").unwrap_or(&networks[0]).clone();
    if net_name == "bridge" && ip.is_empty() {
        return fail(format!("container \"{name}\" is on the default bridge network but has no IP address"));
    }
    let host = if net_name == "bridge" { ip } else { name.to_owned() };
    if networks.len() > 1 {
        rep.debug(format!("container is on {} networks; using \"{net_name}\"", networks.len()));
    }

    // The port inside the network, not necessarily the published one.
    let exposed: Vec<u16> = ports_line
        .split_whitespace()
        .filter_map(|p| p.strip_suffix("/tcp"))
        .filter_map(|p| p.parse().ok())
        .collect();
    let port = port_override.unwrap_or(if exposed.len() == 1 { exposed[0] } else { 5432 });
    if port_override.is_none() && !exposed.is_empty() && !exposed.contains(&port) {
        let list = exposed.iter().map(u16::to_string).collect::<Vec<_>>().join(", ");
        rep.warn(format!("container \"{name}\" exposes {list} but not {port}; set the port explicitly"));
    }

    let env = |key: &str| {
        env_lines
            .iter()
            .find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix('=')))
            .map(str::to_owned)
            .filter(|v| !v.is_empty())
    };

    Ok(ContainerTarget {
        name: name.to_owned(),
        network: net_name,
        host,
        port,
        default_user: env("POSTGRES_USER"),
        default_password: env("POSTGRES_PASSWORD"),
        default_db: env("POSTGRES_DB"),
    })
}

/// A running container, for the "Docker container" source picker.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningContainer {
    pub name: String,
    pub image: String,
    /// The image looks like PostgreSQL (postgres, postgis, timescale, …).
    pub looks_like_postgres: bool,
}

pub async fn list_running_containers() -> Result<Vec<RunningContainer>> {
    let out = process::run("docker", &["ps", "--format", "{{.Names}}\t{{.Image}}"], &[]).await?;
    if !out.ok() {
        return fail(format!("docker ps failed:\n{}", out.why()));
    }
    let mut list: Vec<RunningContainer> = out
        .stdout
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(name, image)| {
            let i = image.to_ascii_lowercase();
            RunningContainer {
                name: name.to_owned(),
                image: image.to_owned(),
                looks_like_postgres: ["postgres", "postgis", "timescale", "pgvector", "supabase"]
                    .iter()
                    .any(|k| i.contains(k)),
            }
        })
        .collect();
    list.sort_by(|a, b| b.looks_like_postgres.cmp(&a.looks_like_postgres).then(a.name.cmp(&b.name)));
    Ok(list)
}

/// `postgresql://user@host:port/db`. The password never goes in the URI: it
/// travels as PGPASSWORD in the container's environment.
pub fn connection_uri(user: &str, host: &str, port: u16, db: &str) -> String {
    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_owned() };
    format!("postgresql://{}@{host}:{port}/{}?connect_timeout=15", pct(user), pct(db))
}

/// encodeURIComponent
fn pct(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_encodes_user_and_db() {
        assert_eq!(
            connection_uri("a@b", "db.local", 5432, "my db"),
            "postgresql://a%40b@db.local:5432/my%20db?connect_timeout=15"
        );
        assert_eq!(connection_uri("u", "::1", 5432, "d"), "postgresql://u@[::1]:5432/d?connect_timeout=15");
    }
}
