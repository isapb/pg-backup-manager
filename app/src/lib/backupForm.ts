// State, defaults and validation for the New backup form.
// The connection part lives in ./connection.ts, shared with Restore.
//
// `toBackupOptions` maps the form to the Rust engine's options.

import type { BackupOptions, DumpFormat } from "./api";
import {
  type ConnectionForm,
  type Environment,
  type Errors as FieldErrors,
  defaultConnection,
  originOf,
  toTarget,
  validateConnection,
} from "./connection";

export type { DumpFormat, Environment };
export type Scope = "both" | "schema" | "data";

export type BackupForm = ConnectionForm & {
  // 1 · Source connection (plus the fields of ConnectionForm)
  name: string;
  color: number;
  environment: Environment;

  // 2 · Backup options
  format: DumpFormat;
  scope: Scope;
  compression: number; // 0–9, custom & directory formats
  gzip: boolean; // plain format
  jobs: number; // directory format
  ownershipAndGrants: boolean; // off => --no-owner --no-acl
  excludeLargeObjects: boolean; // --no-blobs

  // 3 · Destination
  outDir: string;
  /** Without extension; empty = <db>_<origin>_<timestamp>. */
  fileName: string;
};

export const defaultBackupForm = (outDir = ""): BackupForm => ({
  ...defaultConnection(),
  name: "",
  color: 0,
  environment: "development",
  format: "c",
  scope: "both",
  compression: 6,
  gzip: false,
  jobs: 4,
  ownershipAndGrants: true,
  excludeLargeObjects: false,
  outDir,
  fileName: "",
});

export const formats: { value: DumpFormat; label: string; hint: string }[] = [
  { value: "c", label: "Custom", hint: "pg_dump -Fc · compressed, restorable table by table" },
  { value: "p", label: "Plain SQL", hint: "Readable .sql script · restore with psql" },
  { value: "d", label: "Directory", hint: "Parallel dump, one file per table" },
  { value: "t", label: "Tar", hint: "Single .tar archive (no compression)" },
];

export const scopes: { value: Scope; label: string }[] = [
  { value: "both", label: "Schema + data" },
  { value: "schema", label: "Schema only" },
  { value: "data", label: "Data only" },
];

export type Errors = FieldErrors<BackupForm>;

export function validate(f: BackupForm): Errors {
  const e: Errors = validateConnection(f);
  if (!f.outDir.trim()) e.outDir = "Required";
  const base = stripDumpExtension(f.fileName.trim());
  if (f.fileName.trim() && (!base || base === "." || base === "..")) e.fileName = "Not a usable name";
  else if (/[/\\:*?"<>|\x00-\x1f]/.test(base)) e.fileName = "No / \\ : * ? \" < > |";
  return e;
}

/** What the engine does to a typed name: the format adds its own extension. */
export const stripDumpExtension = (name: string) => name.replace(/\.(sql\.gz|dump|tar|sql|gz)$/i, "");

export const extensionOf = (f: BackupForm) => ({ c: ".dump", t: ".tar", d: "", p: f.gzip ? ".sql.gz" : ".sql" })[f.format];

/** Same naming as backup.ts: <db>_<origin>_<YYYYMMDD-HHMMSS><ext>. */
export function previewFileName(f: BackupForm, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const ts =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const ext = extensionOf(f);
  const typed = stripDumpExtension(f.fileName.trim());
  if (typed) return typed + ext;
  const origin = originOf(f) || "host";
  const db = f.dbName || (f.source === "container" ? "<POSTGRES_DB>" : "db");
  return `${db}_${origin}_${ts}${ext}`;
}

export function toBackupOptions(f: BackupForm): BackupOptions {
  const archive = f.format === "c" || f.format === "d";
  return {
    ...toTarget(f),
    outDir: f.outDir.trim(),
    fileName: f.fileName.trim() || undefined,
    format: f.format,
    gzip: f.format === "p" ? f.gzip : undefined,
    jobs: f.format === "d" ? f.jobs : undefined,
    compression: archive ? f.compression : undefined,
    schemaOnly: f.scope === "schema",
    dataOnly: f.scope === "data",
    noOwner: !f.ownershipAndGrants,
    noAcl: !f.ownershipAndGrants,
    noLargeObjects: f.excludeLargeObjects,
  };
}

export { toTarget };
