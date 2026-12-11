//! Restore a dump with `pg_restore` / `psql` running in a throwaway container.
//! Port of `restore.ts`. Confirming the restore is the caller's job (the UI
//! asks the person to type the database name); this module just does it.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::time::Instant;

use async_compression::tokio::bufread::GzipDecoder;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;

use crate::connect::{Connection, Target, TargetOptions, connect, warn_if_client_older};
use crate::docker::{self, ContainerGuard};
use crate::dump::{DumpInfo, DumpKind, detect_kind};
use crate::events::{Event, Phase, Reporter};
use crate::paths::expand_home;
use crate::stream::{Bytes, ClientLog, Counting, ticker};
use crate::{Error, Result, args, fail, process};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOptions {
    #[serde(flatten)]
    pub target: TargetOptions,

    /// Dump file, or directory-format dump folder.
    pub file: String,

    /// CREATE DATABASE first if it does not exist.
    #[serde(default)]
    pub create_db: bool,
    /// DROP the database and recreate it. Destroys data.
    #[serde(default)]
    pub drop_db: bool,
    /// Database to connect to for create/drop.
    #[serde(default = "default_maintenance_db")]
    pub maintenance_db: String,

    /// Drop objects before recreating them (archives only).
    #[serde(default)]
    pub clean: bool,
    #[serde(default)]
    pub no_owner: bool,
    #[serde(default)]
    pub no_acl: bool,
    /// All or nothing; implies stopping on the first error.
    #[serde(default)]
    pub single_transaction: bool,
    /// Stop at the first error (archives continue by default).
    #[serde(default)]
    pub exit_on_error: bool,
    /// Keep going after errors (plain SQL stops by default).
    #[serde(default)]
    pub continue_on_error: bool,
    /// Parallel jobs (archive formats only).
    #[serde(default)]
    pub jobs: Option<u32>,
    #[serde(default)]
    pub schemas: Vec<String>,
    #[serde(default)]
    pub tables: Vec<String>,
    /// Raw extra pg_restore / psql arguments.
    #[serde(default)]
    pub extra_args: Vec<String>,
}

fn default_maintenance_db() -> String {
    "postgres".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub db_name: String,
    pub seconds: f64,
    pub server_version: String,
    pub route: String,
}

/// A dump file as the restore screen shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpFile {
    pub path: PathBuf,
    pub kind: DumpKind,
    pub gzipped: bool,
    pub bytes: u64,
}

pub fn describe_dump(file: &str) -> Result<DumpFile> {
    let path = resolve_path(file);
    let DumpInfo { kind, gzipped } = detect_kind(&path)?;
    let bytes = if kind == DumpKind::Directory { crate::stream::dir_size(&path) } else { std::fs::metadata(&path)?.len() };
    Ok(DumpFile { path, kind, gzipped, bytes })
}

/// A dump found in a folder: what `describe_dump` says, plus when it was written.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpEntry {
    #[serde(flatten)]
    pub file: DumpFile,
    /// Last modified, in milliseconds since the Unix epoch.
    pub modified: Option<u64>,
}

/// The dumps directly inside `dir`, newest first. Archives are recognised by
/// their bytes; plain SQL only by a `.sql` / `.sql.gz` name, since any text
/// file would otherwise pass as SQL.
pub fn list_dumps(dir: &str) -> Result<Vec<DumpEntry>> {
    let dir = resolve_path(dir);
    let mut out = vec![];
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(DumpInfo { kind, gzipped }) = detect_kind(&path) else { continue };
        if kind == DumpKind::Plain && !(name.ends_with(".sql") || name.ends_with(".sql.gz")) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        let bytes = if kind == DumpKind::Directory { crate::stream::dir_size(&path) } else { meta.len() };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        out.push(DumpEntry { file: DumpFile { path, kind, gzipped, bytes }, modified });
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.file.path.cmp(&b.file.path)));
    Ok(out)
}

