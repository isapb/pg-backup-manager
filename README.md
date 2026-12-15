# PG Backup Manager

A desktop app for backing up and restoring PostgreSQL databases, locally or through an SSH tunnel, without installing any PostgreSQL tools on your machine.

![Backups dashboard](docs/screenshots/backups.png)

`pg_dump`, `pg_restore` and `psql` run in throwaway `postgres:<version>` Docker containers, so you can match the server's version by picking an image tag. Dumps are streamed straight to a file on your computer.

## Features

- **Backups:** custom, plain SQL (optionally gzipped), directory or tar format; schema and/or data; compression level; ownership and large-object options. An existing file is never overwritten.
- **Restores:** pick a dump from your backups folder, choose the target, clean / create / single-transaction / parallel jobs. Production targets ask you to type the database name first.
- **SSH tunnels:** reach databases that are only visible from a bastion or the database server, with a key file (`.pem` works as-is) or a password.
- **Docker containers:** back up or restore a Postgres running in a local container. Its user, database and password are read from the container.
- **Saved connections:** keep each server and its tunnel together, then start a backup or restore in one click.
- **Step-by-step or single-page forms**, a test-connection button, and a check that tells you when the Postgres image still has to be downloaded.

| Connections | New backup |
| --- | --- |
| ![Connections](docs/screenshots/connections.png) | ![New backup, step by step](docs/screenshots/new-backup.png) |

## Requirements

- **Docker**, running, and usable by your user.
- **OpenSSH client** (`ssh`), only for tunnelled connections.

## Download and run

Build the AppImage (see below), make it executable and start it:

```sh
chmod +x "PG Backup Manager_0.1.0_amd64_glibc2.35.AppImage"
./"PG Backup Manager_0.1.0_amd64_glibc2.35.AppImage"
```

The portable build runs on Ubuntu 22.04+, Debian 12+, Fedora 36+, Linux Mint 21+ and current Arch-based distributions.

## Saved connections and passwords

Connections are stored in `~/.config/com.eprisma.pgbackupmanager/connections.json`, readable only by your user.

Passwords are **not** saved unless you tick *Save the passwords on this device* on a connection. When you do, they are stored **unencrypted** in that file. Otherwise you are asked for them at each run.

## Development

The project is a [Tauri 2](https://v2.tauri.app/) app:

| Path | What it is |
| --- | --- |
| `crates/pgbm-core` | Rust engine: Docker, SSH tunnels, backup and restore |
| `app/src-tauri` | Tauri shell: commands, saved connections |
| `app/src` | React 19 + Vite frontend |
| `backup.ts`, `restore.ts`, `pgdocker.ts` | The original command-line scripts |
| `build/appimage`, `scripts/` | Portable AppImage build |

You need Rust, Node.js 22+ and the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux).

```sh
cd app
npm install
npm run tauri dev      # run the app with hot reload
npm run check          # type-check the frontend
cargo test             # Rust tests (from the repository root)
```

### Building an AppImage

**Portable** (runs on older distributions too). Builds inside an Ubuntu 22.04 container and only needs Docker:

```sh
scripts/build-appimage.sh
# → dist/appimage/PG Backup Manager_0.1.0_amd64_glibc2.35.AppImage
```

**Quick local build.** Only runs on systems as new as the one it was built on:

```sh
cd app
npm run tauri build -- --bundles appimage
# → target/release/bundle/appimage/
```

## Command-line scripts

The original scripts still work, with Node.js 22.18+ and Docker:

```sh
node backup.ts --ssh-host db.example.com --db-name app --db-user app
node backup.ts --db-container my-postgres
node restore.ts backups/app_2026-01-01.dump --db-name app --db-user app
node backup.ts --help
```

Dumps go to `./backups/` by default. That folder is ignored by git, because dumps contain real data.

## License

MIT
