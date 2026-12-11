//! Dump a database with `pg_dump` running in a throwaway container. Port of `backup.ts`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use async_compression::tokio::write::GzipEncoder;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::connect::{Connection, Target, TargetOptions, connect, warn_if_client_older};
use crate::docker::{self, ContainerGuard};
use crate::events::{Event, Phase, Reporter};
use crate::paths::expand_home;
use crate::stream::{Bytes, ClientLog, PartialOutput, dir_size, ticker};
use crate::{Error, Result, args, fail, process};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum DumpFormat {
    /// `-Fc`: compressed, restorable table by table.
    #[default]
    #[serde(rename = "c")]
    Custom,
    /// `-Fp`: a SQL script.
    #[serde(rename = "p")]
    Plain,
    /// `-Fd`: one file per table; supports parallel jobs.
    #[serde(rename = "d")]
    Directory,
    /// `-Ft`: a single tar archive.
    #[serde(rename = "t")]
    Tar,
}

impl DumpFormat {
    fn letter(self) -> char {
        match self {
            Self::Custom => 'c',
            Self::Plain => 'p',
            Self::Directory => 'd',
            Self::Tar => 't',
        }
    }

    pub fn extension(self, gzip: bool) -> &'static str {
        match self {
            Self::Custom => ".dump",
            Self::Tar => ".tar",
            Self::Directory => "",
            Self::Plain if gzip => ".sql.gz",
            Self::Plain => ".sql",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOptions {
    #[serde(flatten)]
    pub target: TargetOptions,

    /// Folder to write into; `~/` is expanded.
    pub out_dir: String,
    /// File name without extension (the format's extension is added).
    /// Default: `<db>_<origin>_<YYYYMMDD-HHMMSS>`, as backup.ts names files.
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub format: DumpFormat,
    /// gzip the output (plain format only).
    #[serde(default)]
    pub gzip: bool,
    /// Parallel jobs (directory format only).
    #[serde(default)]
    pub jobs: Option<u32>,
    /// `pg_dump -Z` level 0–9 (custom and directory formats).
    #[serde(default)]
    pub compression: Option<u8>,

    #[serde(default)]
    pub schema_only: bool,
    #[serde(default)]
    pub data_only: bool,
    #[serde(default)]
    pub schemas: Vec<String>,
    #[serde(default)]
    pub exclude_tables: Vec<String>,
    #[serde(default)]
    pub no_owner: bool,
    #[serde(default)]
    pub no_acl: bool,
    #[serde(default)]
    pub no_large_objects: bool,
    #[serde(default)]
    pub clean: bool,
    #[serde(default)]
    pub create: bool,
    /// Raw extra pg_dump arguments.
    #[serde(default)]
    pub extra_args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub path: PathBuf,
    pub bytes: u64,
    pub seconds: f64,
    pub server_version: String,
    pub route: String,
}

impl BackupOptions {
    fn validate(&self) -> Result<()> {
        if self.out_dir.trim().is_empty() {
            return fail("a destination folder is required");
        }
        if self.gzip && self.format != DumpFormat::Plain {
            return fail("gzip only applies to the plain format; custom and directory dumps are already compressed");
        }
        if self.jobs.is_some() && self.format != DumpFormat::Directory {
            return fail("parallel jobs only apply to the directory format");
        }
        if self.compression.is_some() && !matches!(self.format, DumpFormat::Custom | DumpFormat::Directory) {
            return fail("a compression level only applies to the custom and directory formats");
        }
        if self.compression.is_some_and(|c| c > 9) {
            return fail("the compression level must be between 0 and 9");
        }
        if self.schema_only && self.data_only {
            return fail("schema only and data only are mutually exclusive");
        }
        self.custom_base()?;
        Ok(())
    }

    /// The typed file name, minus any dump extension it was given.
    fn custom_base(&self) -> Result<Option<String>> {
        let Some(name) = self.file_name.as_deref().map(str::trim).filter(|n| !n.is_empty()) else {
            return Ok(None);
        };
        let lower = name.to_lowercase();
        let base = [".sql.gz", ".dump", ".tar", ".sql", ".gz"]
            .iter()
            .find(|ext| lower.ends_with(*ext))
            .map_or(name, |ext| &name[..name.len() - ext.len()]);
        if base.is_empty() || base == "." || base == ".." {
            return fail(format!("\"{name}\" is not a usable file name"));
        }
        // Characters Windows refuses, and path separators on every OS.
        if let Some(c) = base.chars().find(|c| r#"/\:*?"<>|"#.contains(*c) || c.is_control()) {
            return fail(format!("the file name cannot contain {c:?}"));
        }
        Ok(Some(base.to_owned()))
    }

    fn pg_dump_flags(&self) -> Vec<String> {
        let mut f: Vec<String> = vec![];
        if self.schema_only {
            f.push("--schema-only".into());
        }
        if self.data_only {
            f.push("--data-only".into());
        }
        if self.no_owner {
            f.push("--no-owner".into());
        }
        if self.no_acl {
            f.push("--no-acl".into());
        }
        if self.no_large_objects {
            f.push("--no-blobs".into());
        }
        if self.clean {
            f.extend(args!["--clean", "--if-exists"]);
        }
        if self.create {
            f.push("--create".into());
        }
        if let Some(z) = self.compression {
            f.extend(args!["-Z", z]);
        }
        for s in &self.schemas {
            f.extend(args!["--schema", s]);
        }
        for t in &self.exclude_tables {
            f.extend(args!["--exclude-table", t]);
        }
        f.extend(self.extra_args.iter().cloned());
        f
    }
}

/// `YYYYMMDD-HHMMSS` in local time, as backup.ts names files.
pub fn timestamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

/// Keep a name component safe in a file name on every OS.
fn file_safe(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect()
}

pub async fn run_backup(o: &BackupOptions, password: &str, rep: &Reporter) -> Result<BackupResult> {
    o.validate()?;
    let t = Target::resolve(&o.target, password, true, rep).await?;

    let out_dir = expand_home(o.out_dir.trim());
    let out_dir = std::path::absolute(&out_dir).unwrap_or(out_dir);
    tokio::fs::create_dir_all(&out_dir)
        .await
        .map_err(|e| Error::Msg(format!("could not create {}: {e}", out_dir.display())))?;
    let base = match o.custom_base()? {
        Some(b) => b,
        None => format!("{}_{}_{}", file_safe(&t.db_name), file_safe(t.origin()), timestamp()),
    };
    let path = out_dir.join(format!("{base}{}", o.format.extension(o.gzip)));
    if tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return fail(format!("{} already exists; choose another file name", path.display()));
    }

    docker::ensure_image(&t.image, rep).await?;
    let conn = connect(&t, &t.db_name, rep).await?;
    let result = dump(o, &t, &conn, &out_dir, &base, &path, rep).await;
    conn.close().await;
    result
}

async fn dump(
    o: &BackupOptions,
    t: &Target,
    conn: &Connection,
    out_dir: &Path,
    base: &str,
    path: &Path,
    rep: &Reporter,
) -> Result<BackupResult> {
    warn_if_client_older(t, conn, rep);
    rep.info(format!("connected to {}, server is PostgreSQL {}", conn.describe, conn.server_version()));

    let is_dir = o.format == DumpFormat::Directory;
    let mut guard = ContainerGuard::new();
    let mut argv = guard.run_args();
    argv.extend(conn.docker_args.iter().cloned());

    let mut pg = args!["pg_dump", format!("-F{}", o.format.letter())];
    pg.extend(o.pg_dump_flags());
    pg.push("--verbose".into()); // names each table on stderr: our progress item

    if is_dir {
        // Directory format writes many files, so it needs a mount rather than
        // a stream. Match the host uid/gid so the result is not owned by root.
        argv.extend(args!["-v", format!("{}:/backup", out_dir.display())]);
        #[cfg(unix)]
        {
            // SAFETY: getuid/getgid cannot fail and have no preconditions.
            let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
            argv.extend(args!["--user", format!("{uid}:{gid}")]);
        }
        pg.extend(args!["-f", format!("/backup/{base}")]);
        if let Some(j) = o.jobs {
            pg.extend(args!["-j", j]);
        }
    }
    pg.push(conn.uri(&t.db_name));
    argv.push(t.image.clone());
    argv.extend(pg);

    rep.phase(Phase::Dumping);
    rep.info(format!("dumping to {}", path.display()));
    let started = Instant::now();
    let mut partial = PartialOutput::new(path.to_owned());

    let mut child = process::command("docker")
        .args(&argv)
        .env("PGPASSWORD", &t.password)
        .stdin(Stdio::null())
        .stdout(if is_dir { Stdio::null() } else { Stdio::piped() })
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| process::spawn_error("docker", e))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take().expect("stderr is piped");