fn resolve_path(p: &str) -> PathBuf {
    let p = expand_home(p.trim());
    std::path::absolute(&p).unwrap_or(p)
}

fn is_archive(kind: DumpKind) -> bool {
    kind != DumpKind::Plain
}

impl RestoreOptions {
    fn validate(&self, kind: DumpKind) -> Result<()> {
        let archive = is_archive(kind);
        if self.exit_on_error && self.continue_on_error {
            return fail("stop on error and continue on error are mutually exclusive");
        }
        if self.jobs.is_some() && !archive {
            return fail("parallel jobs only work on archive formats; plain SQL is replayed serially");
        }
        if self.jobs.is_some() && self.single_transaction {
            return fail("parallel jobs and a single transaction cannot be combined");
        }
        if !archive && (self.no_owner || self.no_acl) {
            return fail("skipping ownership / grants only applies to archive formats; regenerate the plain dump with those options instead");
        }
        if !archive && (!self.schemas.is_empty() || !self.tables.is_empty()) {
            return fail("restoring selected schemas or tables only applies to archive formats");
        }
        if !archive && self.clean {
            return fail("dropping objects first only applies to archive formats; for plain SQL, dump with --clean or drop the database");
        }
        Ok(())
    }

    /// Plain SQL is replayed statement by statement, so stopping at the first
    /// error is the safe default. Archives routinely emit ignorable errors (a
    /// --clean restore dropping objects that are not there yet), so they continue.
    fn stop_on_error(&self, kind: DumpKind) -> bool {
        if self.continue_on_error {
            false
        } else {
            self.exit_on_error || self.single_transaction || !is_archive(kind)
        }
    }

    fn flags(&self, kind: DumpKind, stop_on_error: bool) -> Vec<String> {
        let mut f: Vec<String> = vec![];
        if is_archive(kind) {
            if self.clean {
                f.extend(args!["--clean", "--if-exists"]);
            }
            if self.no_owner {
                f.push("--no-owner".into());
            }
            if self.no_acl {
                f.push("--no-acl".into());
            }
            if self.single_transaction {
                f.push("--single-transaction".into());
            }
            if stop_on_error && !self.single_transaction {
                f.push("--exit-on-error".into());
            }
            if let Some(j) = self.jobs {
                f.extend(args!["-j", j]);
            }
            for s in &self.schemas {
                f.extend(args!["--schema", s]);
            }
            for t in &self.tables {
                f.extend(args!["--table", t]);
            }
            f.push("--verbose".into()); // names each item on stderr: our progress item
        } else {
            f.extend(args!["-v", format!("ON_ERROR_STOP={}", u8::from(stop_on_error))]);
            if self.single_transaction {
                f.push("--single-transaction".into());
            }
            f.push("-X".into()); // ignore any ~/.psqlrc baked into the image
        }
        f.extend(self.extra_args.iter().cloned());
        f
    }
}

pub async fn run_restore(o: &RestoreOptions, password: &str, rep: &Reporter) -> Result<RestoreResult> {
    let file = resolve_path(&o.file);
    let DumpInfo { kind, gzipped } = detect_kind(&file)?;
    o.validate(kind)?;
    rep.debug(format!("detected {kind:?}{}", if gzipped { " (gzipped)" } else { "" }));

    let t = Target::resolve(&o.target, password, false, rep).await?;
    // With create/drop the target may not exist yet, so the connectivity probe
    // goes to the maintenance database instead.
    let will_prepare = o.create_db || o.drop_db;
    let probe_db = if will_prepare { o.maintenance_db.clone() } else { t.db_name.clone() };

    docker::ensure_image(&t.image, rep).await?;
    let conn = connect(&t, &probe_db, rep).await?;
    let result = restore(o, &t, &conn, &file, kind, gzipped, rep).await;
    conn.close().await;
    result
}

