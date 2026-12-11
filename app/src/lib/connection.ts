// Where a database is: the connection part of the backup and restore forms.

import type { TargetOptions } from "./api";

/** A server reached by host/port (optionally over SSH), or a local Docker container. */
export type Source = "server" | "container";
export type Environment = "production" | "staging" | "development" | "local";

export type ConnectionForm = {
  /** Tag of the postgres image: a preset from `pgVersions`, or typed when `customPgVersion`. */
  pgVersion: string;
  customPgVersion: boolean;
  source: Source;
  container: string;
  dbHost: string;
  dbPort: string;
  dbUser: string;
  /** Never saved; only sent with the job. */
  password: string;
  dbName: string;
  useSsh: boolean;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  sshKey: string;
};

export const defaultConnection = (): ConnectionForm => ({
  pgVersion: "14",
  customPgVersion: false,
  source: "server",
  container: "",
  dbHost: "localhost",
  dbPort: "5432",
  dbUser: "",
  password: "",
  dbName: "",
  useSsh: false,
  sshHost: "",
  sshPort: "22",
  sshUser: "",
  sshKey: "",
});

export const pgVersions = ["18", "17", "16", "15", "14", "13", "12"];

export const sources: { value: Source; label: string }[] = [
  { value: "server", label: "Server" },
  { value: "container", label: "Docker container" },
];

export const environments: { value: Environment; label: string; color: string }[] = [
  { value: "production", label: "Production", color: "#c0392b" },
  { value: "staging", label: "Staging", color: "#c9a063" },
  { value: "development", label: "Dev", color: "#3a6fd8" },
  { value: "local", label: "Local", color: "#8a93a3" },
];

export type Errors<F> = Partial<Record<keyof F, string>>;

export const isPort = (s: string) => /^\d+$/.test(s) && +s >= 1 && +s <= 65535;
/** A Docker image tag: letters, digits, `_`, `.`, `-`; at most 128 characters. */
export const isImageTag = (s: string) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(s);

/**
 * `dbNameRequired`: a restore always needs to know which database to write
 * into; a backup of a container can fall back to its POSTGRES_DB.
 */
export function validateConnection(f: ConnectionForm, dbNameRequired = false): Errors<ConnectionForm> {
  const e: Errors<ConnectionForm> = {};
  if (f.customPgVersion && !isImageTag(f.pgVersion.trim())) {
    e.pgVersion = f.pgVersion.trim() ? "Not a valid image tag" : "Required";
  }
  if (dbNameRequired && !f.dbName.trim()) e.dbName = "Required";
  if (f.source === "container") {
    // User, database and password default to the container's POSTGRES_* env.
    if (!f.container.trim()) e.container = "Required";
    if (f.dbPort && !isPort(f.dbPort)) e.dbPort = "1–65535";
    return e;
  }
  if (!f.dbHost.trim()) e.dbHost = "Required";
  if (!isPort(f.dbPort)) e.dbPort = "1–65535";
  if (!f.dbUser.trim()) e.dbUser = "Required";
  if (!f.dbName.trim()) e.dbName = "Required";
  if (f.useSsh) {
    if (!f.sshHost.trim()) e.sshHost = "Required";
    if (!isPort(f.sshPort)) e.sshPort = "1–65535";
  }
  return e;
}

const opt = (s: string) => (s.trim() ? s.trim() : undefined);

/** Where the database is, for the engine (also used by Test). */
export function toTarget(f: ConnectionForm): TargetOptions {
  if (f.source === "container") {
    return {
      dbContainer: f.container.trim(),
      dbPort: f.dbPort.trim() ? +f.dbPort : undefined,
      dbUser: opt(f.dbUser),
      dbName: opt(f.dbName),
      pgVersion: f.pgVersion.trim(),
    };
  }
  return {
    ssh: f.useSsh
      ? { host: f.sshHost.trim(), user: opt(f.sshUser), port: +f.sshPort, key: opt(f.sshKey) }
      : undefined,
    dbHost: f.dbHost.trim(),
    dbPort: +f.dbPort,
    dbUser: f.dbUser.trim(),
    dbName: f.dbName.trim(),
    pgVersion: f.pgVersion.trim(),
  };
}

/** The host shown for a connection: the container, the SSH server or the database host. */
export function originOf(f: ConnectionForm): string {
  return (f.source === "container" ? f.container : f.useSsh ? f.sshHost : f.dbHost).trim();
}

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The connection flags shared by backup.ts and restore.ts. */
export function connectionArgs(f: ConnectionForm): string[] {
  const a: string[] = [];
  if (f.source === "container") {
    a.push("--db-container", f.container);
    if (f.dbPort.trim()) a.push("--db-port", f.dbPort);
    if (f.dbUser.trim()) a.push("--db-user", f.dbUser);
    if (f.dbName.trim()) a.push("--db-name", f.dbName);
  } else {
    if (f.useSsh) {
      a.push("--ssh-host", f.sshHost);
      if (f.sshUser) a.push("--ssh-user", f.sshUser);
      if (f.sshPort !== "22") a.push("--ssh-port", f.sshPort);
      if (f.sshKey) a.push("--ssh-key", f.sshKey);
    }
    a.push("--db-host", f.dbHost, "--db-port", f.dbPort, "--db-name", f.dbName, "--db-user", f.dbUser);
  }
  a.push("--pg-version", f.pgVersion.trim());
  return a;
}

export const toShell = (argv: string[]) => argv.map(shellQuote).join(" ");
