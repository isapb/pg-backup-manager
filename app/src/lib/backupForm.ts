// State, defaults and validation for the New backup form.
// The connection part lives in ./connection.ts, shared with Restore.
//
// `toBackupOptions` maps the form to the Rust engine's options;
// `toCliCommand` gives the equivalent `node backup.ts …` command.

import type { BackupOptions, DumpFormat } from "./api";
import {
  type ConnectionForm,
  type Environment,
  type Errors as FieldErrors,
  connectionArgs,
  defaultConnection,
  originOf,
  toShell,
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
  return e;
}

/** Same naming as backup.ts: <db>_<origin>_<YYYYMMDD-HHMMSS><ext>. */
export function previewFileName(f: BackupForm, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const ts =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const origin = originOf(f) || "host";
  const ext = { c: ".dump", t: ".tar", d: "", p: f.gzip ? ".sql.gz" : ".sql" }[f.format];
  const db = f.dbName || (f.source === "container" ? "<POSTGRES_DB>" : "db");
  return `${db}_${origin}_${ts}${ext}`;
}

export function toBackupOptions(f: BackupForm): BackupOptions {
  const archive = f.format === "c" || f.format === "d";
  return {
    ...toTarget(f),
    outDir: f.outDir.trim(),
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

/** The equivalent backup.ts invocation. The password is left out: the script prompts for it. */
export function toCliCommand(f: BackupForm): string {
  const a: string[] = ["node", "backup.ts", ...connectionArgs(f)];
  a.push("--out", f.outDir, "-F", f.format);
  if (f.scope === "schema") a.push("--schema-only");
  if (f.scope === "data") a.push("--data-only");
  if (!f.ownershipAndGrants) a.push("--no-owner", "--no-acl");
  if (f.excludeLargeObjects) a.push("--pg-arg=--no-blobs");
  if (f.format === "p" && f.gzip) a.push("--gzip");
  if ((f.format === "c" || f.format === "d") && f.compression !== 6) a.push(`--pg-arg=--compress=${f.compression}`);
  if (f.format === "d") a.push("-j", String(f.jobs));
  return toShell(a);
}

export { toTarget };
