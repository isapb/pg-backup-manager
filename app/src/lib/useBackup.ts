// State of the New backup page, shared by its single-view and step layouts.
import { useEffect, useMemo, useState } from "react";
import { homeDir, join } from "@tauri-apps/api/path";

import { type BackupResult, type TestResult, startBackup, testConnection } from "./api";
import { type BackupForm, defaultBackupForm, toBackupOptions, toTarget, validate } from "./backupForm";
import { withoutSecrets } from "./connection";
import { type SavedConnection, connectionFields, draftFromForm, recordRun, saveConnection } from "./connections";
import { formatBytes } from "./format";
import { createJobStore, useJob } from "./jobStore";
import { useImageStatus } from "./useImageStatus";

/** The backup job lives outside the page, so it survives navigating away. */
export const backupJob = createJobStore<BackupResult>();
/** Keep what was typed (minus passwords) when coming back to the page. */
let savedForm: BackupForm | null = null;

export type TestState =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; result: TestResult }
  | { status: "failed"; error: string };

export type Tone = "ok" | "bad" | "muted";

/** The one-line result of Test, for a status dot. */
export function testStatus(test: TestState, invalid: boolean, untested = "Not tested yet"): { tone: Tone; text: string } {
  if (invalid) return { tone: "bad", text: "Fill in the highlighted fields" };
  switch (test.status) {
    case "testing":
      return { tone: "muted", text: "Testing…" };
    case "ok": {
      const r = test.result;
      const size = r.dbSize != null ? ` · ${r.dbName} ${formatBytes(r.dbSize)}` : "";
      return { tone: "ok", text: `Connected · PostgreSQL ${r.serverVersion} · ${r.millis} ms${size}` };
    }
    case "failed":
      return { tone: "bad", text: "Connection failed" };
    default:
      return { tone: "muted", text: untested };
  }
}

export function useBackup() {
  const [form, setForm] = useState<BackupForm>(() => savedForm ?? defaultBackupForm());
  const [touched, setTouched] = useState<Set<keyof BackupForm>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [test, setTest] = useState<TestState>({ status: "idle" });
  const job = useJob(backupJob);
  const running = job?.status === "running";
  // Re-checked after each job: a run pulls the image if it was missing.
  const image = useImageStatus(form.pgVersion, job?.status);

  useEffect(() => {
    savedForm = withoutSecrets(form);
  }, [form]);

  // Default destination: ~/Backups
  useEffect(() => {
    if (form.outDir) return;
    homeDir()
      .then((h) => join(h, "Backups"))
      .then((dir) => setForm((f) => (f.outDir ? f : { ...f, outDir: dir })))
      .catch(() => {});
  }, [form.outDir]);

  const patch = (p: Partial<BackupForm>) => {
    setForm((f) => ({ ...f, ...p }));
    setTest({ status: "idle" });
  };

  const errors = useMemo(() => validate(form), [form]);
  const errorFor = (k: keyof BackupForm) => (attempted || touched.has(k) ? errors[k] : undefined);
  const touch = (...keys: (keyof BackupForm)[]) =>
    setTouched((t) => {
      const next = new Set(t);
      keys.forEach((k) => next.add(k));
      return next;
    });
  const isValid = Object.keys(errors).length === 0;

  async function runTest() {
    setAttempted(true);
    if (!isValid) return;
    setTest({ status: "testing" });
    try {
      setTest({ status: "ok", result: await testConnection(toTarget(form), form.password) });
    } catch (e) {
      setTest({ status: "failed", error: String(e) });
    }
  }

  async function runBackup() {
    setAttempted(true);
    if (!isValid || running) return;
    const options = toBackupOptions(form);
    const id = form.connectionId;
    await backupJob.start((onEvent) =>
      startBackup(options, form.password, (e) => {
        onEvent(e);
        if (e.kind === "finished") void recordRun(id, "lastBackup", { at: Date.now(), ok: true, file: e.result.path });
        if (e.kind === "failed") void recordRun(id, "lastBackup", { at: Date.now(), ok: false });
      }),
    );
  }

  /** Fill the form from a saved connection (its name, tag and server). */
  function applyConnection(c: SavedConnection) {
    setForm((f) => ({ ...f, ...connectionFields(c), name: c.name, color: c.color, environment: c.environment }));
    setTest({ status: "idle" });
    setTouched(new Set());
    setAttempted(false);
  }

  /** Detach the form from its saved connection (fields stay as they are). */
  const forgetConnection = () => setForm((f) => ({ ...f, connectionId: "" }));

  /** Save what was typed as a new connection (without passwords). */
  async function saveAsConnection() {
    const saved = await saveConnection(draftFromForm(form, { name: form.name.trim(), color: form.color, environment: form.environment }));
    setForm((f) => ({ ...f, connectionId: saved.id }));
    return saved;
  }

  return {
    form,
    patch,
    errors,
    errorFor,
    touch,
    attempted,
    isValid,
    image,
    test,
    status: testStatus(test, attempted && !isValid),
    runTest,
    job,
    running,
    runBackup,
    applyConnection,
    forgetConnection,
    saveAsConnection,
    cancel: () => void backupJob.cancel(),
    dismiss: backupJob.clear,
  };
}

export type BackupState = ReturnType<typeof useBackup>;
