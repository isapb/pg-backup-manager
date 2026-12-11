# PG Backup Manager: desktop app

Tauri 2 + React 19 (TypeScript, Vite, React Router, CSS Modules). The backup/restore engine is the
`pgbm-core` crate in `../crates/pgbm-core`; `src-tauri` only exposes it to the UI
as commands (see `src/lib/api.ts` for the typed frontend side).

## Layout

```
Cargo.toml              Cargo workspace (app/src-tauri + crates/*)
crates/pgbm-core/       engine: Rust port of backup.ts / restore.ts / pgdocker.ts
                          (connect.rs: SSH tunnel + container networking, backup.rs, restore.rs)
app/src/                frontend: pages/ (Backups, NewBackup, Restore), components/, lib/api.ts
app/src-tauri/          Tauri shell, config, icons, capabilities
backup.ts, restore.ts   original Node scripts (still usable during the port)
```

## Develop

Requires Rust (rustup), Node 22+, and on Linux webkit2gtk-4.1. At runtime the app
needs Docker (pg_dump/psql run in a `postgres:<version>` container) and, for
tunnels, `ssh`.

```sh
cd app
npm install
npm run tauri dev          # run with hot reload
npm run check              # type-check the frontend (tsc)
cargo test -p pgbm-core    # engine unit tests (from the repo root)
cargo test -p pgbm-core --test docker_e2e -- --ignored   # real backups/restores in Docker
cargo test -p pgbm-core --test ssh_e2e -- --ignored      # backups and restores through a real SSH tunnel (needs sshd);
                                                         # PGBM_E2E_VERBOSE=1 prints the engine log with timings
npm run tauri build        # installers for the current OS
```

Installers are built per OS (Linux: AppImage/deb/rpm, Windows: msi/nsis,
macOS: app/dmg). For all three, use a GitHub Actions matrix with
`tauri-apps/tauri-action`.
