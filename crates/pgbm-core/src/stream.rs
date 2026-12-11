//! Plumbing shared by backup and restore while a client tool runs.

use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader, ReadBuf};

use crate::events::{Event, Reporter};

/// What pg_dump / pg_restore / psql said on stderr: the item it is working on
/// (from `--verbose`), the last lines for error messages, and an error count.
pub(crate) struct ClientLog {
    /// e.g. "pg_dump: " — lines with it are progress, or errors after "error:".
    prefix: &'static str,
    item: Mutex<Option<String>>,
    tail: Mutex<VecDeque<String>>,
    errors: AtomicU32,
}

const TAIL: usize = 40;

impl ClientLog {
    pub fn new(prefix: &'static str) -> Self {
        Self { prefix, item: Mutex::new(None), tail: Mutex::new(VecDeque::new()), errors: AtomicU32::new(0) }
    }

    pub async fn read(&self, pipe: impl AsyncRead + Unpin) {
        let mut lines = BufReader::new(pipe).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            self.line(&line);
        }
    }

    fn line(&self, line: &str) {
        let line = line.trim_end();
        if line.is_empty() {
            return;
        }
        let rest = line.strip_prefix(self.prefix);
        let is_error = line.contains("ERROR:")
            || line.contains("FATAL:")
            || rest.is_some_and(|r| r.starts_with("error:"));
        let is_warning = rest.is_some_and(|r| r.starts_with("warning:"));

        if is_error {
            self.errors.fetch_add(1, Ordering::Relaxed);
        }
        match rest {
            Some(r) if !is_error && !is_warning && !r.starts_with("detail:") && !r.starts_with("hint:") => {
                if let Ok(mut item) = self.item.lock() {
                    *item = Some(r.replace('"', ""));
                }
            }
            _ => {}
        }
        // Progress chatter would push the useful lines out of the tail.
        if is_error || is_warning || rest.is_none() || rest.is_some_and(|r| r.starts_with("detail:") || r.starts_with("hint:")) {
            if let Ok(mut tail) = self.tail.lock() {
                if tail.len() == TAIL {
                    tail.pop_front();
                }
                tail.push_back(line.to_owned());
            }
        }
    }

    pub fn item(&self) -> Option<String> {
        self.item.lock().ok().and_then(|i| i.clone())
    }

    pub fn errors(&self) -> u32 {
        self.errors.load(Ordering::Relaxed)
    }

    /// The last `n` noteworthy lines, indented, for an error message.
    pub fn tail_text(&self, n: usize) -> String {
        let tail = self.tail.lock().map(|t| t.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
        tail[tail.len().saturating_sub(n)..].iter().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")
    }
}

/// Where the progress byte count comes from.
pub(crate) enum Bytes<'a> {
    Counter(&'a AtomicU64),
    /// Size of a directory being written (directory-format dumps).
    DirSize(PathBuf),
}

/// Emit a progress event a few times a second, forever. Race it against the work.
pub(crate) async fn ticker(rep: &Reporter, bytes: Bytes<'_>, total: Option<u64>, log: &ClientLog) {
    loop {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let b = match &bytes {
            Bytes::Counter(c) => c.load(Ordering::Relaxed),
            Bytes::DirSize(p) => {
                let p = p.clone();
                tokio::task::spawn_blocking(move || dir_size(&p)).await.unwrap_or(0)
            }
        };
        rep.emit(Event::Progress { bytes: b, total, item: log.item() });
    }
}

pub fn dir_size(p: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(p) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => dir_size(&e.path()),
            Ok(m) => m.len(),
            Err(_) => 0,
        })
        .sum()
}

/// Deletes a half-written dump unless [`keep`](PartialOutput::keep) is called,
/// so a failed or cancelled run never leaves something that looks like a good backup.
pub(crate) struct PartialOutput {
    path: PathBuf,
    keep: bool,
}

impl PartialOutput {
    pub fn new(path: PathBuf) -> Self {
        Self { path, keep: false }
    }
    pub fn keep(&mut self) {
        self.keep = true;
    }
}

impl Drop for PartialOutput {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        let _ = if self.path.is_dir() { std::fs::remove_dir_all(&self.path) } else { std::fs::remove_file(&self.path) };
    }
}

/// An `AsyncRead` that counts the bytes passing through.
pub(crate) struct Counting<R> {
    inner: R,
    n: Arc<AtomicU64>,
}

impl<R> Counting<R> {
    pub fn new(inner: R, n: Arc<AtomicU64>) -> Self {
        Self { inner, n }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for Counting<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &r {
            self.n.fetch_add((buf.filled().len() - before) as u64, Ordering::Relaxed);
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_items_and_errors() {
        let log = ClientLog::new("pg_dump: ");
        log.line("pg_dump: dumping contents of table \"public.invoices\"");
        assert_eq!(log.item().as_deref(), Some("dumping contents of table public.invoices"));
        log.line("pg_dump: error: query failed: ERROR:  permission denied for table secrets");
        assert_eq!(log.errors(), 1);
        assert!(log.tail_text(5).contains("permission denied"));
        // The error did not replace the item.
        assert_eq!(log.item().as_deref(), Some("dumping contents of table public.invoices"));
    }

    #[test]
    fn counts_psql_errors() {
        let log = ClientLog::new("psql:");
        log.line("psql:<stdin>:12: ERROR:  relation \"x\" already exists");
        assert_eq!(log.errors(), 1);
    }
}
