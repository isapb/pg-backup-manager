// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // On Windows ssh runs this binary as its SSH_ASKPASS helper to read the
    // password / key passphrase; answer and exit before starting the app.
    if pgbm_core::ssh::askpass::run_if_helper() {
        return;
    }
    pg_backup_manager_lib::run()
}
