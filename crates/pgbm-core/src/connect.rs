//! Resolving where the database is, and establishing a route to it from a
//! throwaway client container. Port of `connect()` and its helpers in
//! `pgdocker.ts`.
//!
//! Three topologies hide behind one [`Connection`]:
//!
//! - through an SSH tunnel to a remote server
//! - direct to a remote server the container can already route to
//! - direct to a server on this machine (localhost / a local container)
//!
//! For each, it works out how a container should address the server, which is
//! not obvious: "localhost" means something else inside a container, and Docker
//! Desktop puts containers in a VM that cannot see the host's loopback at all.

use std::net::{IpAddr, Ipv4Addr};

use serde::{Deserialize, Serialize};

use crate::docker::{self, ContainerTarget, connection_uri};
use crate::events::{Phase, Reporter};
use crate::ssh::{self, SshConfig, SshOptions, Tunnel};
use crate::{Result, args, fail, net};

/// How a client container reaches the server.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NetMode {
    /// Try the likely strategies in order.
    #[default]
    Auto,
    /// `host.docker.internal`: reaches this machine from inside a container.
    /// The only one that works on Docker Desktop.
    Gateway,
    /// Share the host's network namespace. Plain Linux Docker only.
    Host,
    /// The container routes to the address itself.
    Direct,
}

/// Where the database is, as the UI sends it. Shared by backup and restore.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetOptions {
    #[serde(default)]
    pub ssh: Option<SshOptions>,
    /// A running PostgreSQL container on this machine, instead of host/port.
    #[serde(default)]
    pub db_container: Option<String>,
    #[serde(default)]
    pub db_host: Option<String>,
    #[serde(default)]
    pub db_port: Option<u16>,
    #[serde(default)]
    pub db_user: Option<String>,
    #[serde(default)]
    pub db_name: Option<String>,
    /// Tag of the `postgres` image that provides the client tools.
    #[serde(default = "default_pg_version")]
    pub pg_version: String,
    /// Full image reference; overrides `pg_version`.
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub net_mode: NetMode,
    /// Local end of the SSH tunnel; a free port when not given.
    #[serde(default)]
    pub local_port: Option<u16>,
}

fn default_pg_version() -> String {
    "14".into()
}

fn non_empty(s: &Option<String>) -> Option<String> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// [`TargetOptions`] validated, with container defaults applied.
#[derive(Debug, Clone)]
pub struct Target {
    pub ssh: Option<SshConfig>,
    pub container: Option<ContainerTarget>,
    pub db_host: String,
    pub db_port: u16,
    pub db_user: String,
    pub db_name: String,
    pub password: String,
    pub image: String,
    pub net_mode: NetMode,
    pub local_port: Option<u16>,
}

