// Typed wrappers around the Tauri commands in app/src-tauri/src/lib.rs.
import { Channel, invoke } from "@tauri-apps/api/core";

// ---------------------------------------------------------------- environment

export type ToolStatus = {
  name: string;
  installed: boolean;
  ready: boolean;
  version: string | null;
  detail: string | null;
};

export type Environment = { docker: ToolStatus; ssh: ToolStatus };

export const checkEnvironment = () => invoke<Environment>("check_environment");

export type RunningContainer = { name: string; image: string; looksLikePostgres: boolean };

export const listContainers = () => invoke<RunningContainer[]>("list_containers");

// ---------------------------------------------------------------- targets

export type SshOptions = {
  host: string;
  user?: string;
  port?: number;
  auth?: "key" | "password";
  key?: string;
  /** Password, or the key's passphrase. */
  secret?: string;
  opts?: string[];
};

/** Where the database is (pgbm_core::connect::TargetOptions). */
export type TargetOptions = {
  ssh?: SshOptions;
  dbContainer?: string;
  dbHost?: string;
  dbPort?: number;
  dbUser?: string;
  dbName?: string;
  pgVersion: string;
  image?: string;
  netMode?: "auto" | "gateway" | "host" | "direct";
};

export type TestResult = {
  serverVersion: string;
  describe: string;
  dbName: string;
  dbUser: string;
  dbSize: number | null;
  millis: number;
};

export const testConnection = (target: TargetOptions, password: string) =>
  invoke<TestResult>("test_connection", { target, password });

// ---------------------------------------------------------------- jobs

export type Phase = "pullingImage" | "openingTunnel" | "connecting" | "preparing" | "dumping" | "restoring";

export type EngineEvent =
  | { type: "log"; level: "info" | "warn" | "debug"; message: string }
  | { type: "phase"; phase: Phase }
  | { type: "progress"; bytes: number; total: number | null; item: string | null };

export type JobEvent<R> =
  | { kind: "update"; event: EngineEvent }
  | { kind: "finished"; result: R }
  | { kind: "failed"; error: string }
  | { kind: "cancelled" };

function startJob<R>(command: string, args: Record<string, unknown>, onEvent: (e: JobEvent<R>) => void) {
  const channel = new Channel<JobEvent<R>>();
  channel.onmessage = onEvent;
  return invoke<number>(command, { ...args, onEvent: channel });
}

export const cancelJob = (id: number) => invoke<boolean>("cancel_job", { id });

// ---------------------------------------------------------------- backup

export type DumpFormat = "c" | "p" | "d" | "t";

/** pgbm_core::backup::BackupOptions */
export type BackupOptions = TargetOptions & {
  outDir: string;
  /** Without extension; default <db>_<origin>_<timestamp>. */
  fileName?: string;
  format: DumpFormat;
  gzip?: boolean;
  jobs?: number;
  compression?: number;
  schemaOnly?: boolean;
  dataOnly?: boolean;
  schemas?: string[];
  excludeTables?: string[];
  noOwner?: boolean;
  noAcl?: boolean;
  noLargeObjects?: boolean;
  clean?: boolean;
  create?: boolean;
  extraArgs?: string[];
};

export type BackupResult = { path: string; bytes: number; seconds: number; serverVersion: string; route: string };

export const startBackup = (options: BackupOptions, password: string, onEvent: (e: JobEvent<BackupResult>) => void) =>
  startJob("start_backup", { options, password }, onEvent);

// ---------------------------------------------------------------- restore

/** pgbm_core::restore::RestoreOptions */
export type RestoreOptions = TargetOptions & {
  file: string;
  createDb?: boolean;
  dropDb?: boolean;
  maintenanceDb?: string;
  clean?: boolean;
  noOwner?: boolean;
  noAcl?: boolean;
  singleTransaction?: boolean;
  exitOnError?: boolean;
  continueOnError?: boolean;
  jobs?: number;
  schemas?: string[];
  tables?: string[];
  extraArgs?: string[];
};

export type RestoreResult = { dbName: string; seconds: number; serverVersion: string; route: string };

export const startRestore = (options: RestoreOptions, password: string, onEvent: (e: JobEvent<RestoreResult>) => void) =>
  startJob("start_restore", { options, password }, onEvent);

export type DumpFile = {
  path: string;
  kind: "custom" | "tar" | "plain" | "directory";
  gzipped: boolean;
  bytes: number;
};

export const describeDump = (path: string) => invoke<DumpFile>("describe_dump", { path });

export const listArchive = (path: string, pgVersion: string) => invoke<string>("list_archive", { path, pgVersion });

/** A dump found in a folder; `modified` is milliseconds since the epoch. */
export type DumpEntry = DumpFile & { modified: number | null };

export const listDumps = (dir: string) => invoke<DumpEntry[]>("list_dumps", { dir });

/** Whether postgres:<pgVersion> is already downloaded; rejects when Docker is not running. */
export const imageStatus = (pgVersion: string) => invoke<boolean>("image_status", { pgVersion });
