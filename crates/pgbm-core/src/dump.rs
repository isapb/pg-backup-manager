//! Identify a dump from its bytes rather than trusting the file extension.
//! Port of `sniff()` / `detectKind()` from `restore.ts`.

use std::io::Read;
use std::path::Path;

use flate2::read::GzDecoder;
use serde::Serialize;

use crate::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DumpKind {
    /// `pg_dump -Fc`
    Custom,
    /// `pg_dump -Ft`
    Tar,
    /// `pg_dump -Fp` (SQL text)
    Plain,
    /// `pg_dump -Fd`
    Directory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct DumpInfo {
    pub kind: DumpKind,
    pub gzipped: bool,
}

const SNIFF_LEN: usize = 512;

pub fn sniff(buf: &[u8]) -> DumpKind {
    // pg_dump custom archives start with the magic string "PGDMP".
    if buf.starts_with(b"PGDMP") {
        return DumpKind::Custom;
    }
    // tar stores "ustar" at offset 257 of the first header block.
    if buf.len() > 262 && &buf[257..262] == b"ustar" {
        return DumpKind::Tar;
    }
    DumpKind::Plain
}

pub fn is_gzip(buf: &[u8]) -> bool {
    buf.len() > 1 && buf[0] == 0x1f && buf[1] == 0x8b
}

/// Read enough of the start of `path` to identify it, decompressing gzip when needed.
pub fn detect_kind(path: &Path) -> Result<DumpInfo> {
    let meta = std::fs::metadata(path)?;

    if meta.is_dir() {
        if !path.join("toc.dat").is_file() {
            return Err(Error::NotADirectoryDump { path: path.to_owned() });
        }
        return Ok(DumpInfo { kind: DumpKind::Directory, gzipped: false });
    }
    if meta.len() == 0 {
        return Err(Error::EmptyFile { path: path.to_owned() });
    }

    let mut head = Vec::with_capacity(SNIFF_LEN);
    std::fs::File::open(path)?.take(SNIFF_LEN as u64).read_to_end(&mut head)?;

    if !is_gzip(&head) {
        return Ok(DumpInfo { kind: sniff(&head), gzipped: false });
    }

    // Decompress just the first chunk to see what is inside the gzip wrapper.
    let mut inner = Vec::with_capacity(SNIFF_LEN);
    GzDecoder::new(std::fs::File::open(path)?)
        .take(SNIFF_LEN as u64)
        .read_to_end(&mut inner)?;
    Ok(DumpInfo { kind: sniff(&inner), gzipped: true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pgbm-core-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    fn tar_header() -> Vec<u8> {
        let mut b = vec![0u8; 512];
        b[257..262].copy_from_slice(b"ustar");
        b
    }

    #[test]
    fn sniffs_formats() {
        assert_eq!(sniff(b"PGDMP\x01\x0e"), DumpKind::Custom);
        assert_eq!(sniff(&tar_header()), DumpKind::Tar);
        assert_eq!(sniff(b"--\n-- PostgreSQL database dump\n"), DumpKind::Plain);
    }

    #[test]
    fn detects_through_gzip() {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(b"PGDMP\x01\x0e rest of archive").unwrap();
        let p = temp_file("custom.dump.gz", &enc.finish().unwrap());
        assert_eq!(detect_kind(&p).unwrap(), DumpInfo { kind: DumpKind::Custom, gzipped: true });
    }

    #[test]
    fn rejects_empty_file() {
        let p = temp_file("empty.dump", b"");
        assert!(matches!(detect_kind(&p), Err(Error::EmptyFile { .. })));
    }
}