impl Target {
    /// Validate options. With a container target, its POSTGRES_* environment
    /// fills in what was not given; `default_db_name` controls whether that
    /// includes the database name (convenient for backups, a hazard for
    /// restores, which must name their target explicitly).
    pub async fn resolve(o: &TargetOptions, password: &str, default_db_name: bool, rep: &Reporter) -> Result<Self> {
        let ssh = o.ssh.as_ref().map(SshConfig::from_options).transpose()?;
        let container_name = non_empty(&o.db_container);
        let mut db_user = non_empty(&o.db_user);
        let mut db_name = non_empty(&o.db_name);
        let mut password = password.to_owned();

        let container = match &container_name {
            None => None,
            Some(name) => {
                if ssh.is_some() {
                    return fail("a Docker container target is on this machine, so it cannot be combined with an SSH tunnel");
                }
                if non_empty(&o.db_host).is_some() {
                    return fail("a Docker container and a database host are alternatives; give only one");
                }
                let c = docker::inspect_db_container(name, o.db_port, rep).await?;
                let mut taken = vec![];
                if db_user.is_none() {
                    if let Some(u) = &c.default_user {
                        db_user = Some(u.clone());
                        taken.push(format!("user={u}"));
                    }
                }
                if default_db_name && db_name.is_none() {
                    if let Some(d) = &c.default_db {
                        db_name = Some(d.clone());
                        taken.push(format!("db={d}"));
                    }
                }
                if password.is_empty() {
                    if let Some(p) = &c.default_password {
                        password = p.clone();
                        taken.push("password (from POSTGRES_PASSWORD)".into());
                    }
                }
                rep.info(format!("container \"{name}\" on network \"{}\", connecting to {}:{}", c.network, c.host, c.port));
                if !taken.is_empty() {
                    rep.info(format!("using from its environment: {}", taken.join(", ")));
                }
                Some(c)
            }
        };

        let Some(db_user) = db_user else { return fail("a database user is required") };
        let Some(db_name) = db_name else { return fail("a database name is required") };

        Ok(Self {
            ssh,
            container,
            db_host: non_empty(&o.db_host).unwrap_or_else(|| "localhost".into()),
            db_port: o.db_port.unwrap_or(5432),
            db_user,
            db_name,
            password,
            image: non_empty(&o.image).unwrap_or_else(|| format!("postgres:{}", o.pg_version.trim())),
            net_mode: o.net_mode,
            local_port: o.local_port,
        })
    }

    /// Major version of the client tools, when the image tag says.
    pub fn client_major(&self) -> Option<u32> {
        let tag = self.image.rsplit_once(':').map(|(_, t)| t)?;
        tag.split(['.', '-']).next()?.parse().ok()
    }

    /// Used in backup file names, as in backup.ts.
    pub fn origin(&self) -> &str {
        match (&self.container, &self.ssh) {
            (Some(c), _) => &c.name,
            (None, Some(s)) => &s.host,
            (None, None) => &self.db_host,
        }
    }

    pub fn route(&self) -> String {
        match (&self.container, &self.ssh) {
            (Some(c), _) => format!("container {} on network {} ({}:{})", c.name, c.network, c.host, c.port),
            (None, Some(s)) => format!("ssh {}:{} -> {}:{}", s.host, s.port, self.db_host, self.db_port),
            (None, None) => format!("direct to {}:{}", self.db_host, self.db_port),
        }
    }
}

/// How a container should address the server, and what `docker run` needs.
#[derive(Debug, Clone)]
struct NetStrategy {
    name: String,
    docker_args: Vec<String>,
    host: String,
    port: u16,
}

struct Addr {
    host: String,
    port: u16,
    on_this_machine: bool,
}

/// Candidate ways for a container to reach the server, best first.
fn candidates(mode: NetMode, t: &Addr) -> Vec<NetStrategy> {
    let gateway = NetStrategy {
        name: "gateway".into(),
        docker_args: args!["--add-host", "host.docker.internal:host-gateway"],
        host: "host.docker.internal".into(),
        port: t.port,
    };
    let host = NetStrategy {
        name: "host".into(),
        docker_args: args!["--network", "host"],
        host: if t.on_this_machine { "127.0.0.1".into() } else { t.host.clone() },
        port: t.port,
    };
    let direct = NetStrategy { name: "direct".into(), docker_args: vec![], host: t.host.clone(), port: t.port };

    match mode {
        NetMode::Gateway => vec![gateway],
        NetMode::Host => vec![host],
        NetMode::Direct => vec![direct],
        // On this machine the container cannot route to the address itself, so
        // it comes back in via the gateway. Elsewhere, plain routing is the hit.
        NetMode::Auto if t.on_this_machine => vec![gateway, host],
        NetMode::Auto => vec![direct, gateway, host],
    }
}

/// A verified route from a client container to the server. Dropping it
/// closes the SSH tunnel, if there is one.
pub struct Connection {
    /// `docker run` arguments that put a container on the right network.
    pub docker_args: Vec<String>,
    host: String,
    port: u16,
    user: String,
    /// Where we actually connected, for people.
    pub describe: String,
    pub server_version_num: u32,
    /// Size of the probed database, when the server reported it.
    pub db_size: Option<u64>,
    tunnel: Option<Tunnel>,
}