async fn restore(
    o: &RestoreOptions,
    t: &Target,
    conn: &Connection,
    file: &Path,
    kind: DumpKind,
    gzipped: bool,
    rep: &Reporter,
) -> Result<RestoreResult> {
    warn_if_client_older(t, conn, rep);
    rep.info(format!("connected to {}, server is PostgreSQL {}", conn.describe, conn.server_version()));

    if o.create_db || o.drop_db {
        rep.phase(Phase::Preparing);
        prepare_target(t, conn, o, rep).await?;
    }

    let archive = is_archive(kind);
    let stop_on_error = o.stop_on_error(kind);
    let flags = o.flags(kind, stop_on_error);
    let uri = conn.uri(&t.db_name);
    let file_name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    let mut guard = ContainerGuard::new();
    let mut argv = guard.run_args();
    argv.extend(args!["-e", "DBURI"]);
    argv.extend(conn.docker_args.iter().cloned());

    let mut stream_stdin = true;
    let client: Vec<String> = if kind == DumpKind::Directory {
        // Directory dumps are many files, so they are mounted, not streamed.
        let parent = file.parent().unwrap_or(Path::new("/"));
        argv.extend(args!["-v", format!("{}:/restore:ro", parent.display())]);
        stream_stdin = false;
        let mut c = args!["pg_restore"];
        c.extend(flags);
        c.extend(args!["--dbname", uri, format!("/restore/{file_name}")]);
        c
    } else if archive && o.jobs.is_some() {
        // A parallel restore must seek within the archive, which a pipe cannot
        // do, so spool it into the container first.
        let quoted = flags.iter().map(|f| shell_quote(f)).collect::<Vec<_>>().join(" ");
        args!["sh", "-c", format!("cat > /tmp/restore.pgdump && exec pg_restore {quoted} --dbname \"$DBURI\" /tmp/restore.pgdump")]
    } else {
        let mut c = args![if archive { "pg_restore" } else { "psql" }];
        c.extend(flags);
        c.extend(args!["--dbname", uri]);
        c
    };
    // Without -i the container gets no stdin and the dump goes nowhere.
    if stream_stdin {
        argv.push("-i".into());
    }
    argv.push(t.image.clone());
    argv.extend(client);

    rep.phase(Phase::Restoring);
    rep.info(format!("restoring {file_name} into {}", t.db_name));
    let started = Instant::now();

    let mut child = process::command("docker")
        .args(&argv)
        .env("PGPASSWORD", &t.password)
        .env("DBURI", &uri)
        .stdin(if stream_stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| process::spawn_error("docker", e))?;
    let stdin = child.stdin.take();
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");

    let log = ClientLog::new(if archive { "pg_restore: " } else { "psql:" });
    let read = Arc::new(AtomicU64::new(0));
    let total = if stream_stdin { Some(tokio::fs::metadata(file).await?.len()) } else { None };

    let feed = async {
        match stdin {
            Some(stdin) => feed_file(stdin, file, gzipped, read.clone()).await,
            None => Ok(()),
        }
    };
    // psql echoes every statement's result on stdout; drain it so it never blocks.
    let drain = async {
        let _ = tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await;
    };
    let work = async { tokio::join!(feed, drain, log.read(stderr)).0 };

    let fed: std::io::Result<()> = tokio::select! {
        r = work => r,
        () = ticker(rep, Bytes::Counter(&read), total, &log) => unreachable!("the ticker never ends"),
    };
    if let Err(e) = fed {
        return fail(format!("reading {} failed: {e}", file.display()));
    }

    let code = child.wait().await?.code().unwrap_or(-1);
    guard.disarm();
    let seconds = started.elapsed().as_secs_f64();
    let tool = if archive { "pg_restore" } else { "psql" };

    if code != 0 {
        let said = log.tail_text(8);
        // pg_restore also exits 1 when it finished but ignored errors along the
        // way; the usual cause is restoring over objects that already exist.
        let hint = if archive && code == 1 && !stop_on_error {
            format!(
                "\n{} item(s) failed; the restore ran to completion but is not clean.\nRestoring over an existing database? Drop existing objects first, or drop and recreate the database.",
                log.errors()
            )
        } else {
            String::new()
        };
        return fail(format!(
            "{tool} exited with code {code} after {seconds:.1}s{}{hint}",
            if said.is_empty() { String::new() } else { format!(":\n{said}") }
        ));
    }

    if let Some(total) = total {
        rep.emit(Event::Progress { bytes: total, total: Some(total), item: None });
    }
    rep.info(format!("done in {seconds:.1}s, restored into {}", t.db_name));
    Ok(RestoreResult { db_name: t.db_name.clone(), seconds, server_version: conn.server_version(), route: t.route() })
}

