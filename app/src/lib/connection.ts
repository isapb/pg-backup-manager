// Where a database is: the connection part of the backup and restore forms.

import type { TargetOptions } from "./api";

/** A server reached by host/port (optionally over SSH), or a local Docker container. */
export type Source = "server" | "container";
/** How to log in to the SSH server (pgbm_core::ssh::SshAuth). */
export type SshAuth = "key" | "password";
export type Environment = "production" | "staging" | "development" | "local";

export type ConnectionForm = {
  /** The saved connection this form was filled from ("" when typed by hand). */
  connectionId: string;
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
  sshAuth: SshAuth;
  /** Key file (.pem / id_*); empty = the default keys and ssh-agent. */
  sshKey: string;
  /** SSH password, or the key's passphrase. Never saved; only sent with the job. */
  sshSecret: string;
};

export const defaultConnection = (): ConnectionForm => ({
  connectionId: "",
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
  sshAuth: "key",
  sshKey: "",
  sshSecret: "",
});

export const sshAuths: { value: SshAuth; label: string }[] = [
  { value: "key", label: "Key file (.pem)" },
  { value: "password", label: "Password" },
];

/** The fields that must never be kept between visits. */
export const withoutSecrets = <F extends ConnectionForm>(f: F): F => ({ ...f, password: "", sshSecret: "" });

export const pgVersions = ["18", "17", "16", "15", "14", "13", "12"];

export const sources: { value: Source; label: string }[] = [
  { value: "server", label: "Server" },
  { value: "container", label: "Docker container" },
];

export const environments: { value: Environment; label: string; color: string }[] = [
  { value: "production", label: "Production", color: "#ff6b6b" },
  { value: "staging", label: "Staging", color: "#f5c451" },
  { value: "development", label: "Dev", color: "#3b8cff" },
  { value: "local", label: "Local", color: "#6f7a8d" },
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
    if (f.sshAuth === "password" && !f.sshSecret) e.sshSecret = "Required";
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
      ? {
          host: f.sshHost.trim(),
          user: opt(f.sshUser),
          port: +f.sshPort,
          auth: f.sshAuth,
          key: f.sshAuth === "key" ? opt(f.sshKey) : undefined,
          secret: f.sshSecret || undefined,
        }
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