    let log = ClientLog::new("pg_dump: ");
    let written = AtomicU64::new(0);

    let copy = async {
        let Some(mut stdout) = stdout else { return Ok(()) };
        let file = tokio::fs::File::create(path).await?;
        let mut sink: Box<dyn AsyncWrite + Unpin + Send> =
            if o.gzip { Box::new(GzipEncoder::new(file)) } else { Box::new(file) };
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = stdout.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            sink.write_all(&buf[..n]).await?;
            written.fetch_add(n as u64, Ordering::Relaxed);
        }
        sink.shutdown().await // finishes the gzip trailer and flushes the file
    };
    let work = async { tokio::join!(copy, log.read(stderr)).0 };
    let bytes = if is_dir { Bytes::DirSize(path.to_owned()) } else { Bytes::Counter(&written) };

    let copied: std::io::Result<()> = tokio::select! {
        r = work => r,
        () = ticker(rep, bytes, None, &log) => unreachable!("the ticker never ends"),
    };
    if let Err(e) = copied {
        return fail(format!("writing {} failed: {e}", path.display()));
    }

    let code = child.wait().await?.code().unwrap_or(-1);
    guard.disarm();
    if code != 0 {
        let said = log.tail_text(8);
        return fail(format!("pg_dump exited with code {code}{}", if said.is_empty() { String::new() } else { format!(":\n{said}") }));
    }

    partial.keep();
    let size = if is_dir { dir_size(path) } else { tokio::fs::metadata(path).await?.len() };
    let seconds = started.elapsed().as_secs_f64();
    rep.emit(Event::Progress { bytes: size, total: Some(size), item: None });
    rep.info(format!("done in {seconds:.1}s: {} ({:.1} MiB)", path.display(), size as f64 / 1048576.0));

    Ok(BackupResult {
        path: path.to_owned(),
        bytes: size,
        seconds,
        server_version: conn.server_version(),
        route: t.route(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(json: &str) -> BackupOptions {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn rejects_bad_combinations() {
        assert!(opts(r#"{"outDir":"/tmp","format":"c","gzip":true}"#).validate().is_err());
        assert!(opts(r#"{"outDir":"/tmp","format":"c","jobs":4}"#).validate().is_err());
        assert!(opts(r#"{"outDir":"/tmp","schemaOnly":true,"dataOnly":true}"#).validate().is_err());
        assert!(opts(r#"{"outDir":"/tmp","format":"d","jobs":4,"compression":9}"#).validate().is_ok());
    }

    #[test]
    fn builds_flags() {
        let o = opts(r#"{"outDir":"/tmp","noOwner":true,"noAcl":true,"noLargeObjects":true,"compression":3,"excludeTables":["audit.*"]}"#);
        assert_eq!(
            o.pg_dump_flags(),
            ["--no-owner", "--no-acl", "--no-blobs", "-Z", "3", "--exclude-table", "audit.*"]
        );
    }

    #[test]
    fn custom_file_names() {
        let named = |n: &str| opts(&format!(r#"{{"outDir":"/tmp","fileName":{n:?}}}"#)).custom_base();
        assert_eq!(named("nightly").unwrap().as_deref(), Some("nightly"));
        assert_eq!(named(" shop-2026.dump ").unwrap().as_deref(), Some("shop-2026"));
        assert_eq!(named("x.SQL.GZ").unwrap().as_deref(), Some("x"));
        assert_eq!(named("").unwrap(), None);
        assert!(named("../etc/x").is_err());
        assert!(named("a:b").is_err());
        assert!(named(".dump").is_err());
    }

    #[test]
    fn file_names_are_safe() {
        assert_eq!(file_safe("db/x y"), "db_x_y");
        assert_eq!(DumpFormat::Plain.extension(true), ".sql.gz");
    }
}