/// Stream `file` (gunzipped if needed) into a client's stdin, counting bytes
/// read from disk. A client that exits early shows as a broken pipe; its exit
/// code is the real story, so that is not an error here.
async fn feed_file(mut stdin: ChildStdin, file: &Path, gzipped: bool, read: Arc<AtomicU64>) -> std::io::Result<()> {
    let f = Counting::new(tokio::fs::File::open(file).await?, read);
    let mut src: Box<dyn AsyncRead + Unpin + Send> =
        if gzipped { Box::new(GzipDecoder::new(BufReader::new(f))) } else { Box::new(f) };
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = src.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        match stdin.write_all(&buf[..n]).await {
            Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
            r => r?,
        }
    }
    match stdin.shutdown().await {
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        r => r,
    }
}

async fn prepare_target(t: &Target, conn: &Connection, o: &RestoreOptions, rep: &Reporter) -> Result<()> {
    let db = &t.db_name;
    let psql = |sql: String| {
        let argv = args!["psql", conn.uri(&o.maintenance_db), "-tAX", "-c", sql];
        async move { docker::run_client(&t.image, &conn.docker_args, &argv, &t.password).await }
    };

    if o.drop_db {
        rep.info(format!("dropping database {db}"));
        // Sessions still attached would make DROP DATABASE fail; close them first.
        psql(format!(
            "select pg_terminate_backend(pid) from pg_stat_activity where datname = {} and pid <> pg_backend_pid()",
            sql_literal(db)
        ))
        .await?;
        let dropped = psql(format!("drop database if exists {}", sql_ident(db))).await?;
        if !dropped.ok() {
            return fail(format!("could not drop {db}:\n{}", dropped.why()));
        }
    }

    let exists = psql(format!("select 1 from pg_database where datname = {}", sql_literal(db))).await?;
    if !exists.ok() {
        return fail(format!("could not check whether {db} exists:\n{}", exists.why()));
    }
    if exists.stdout.trim() == "1" {
        rep.debug(format!("database {db} already exists"));
        return Ok(());
    }

    rep.info(format!("creating database {db}"));
    let created = psql(format!("create database {}", sql_ident(db))).await?;
    if !created.ok() {
        return fail(format!("could not create {db}:\n{}", created.why()));
    }
    Ok(())
}

