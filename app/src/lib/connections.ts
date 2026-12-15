// Saved connections: kept by the Rust side in a JSON file in the app's config
// folder on this device (app/src-tauri/src/connections.rs).
//
// Passwords are saved only when the user opts in (`savePasswords`), and are
// not encrypted yet: the file is readable by this OS user only.
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

import { type ConnectionForm, type Environment, defaultConnection } from "./connection";

/** The connection fields of the forms, minus the per-form `connectionId`. */
type Fields = Omit<ConnectionForm, "connectionId">;

export type LastRun = { at: number; ok: boolean; file?: string };

export type SavedConnection = Fields & {
  id: string;
  name: string;
  /** Index into tagColors. */
  color: number;
  environment: Environment;
  /** Keep `password` and `sshSecret` in the file (unencrypted for now). */
  savePasswords: boolean;
  createdAt: number;
  updatedAt: number;
  lastBackup?: LastRun;
  lastRestore?: LastRun;
};

/** What the editor fills in; the store adds id and timestamps. */
export type ConnectionDraft = Omit<SavedConnection, "id" | "createdAt" | "updatedAt" | "lastBackup" | "lastRestore"> & {
  id?: string;
};

export const defaultDraft = (): ConnectionDraft => {
  const { connectionId: _, ...fields } = defaultConnection();
  return { ...fields, name: "", color: 1, environment: "development", savePasswords: false };
};

/** The connection fields of a saved connection (or draft), for a form. */
export function connectionFields(c: ConnectionDraft & { id?: string }): ConnectionForm {
  const base = defaultConnection();
  const pick = Object.fromEntries(Object.keys(base).map((k) => [k, (c as Record<string, unknown>)[k] ?? (base as Record<string, unknown>)[k]]));
  return {
    ...(pick as ConnectionForm),
    connectionId: c.id ?? "",
    password: c.savePasswords ? (c.password ?? "") : "",
    sshSecret: c.savePasswords ? (c.sshSecret ?? "") : "",
  };
}

/** A draft from what was typed in a backup / restore form. */
export function draftFromForm(f: ConnectionForm, meta: { name: string; color: number; environment: Environment }): ConnectionDraft {
  const { connectionId: _, ...fields } = f;
  return { ...fields, ...meta, savePasswords: false, password: "", sshSecret: "" };
}

/** The draft as stored: secrets dropped unless the user asked to keep them. */
function forStorage(d: ConnectionDraft): ConnectionDraft {
  return d.savePasswords ? d : { ...d, password: "", sshSecret: "" };
}

// ------------------------------------------------------------------ store

type State = { status: "loading" } | { status: "ok"; list: SavedConnection[] } | { status: "failed"; error: string };

let state: State = { status: "loading" };
let loaded = false;
const listeners = new Set<() => void>();
const emit = (s: State) => {
  state = s;
  listeners.forEach((fn) => fn());
};

export async function reloadConnections() {
  try {
    const list = await invoke<SavedConnection[]>("list_connections");
    emit({ status: "ok", list: [...list].sort((a, b) => a.name.localeCompare(b.name)) });
  } catch (e) {
    emit({ status: "failed", error: String(e) });
  }
}

export function useConnections(): State {
  if (!loaded) {
    loaded = true;
    void reloadConnections();
  }
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

export const connectionList = () => (state.status === "ok" ? state.list : []);

export async function getConnection(id: string): Promise<SavedConnection | undefined> {
  if (state.status !== "ok") await reloadConnections();
  return connectionList().find((c) => c.id === id);
}

export async function saveConnection(d: ConnectionDraft): Promise<SavedConnection> {
  const saved = await invoke<SavedConnection>("save_connection", { connection: forStorage(d) });
  await reloadConnections();
  return saved;
}

export async function deleteConnection(id: string) {
  await invoke<boolean>("delete_connection", { id });
  await reloadConnections();
}

/** Note the outcome of a backup / restore on its connection; never throws. */
export async function recordRun(id: string, kind: "lastBackup" | "lastRestore", run: LastRun) {
  if (!id) return;
  try {
    await invoke<boolean>("update_connection", { id, fields: { [kind]: run } });
    await reloadConnections();
  } catch {
    // Bookkeeping only.
  }
}

/** "2 h ago", "yesterday", "Dec 05". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 2 * 86400) return "yesterday";
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "2-digit" });
}
