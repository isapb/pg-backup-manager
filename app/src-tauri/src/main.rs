// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // On Windows ssh runs this binary as its SSH_ASKPASS helper to read the
    // password / key passphrase; answer and exit before starting the app.
    if pgbm_core::ssh::askpass::run_if_helper() {
        return;
    }
    appimage_webkit_workaround();
    pg_backup_manager_lib::run()
}

/// The AppImage carries its own WebKitGTK, whose DMA-BUF renderer shows a
/// blank window with some host graphics stacks (often NVIDIA or Wayland).
/// Turn it off when running as an AppImage, unless the user chose otherwise.
fn appimage_webkit_workaround() {
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_some() && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: first thing in main, before any other thread exists.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
}