impl Connection {
    /// Connection URI as seen from inside the container.
    pub fn uri(&self, db: &str) -> String {
        connection_uri(&self.user, &self.host, self.port, db)
    }

    pub fn server_major(&self) -> u32 {
        self.server_version_num / 10000
    }

    /// e.g. "16.4", from server_version_num 160004.
    pub fn server_version(&self) -> String {
        let v = self.server_version_num;
        if v >= 100000 { format!("{}.{}", v / 10000, v % 10000) } else { format!("{}.{}.{}", v / 10000, v / 100 % 100, v % 100) }
    }

    pub async fn close(self) {
        if let Some(t) = self.tunnel {
            t.close().await;
        }
    }
}

const PROBE_SQL: &str = "select current_setting('server_version_num') || ' ' || pg_database_size(current_database())";

/// Open the tunnel if configured, then find a network route that works from a
/// container, verified end to end with psql (which also reports the version).
/// `probe_db` is the database to connect to for the check.
pub async fn connect(t: &Target, probe_db: &str, rep: &Reporter) -> Result<Connection> {
    let mut tunnel = None;

    let addr = if let Some(c) = &t.container {
        Addr { host: c.host.clone(), port: c.port, on_this_machine: false }
    } else if let Some(ssh_cfg) = &t.ssh {
        let local_port = match t.local_port {
            Some(p) => p,
            None => net::free_port().await?,
        };
        // Loopback always; also the Docker bridge gateway when that address
        // exists on this machine (plain Linux Docker), since containers there
        // cannot reach the host's loopback. Under Docker Desktop the gateway
        // lives in the VM; host.docker.internal reaches the host instead.
        let mut binds: Vec<IpAddr> = vec![IpAddr::V4(Ipv4Addr::LOCALHOST)];
        if t.net_mode != NetMode::Host {
            if let Some(gw) = docker::bridge_gateway().await {
                if !gw.is_loopback() && net::can_bind(IpAddr::V4(gw), local_port).await {
                    rep.debug(format!("also binding the tunnel on the docker bridge gateway {gw}"));
                    binds.push(IpAddr::V4(gw));
                }
            }
        }
        rep.phase(Phase::OpeningTunnel);
        rep.info(format!("opening tunnel to {}:{} via {}", t.db_host, t.db_port, ssh_cfg.host));
        tunnel = Some(ssh::open_tunnel(ssh_cfg, &t.db_host, t.db_port, local_port, &binds).await?);
        Addr { host: "127.0.0.1".into(), port: local_port, on_this_machine: true }
    } else {
        Addr { host: t.db_host.clone(), port: t.db_port, on_this_machine: net::is_loopback(&t.db_host) }
    };

    rep.phase(Phase::Connecting);
    rep.info(format!("checking connectivity from {}", t.image));

    // Joining the server container's own network is unambiguous: that one
    // route either works or it is broken.
    let attempts = match &t.container {
        Some(c) => vec![NetStrategy {
            name: format!("container {}", c.name),
            docker_args: args!["--network", c.network],
            host: c.host.clone(),
            port: c.port,
        }],
        None => candidates(t.net_mode, &addr),
    };

    let mut failures = vec![];
    for s in attempts {
        let uri = connection_uri(&t.db_user, &s.host, s.port, probe_db);
        let out = docker::run_client(&t.image, &s.docker_args, &["psql", uri.as_str(), "-tAX", "-c", PROBE_SQL], &t.password).await?;

        if out.ok() {
            rep.debug(format!("network mode \"{}\" works", s.name));
            let mut parts = out.stdout.split_whitespace();
            let server_version_num = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
            let db_size = parts.next().and_then(|v| v.parse().ok());
            let via = if tunnel.is_some() { ", via ssh tunnel" } else { "" };
            return Ok(Connection {
                describe: format!("{}:{} ({}{via})", s.host, s.port, s.name),
                docker_args: s.docker_args,
                host: s.host,
                port: s.port,
                user: t.db_user.clone(),
                server_version_num,
                db_size,
                tunnel,
            });
        }

        // The tunnel accepted the connection but the SSH server could not reach
        // the database. That is not a local networking problem, so trying other
        // modes would only bury the real cause.
        if let (Some(tn), Some(ssh_cfg)) = (&tunnel, &t.ssh) {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await; // let ssh's stderr arrive
            if let Some(reason) = tn.remote_open_failure() {
                return fail(remote_unreachable(ssh_cfg, t, &reason));
            }
            if tn.stderr().contains("administratively prohibited") {
                return fail(format!(
                    "the SSH server {} does not allow port forwarding (AllowTcpForwarding is off in its sshd_config)",
                    ssh_cfg.host
                ));
            }
        }

        let why = out.why();
        rep.debug(format!("network mode \"{}\" failed: {why}", s.name));
        failures.push(format!("  [{}] {}", s.name, why.replace('\n', "\n    ")));

        // Credentials or a missing database are not networking problems; the
        // next mode would only repeat the same error.
        let w = why.to_lowercase();
        if ["password", "authentication", "does not exist", "role "].iter().any(|k| w.contains(k)) {
            break;
        }
    }

    let mut msg = format!("could not reach the database from the container:\n{}", failures.join("\n"));
    if let Some(said) = tunnel.as_ref().map(Tunnel::stderr).filter(|s| !s.is_empty()) {
        msg.push_str("\nssh said:\n");
        msg.push_str(&crate::process::last_lines(&said, 5).lines().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n"));
    }
    fail(msg)
}

fn remote_unreachable(ssh: &SshConfig, t: &Target, reason: &str) -> String {
    let local = if net::is_loopback(&t.db_host) {
        format!("Is PostgreSQL running on {} and listening on port {}?", ssh.host, t.db_port)
    } else {
        "With an SSH tunnel the database host is looked up on the SSH server: use localhost if PostgreSQL runs on \
         that server, otherwise an address the server itself can reach (often a private IP or an internal hostname)."
            .to_owned()
    };
    format!(
        "the SSH tunnel to {ssh} is up, but {ssh} could not connect to the database at {db}:{port} ({reason}).\n\n{local}",
        ssh = ssh.host,
        db = t.db_host,
        port = t.db_port,
    )
}

/// pg_dump and pg_restore refuse, or misbehave, with a server newer than themselves.
pub fn warn_if_client_older(t: &Target, conn: &Connection, rep: &Reporter) {
    let server = conn.server_major();
    if let Some(client) = t.client_major() {
        if server > 0 && client < server {
            rep.warn(format!(
                "server is PostgreSQL {server} but the client image is {client}; use client version {server} or newer"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_prefers_gateway_on_this_machine() {
        let local = Addr { host: "localhost".into(), port: 5432, on_this_machine: true };
        let names: Vec<_> = candidates(NetMode::Auto, &local).into_iter().map(|s| s.name).collect();
        assert_eq!(names, ["gateway", "host"]);

        let remote = Addr { host: "db.example.com".into(), port: 5432, on_this_machine: false };
        let names: Vec<_> = candidates(NetMode::Auto, &remote).into_iter().map(|s| s.name).collect();
        assert_eq!(names, ["direct", "gateway", "host"]);
    }

    #[test]
    fn host_mode_uses_loopback_for_local_targets() {
        let local = Addr { host: "localhost".into(), port: 6543, on_this_machine: true };
        let s = &candidates(NetMode::Host, &local)[0];
        assert_eq!((s.host.as_str(), s.port), ("127.0.0.1", 6543));
    }
}
