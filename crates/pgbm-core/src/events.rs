//! Progress reporting. The scripts printed to stderr; the engine sends
//! [`Event`]s to a [`Reporter`] instead, so a UI can show them.

use std::sync::Arc;

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    Log { level: Level, message: String },
    Phase { phase: Phase },
    /// `bytes` written (backup) or read from the dump file (restore).
    /// `total` is known for restores of a single file; `item` is the object
    /// pg_dump / pg_restore is working on, when it says.
    Progress { bytes: u64, total: Option<u64>, item: Option<String> },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    Info,
    Warn,
    Debug,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    PullingImage,
    OpeningTunnel,
    Connecting,
    Preparing,
    Dumping,
    Restoring,
}

/// Where events go. Cheap to clone.
#[derive(Clone)]
pub struct Reporter(Arc<dyn Fn(Event) + Send + Sync>);

impl Reporter {
    pub fn new(f: impl Fn(Event) + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }

    /// Drops every event.
    pub fn silent() -> Self {
        Self::new(|_| {})
    }

    pub fn emit(&self, e: Event) {
        (self.0)(e)
    }

    fn log(&self, level: Level, message: impl Into<String>) {
        self.emit(Event::Log { level, message: message.into() })
    }
    pub fn info(&self, m: impl Into<String>) {
        self.log(Level::Info, m)
    }
    pub fn warn(&self, m: impl Into<String>) {
        self.log(Level::Warn, m)
    }
    pub fn debug(&self, m: impl Into<String>) {
        self.log(Level::Debug, m)
    }
    pub fn phase(&self, phase: Phase) {
        self.emit(Event::Phase { phase })
    }
}

impl std::fmt::Debug for Reporter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Reporter")
    }
}
