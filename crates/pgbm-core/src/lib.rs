//! Backup and restore engine for PG Backup Manager.
//!
//! The Rust port of the original TypeScript scripts (`backup.ts`, `restore.ts`,
//! `pgdocker.ts`). It has no UI dependencies, so the Tauri app and any future
//! CLI can share it.
//!
//! The PostgreSQL client tools are never installed locally: `pg_dump`,
//! `pg_restore` and `psql` run in a throwaway `postgres:<version>` container,
//! optionally reaching the server through an SSH tunnel.
//!
//! - [`backup::run_backup`] / [`restore::run_restore`]: the two jobs
//! - [`connect`]: target resolution, the SSH tunnel and container networking
//! - [`events`]: progress reporting to the UI
//!
//! Cancel a job by dropping its future: client containers are killed, the
//! tunnel is closed, and a half-written dump is deleted.

// Nested `if`s read better than let-chains for these optional-default steps.
#![allow(clippy::collapsible_if)]

pub mod backup;
pub mod connect;
pub mod docker;
pub mod dump;
pub mod env;
pub mod error;
pub mod events;
pub mod net;
pub mod paths;
pub mod process;
pub mod restore;
pub mod ssh;
mod stream;

pub use error::{Error, Result, fail};
