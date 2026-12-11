// State, defaults and validation for the Restore form.
//
// Which options apply depends on the dump's format, read from its bytes by
// the engine (`DumpFile.kind`), so most helpers take the chosen dump too.

import type { DumpFile, RestoreOptions } from "./api";
import {
  type ConnectionForm,
  type Environment,
  type Errors as FieldErrors,
  connectionArgs,
  defaultConnection,
  toShell,
  toTarget,
  validateConnection,
} from "./connection";

export type RestoreForm = ConnectionForm & {
  // 1 · Backup file
  /** Folder whose dumps are listed. */
  dumpsDir: string;
  /** The chosen dump: a file, or a directory-format dump folder. */
  file: string;

  // 2 · Target (plus the fields of ConnectionForm; dbName is the target database)
  environment: Environment;

  // 3 · Options
  clean: boolean;
  createDb: boolean;
  singleTransaction: boolean;
  noOwner: boolean;
  jobs: number;
};

export const defaultRestoreForm = (): RestoreForm => ({
  ...defaultConnection(),
  dumpsDir: "",
  file: "",
  environment: "local",
  clean: true,
  createDb: false,
  singleTransaction: true,
  noOwner: true,
  jobs: 4,
});

export type DumpKind = DumpFile["kind"];

export const kindLabel: Record<DumpKind, string> = {
  custom: "custom",
  tar: "tar",
  plain: "plain SQL",
  directory: "directory",
};

/** What the engine accepts for each dump format (see RestoreOptions::validate). */
export function optionRules(kind: DumpKind | undefined) {
  const archive = kind !== "plain";
  return {
    /** --clean and --no-owner are pg_restore options; plain SQL goes through psql. */
    clean: archive,
    noOwner: archive,
    /** pg_restore cannot run a tar archive in parallel. */
    jobs: kind === "custom" || kind === "directory",
  };
}

/** Jobs actually used: one unless the format allows more and there is no single transaction. */
export function effectiveJobs(f: RestoreForm, kind: DumpKind | undefined): number {
  return optionRules(kind).jobs && !f.singleTransaction ? f.jobs : 1;
}

export type Errors = FieldErrors<RestoreForm>;

export function validate(f: RestoreForm): Errors {
  const e: Errors = validateConnection(f, true);
  if (!f.file.trim()) e.file = "Choose a backup";
  return e;
}

export function toRestoreOptions(f: RestoreForm, kind: DumpKind | undefined): RestoreOptions {
  const rules = optionRules(kind);
  const jobs = effectiveJobs(f, kind);
  return {
    ...toTarget(f),
    // Restore always names its database, even into a container.
    dbName: f.dbName.trim(),
    file: f.file.trim(),
    createDb: f.createDb,
    clean: rules.clean && f.clean,
    noOwner: rules.noOwner && f.noOwner,
    singleTransaction: f.singleTransaction,
    jobs: jobs > 1 ? jobs : undefined,
  };
}

/** The equivalent restore.ts invocation. The password is left out: the script prompts for it. */
export function toCliCommand(f: RestoreForm, kind: DumpKind | undefined): string {
  const o = toRestoreOptions(f, kind);
  const a = ["node", "restore.ts", f.file || "<dump-file>", ...connectionArgs(f)];
  if (o.createDb) a.push("--create-db");
  if (o.clean) a.push("--clean");
  if (o.noOwner) a.push("--no-owner");
  if (o.singleTransaction) a.push("--single-transaction");
  if (o.jobs) a.push("-j", String(o.jobs));
  return toShell(a);
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

/**
 * The database a dump came from, read from backup.ts's naming
 * (`<db>_<origin>_<YYYYMMDD-HHMMSS><ext>`), or the bare file name.
 */
export function guessDbName(path: string): string {
  const name = baseName(path).replace(/\.(dump|tar|sql)(\.gz)?$/i, "").replace(/\.gz$/i, "");
  const m = /^(.+)_[^_]+_\d{8}-\d{6}$/.exec(name);
  return (m ? m[1] : name).replace(/[^\w$-]/g, "_");
}

export { baseName };