/// `pg_restore -l`: what is inside an archive, without touching a database.
pub async fn list_archive(file: &str, image: &str, rep: &Reporter) -> Result<String> {
    let file = resolve_path(file);
    let DumpInfo { kind, gzipped } = detect_kind(&file)?;
    if !is_archive(kind) {
        return fail("only archive formats (custom, tar, directory) have a table of contents; this is plain SQL");
    }
    docker::ensure_image(image, rep).await?;

    let mut guard = ContainerGuard::new();
    let mut argv = guard.run_args();
    let streamed = kind != DumpKind::Directory;
    if streamed {
        // pg_restore -l needs to seek, so spool the archive in rather than pipe it.
        argv.extend(args!["-i", image, "sh", "-c", "cat > /tmp/a && exec pg_restore -l /tmp/a"]);
    } else {
        let parent = file.parent().unwrap_or(Path::new("/"));
        let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        argv.extend(args!["-v", format!("{}:/restore:ro", parent.display()), image, "pg_restore", "-l", format!("/restore/{name}")]);
    }

    let mut child = process::command("docker")
        .args(&argv)
        .stdin(if streamed { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| process::spawn_error("docker", e))?;
    let stdin = child.stdin.take();
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");

    let feed = async {
        match stdin {
            Some(s) => feed_file(s, &file, gzipped, Arc::new(AtomicU64::new(0))).await,
            None => Ok(()),
        }
    };
    let (mut out, mut err) = (String::new(), String::new());
    let (fed, _, _) = tokio::join!(feed, stdout.read_to_string(&mut out), stderr.read_to_string(&mut err));
    fed.map_err(Error::Io)?;

    let code = child.wait().await?.code().unwrap_or(-1);
    guard.disarm();
    if code != 0 {
        return fail(format!("pg_restore -l exited with code {code}:\n{}", process::last_lines(&err, 5)));
    }
    Ok(out)
}

/// A single-quoted SQL literal.
fn sql_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// A double-quoted SQL identifier.
fn sql_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// Quote an argument for `sh -c`.
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(json: &str) -> RestoreOptions {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn quoting() {
        assert_eq!(sql_literal("o'brien"), "'o''brien'");
        assert_eq!(sql_ident("we\"ird"), "\"we\"\"ird\"");
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn stop_on_error_defaults() {
        let o = opts(r#"{"file":"x"}"#);
        assert!(o.stop_on_error(DumpKind::Plain));
        assert!(!o.stop_on_error(DumpKind::Custom));
        assert!(opts(r#"{"file":"x","singleTransaction":true}"#).stop_on_error(DumpKind::Custom));
        assert!(!opts(r#"{"file":"x","continueOnError":true}"#).stop_on_error(DumpKind::Plain));
    }

    #[test]
    fn plain_rejects_archive_only_options() {
        assert!(opts(r#"{"file":"x","jobs":4}"#).validate(DumpKind::Plain).is_err());
        assert!(opts(r#"{"file":"x","noOwner":true}"#).validate(DumpKind::Plain).is_err());
        assert!(opts(r#"{"file":"x","jobs":4}"#).validate(DumpKind::Custom).is_ok());
        assert!(opts(r#"{"file":"x","jobs":4,"singleTransaction":true}"#).validate(DumpKind::Custom).is_err());
    }

    #[test]
    fn lists_only_dumps() {
        let dir = std::env::temp_dir().join(format!("pgbm-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("dirdump")).unwrap();
        std::fs::write(dir.join("dirdump/toc.dat"), b"PGDMP").unwrap();
        std::fs::create_dir_all(dir.join("not-a-dump")).unwrap();
        std::fs::write(dir.join("a.dump"), b"PGDMP\x01rest").unwrap();
        std::fs::write(dir.join("b.sql"), b"create table t();").unwrap();
        std::fs::write(dir.join("notes.txt"), b"hello").unwrap();
        std::fs::write(dir.join(".hidden.dump"), b"PGDMP").unwrap();
        std::fs::write(dir.join("empty.dump"), b"").unwrap();

        let mut names: Vec<_> = list_dumps(dir.to_str().unwrap())
            .unwrap()
            .into_iter()
            .map(|e| (e.file.path.file_name().unwrap().to_string_lossy().into_owned(), e.file.kind))
            .collect();
        names.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            names,
            [("a.dump".into(), DumpKind::Custom), ("b.sql".into(), DumpKind::Plain), ("dirdump".into(), DumpKind::Directory)]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn archive_flags() {
        let o = opts(r#"{"file":"x","clean":true,"noOwner":true}"#);
        assert_eq!(o.flags(DumpKind::Custom, false), ["--clean", "--if-exists", "--no-owner", "--verbose"]);
        assert_eq!(o.flags(DumpKind::Custom, true), ["--clean", "--if-exists", "--no-owner", "--exit-on-error", "--verbose"]);
        let p = opts(r#"{"file":"x"}"#);
        assert_eq!(p.flags(DumpKind::Plain, true), ["-v", "ON_ERROR_STOP=1", "-X"]);
    }
}
