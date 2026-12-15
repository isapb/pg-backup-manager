//! Tauri shell for PG Backup Manager. All backup/restore logic lives in
//! `pgbm-core`; this crate exposes it to the frontend as commands and runs
//! backups and restores as cancellable background jobs.

mod connections;

use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use pgbm_core::backup::{BackupOptions, run_backup};
use pgbm_core::connect::{Target, TargetOptions, connect};
use pgbm_core::docker::{self, RunningContainer};
use pgbm_core::env::Environment;
use pgbm_core::events::{Event, Reporter};
use pgbm_core::restore::{self, DumpEntry, DumpFile, RestoreOptions, run_restore};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

use connections::{Connection, Store};

type CmdResult<T> = Result<T, String>;

/// Running jobs, each with the sender that cancels it.
#[derive(Default)]
struct Jobs {
    next: AtomicU64,
    running: Mutex<HashMap<u64, oneshot::Sender<()>>>,
}

/// What a job sends to the frontend. `update`s while it runs, then exactly
/// one of `finished`, `failed` or `cancelled`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum JobEvent {
    Update { event: Event },
    Finished { result: serde_json::Value },
    Failed { error: String },
    Cancelled,
}

/// Run `job` in the background, streaming its events to `channel`.
/// Cancelling drops the job's future, which kills its containers and tunnel
/// and deletes any half-written dump.
fn spawn_job<Fut, R>(app: AppHandle, channel: Channel<JobEvent>, job: impl FnOnce(Reporter) -> Fut) -> u64
where
    Fut: Future<Output = pgbm_core::Result<R>> + Send + 'static,
    R: Serialize,
{
    let jobs = app.state::<Jobs>();
    let id = jobs.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (cancel_tx, cancel_rx) = oneshot::channel();
    jobs.running.lock().unwrap().insert(id, cancel_tx);

    let updates = channel.clone();
    let rep = Reporter::new(move |event| {
        let _ = updates.send(JobEvent::Update { event });
    });
    let work = job(rep);

    tauri::async_runtime::spawn(async move {
        let outcome = tokio::select! {
            r = work => match r {
                Ok(v) => JobEvent::Finished { result: serde_json::to_value(v).unwrap_or_default() },
                Err(e) => JobEvent::Failed { error: e.to_string() },
            },
            _ = cancel_rx => JobEvent::Cancelled,
        };
        app.state::<Jobs>().running.lock().unwrap().remove(&id);
        let _ = channel.send(outcome);
    });
    id
}

/// Report whether docker and ssh are available, for the startup check.
#[tauri::command]
async fn check_environment() -> Environment {
    pgbm_core::env::check().await
}

/// Running containers, PostgreSQL-looking ones first.
#[tauri::command]
async fn list_containers() -> CmdResult<Vec<RunningContainer>> {
    docker::list_running_containers().await.map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TestResult {
    server_version: String,
    describe: String,
    db_name: String,
    db_user: String,
    db_size: Option<u64>,
    millis: u64,
}

/// Connect the way a backup would (tunnel, network probing), then disconnect.
#[tauri::command]
async fn test_connection(target: TargetOptions, password: String) -> CmdResult<TestResult> {
    let rep = Reporter::silent();
    let t = Target::resolve(&target, &password, true, &rep).await.map_err(|e| e.to_string())?;
    docker::ensure_image(&t.image, &rep).await.map_err(|e| e.to_string())?;
    let started = Instant::now();
    let conn = connect(&t, &t.db_name, &rep).await.map_err(|e| e.to_string())?;
    let result = TestResult {
        server_version: conn.server_version(),
        describe: conn.describe.clone(),
        db_name: t.db_name.clone(),
        db_user: t.db_user.clone(),
        db_size: conn.db_size,
        millis: started.elapsed().as_millis() as u64,
    };
    conn.close().await;
    Ok(result)
}

#[tauri::command]
fn start_backup(
    app: AppHandle,
    options: BackupOptions,
    password: String,
    on_event: Channel<JobEvent>,
) -> u64 {
    spawn_job(app, on_event, move |rep| async move { run_backup(&options, &password, &rep).await })
}

#[tauri::command]
fn start_restore(
    app: AppHandle,
    options: RestoreOptions,
    password: String,
    on_event: Channel<JobEvent>,
) -> u64 {
    spawn_job(app, on_event, move |rep| async move { run_restore(&options, &password, &rep).await })
}

/// Returns false if the job had already finished.
#[tauri::command]
fn cancel_job(jobs: State<'_, Jobs>, id: u64) -> bool {
    match jobs.running.lock().unwrap().remove(&id) {
        Some(tx) => tx.send(()).is_ok(),
        None => false,
    }
}

/// Format, compression and size of a dump file, read from its bytes.
#[tauri::command]
async fn describe_dump(path: String) -> CmdResult<DumpFile> {
    tauri::async_runtime::spawn_blocking(move || restore::describe_dump(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Whether the postgres:<version> client image is already downloaded.
#[tauri::command]
async fn image_status(pg_version: String) -> CmdResult<bool> {
    pgbm_core::docker::image_present(&format!("postgres:{}", pg_version.trim())).await.map_err(|e| e.to_string())
}

/// Dumps in a folder, newest first.
#[tauri::command]
async fn list_dumps(dir: String) -> CmdResult<Vec<DumpEntry>> {
    tauri::async_runtime::spawn_blocking(move || restore::list_dumps(&dir))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// `pg_restore -l` of an archive.
#[tauri::command]
async fn list_archive(path: String, pg_version: String) -> CmdResult<String> {
    restore::list_archive(&path, &format!("postgres:{pg_version}"), &Reporter::silent())
        .await
        .map_err(|e| e.to_string())
}

/// Saved connections, newest first as stored.
#[tauri::command]
async fn list_connections(store: State<'_, Store>) -> CmdResult<Vec<Connection>> {
    store.list()
}

/// Create (no id) or replace a connection; returns it with its id and timestamps.
#[tauri::command]
async fn save_connection(store: State<'_, Store>, connection: Connection) -> CmdResult<Connection> {
    store.save(connection)
}

/// Merge bookkeeping fields (e.g. the last backup) into a connection.
#[tauri::command]
async fn update_connection(store: State<'_, Store>, id: String, fields: Connection) -> CmdResult<bool> {
    store.merge(&id, fields)
}

#[tauri::command]
async fn delete_connection(store: State<'_, Store>, id: String) -> CmdResult<bool> {
    store.delete(&id)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    pgbm_core::env::augment_path();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Jobs::default())
        .setup(|app| {
            // ~/.config/<identifier>/connections.json on Linux; the platform's
            // config folder elsewhere.
            let dir = app.path().app_config_dir()?;
            app.manage(Store::new(dir.join("connections.json")));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            check_environment,
            list_containers,
            test_connection,
            start_backup,
            start_restore,
            cancel_job,
            describe_dump,
            list_dumps,
            image_status,
            list_archive,
            list_connections,
            save_connection,
            update_connection,
            delete_connection,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
