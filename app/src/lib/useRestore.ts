// State of the Restore page, shared by its single-view and step layouts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { homeDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";

import { type DumpEntry, type RestoreResult, describeDump, listDumps, startRestore, testConnection } from "./api";
import { environments, originOf, toTarget, withoutSecrets } from "./connection";
import { type SavedConnection, connectionFields, recordRun } from "./connections";
import { createJobStore, useJob } from "./jobStore";
import {
  type RestoreForm,
  baseName,
  defaultRestoreForm,
  effectiveJobs,
  guessDbName,
  optionRules,
  toRestoreOptions,
  validate,
} from "./restoreForm";
import { type TestState, testStatus } from "./useBackup";
import { useImageStatus } from "./useImageStatus";

/** The restore job lives outside the page, so it survives navigating away. */
const restoreJob = createJobStore<RestoreResult>();
/** Keep what was typed (minus passwords) when coming back to the page. */
let savedForm: RestoreForm | null = null;
const DIR_KEY = "restore.dumpsDir";

export type Listing = { status: "loading" } | { status: "ok"; dumps: DumpEntry[] } | { status: "failed"; error: string };

export function useRestore() {
  const [form, setForm] = useState<RestoreForm>(() => savedForm ?? defaultRestoreForm());
  const [touched, setTouched] = useState<Set<keyof RestoreForm>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  /** A file picked with Browse… that is not in the listed folder. */
  const [extra, setExtra] = useState<DumpEntry | null>(null);
  const [filter, setFilter] = useState("");
  const [test, setTest] = useState<TestState>({ status: "idle" });
  const [confirming, setConfirming] = useState(false);
  const lastGuess = useRef("");
  const job = useJob(restoreJob);
  const running = job?.status === "running";
  // Re-checked after each job: a run pulls the image if it was missing.
  const image = useImageStatus(form.pgVersion, job?.status);

  useEffect(() => {
    savedForm = withoutSecrets(form);
  }, [form]);

  const patch = (p: Partial<RestoreForm>) => {
    setForm((f) => ({ ...f, ...p }));
    setTest({ status: "idle" });
  };

  // Default folder: the last one used, else ~/Backups (where New backup writes).
  useEffect(() => {
    if (form.dumpsDir) return;
    const saved = localStorage.getItem(DIR_KEY);
    if (saved) return patch({ dumpsDir: saved });
    homeDir()
      .then((h) => join(h, "Backups"))
      .then((dir) => setForm((f) => (f.dumpsDir ? f : { ...f, dumpsDir: dir })))
      .catch(() => setListing({ status: "ok", dumps: [] }));
  }, [form.dumpsDir]);

  const refresh = useCallback((dir: string) => {
    if (!dir.trim()) return;
    setListing({ status: "loading" });
    listDumps(dir)
      .then((dumps) => setListing({ status: "ok", dumps }))
      .catch((e) => setListing({ status: "failed", error: String(e) }));
  }, []);

  useEffect(() => {
    const t = setTimeout(() => refresh(form.dumpsDir), 250);
    return () => clearTimeout(t);
  }, [form.dumpsDir, refresh]);

  const dumps = listing.status === "ok" ? listing.dumps : [];
  const all = extra && !dumps.some((d) => d.path === extra.path) ? [extra, ...dumps] : dumps;
  const chosen = all.find((d) => d.path === form.file);
  const kind = chosen?.kind;
  const visible = filter.trim()
    ? all.filter((d) => baseName(d.path).toLowerCase().includes(filter.trim().toLowerCase()))
    : all;

  // A saved file that is no longer in the folder: look it up on its own.
  useEffect(() => {
    if (!form.file || chosen || listing.status === "loading") return;
    describeDump(form.file)
      .then((d) => setExtra({ ...d, modified: null }))
      .catch(() => patch({ file: "" }));
  }, [form.file, chosen, listing.status]);

  function choose(d: DumpEntry) {
    // Suggest the dump's own database name, unless one was typed.
    const guess = guessDbName(d.path);
    setForm((f) => {
      const keepName = f.dbName.trim() && f.dbName !== lastGuess.current;
      lastGuess.current = guess;
      return { ...f, file: d.path, dbName: keepName ? f.dbName : guess };
    });
  }

  async function browseFile() {
    const picked = await open({
      multiple: false,
      title: "Backup file",
      defaultPath: form.dumpsDir || undefined,
      filters: [
        { name: "PostgreSQL dumps", extensions: ["dump", "backup", "tar", "sql", "gz"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (typeof picked !== "string") return;
    try {
      const d = { ...(await describeDump(picked)), modified: null };
      setExtra(d);
      choose(d);
    } catch (e) {
      setListing({ status: "failed", error: String(e) });
    }
  }

  async function browseFolder() {
    const picked = await open({ directory: true, multiple: false, title: "Folder with backups", defaultPath: form.dumpsDir || undefined });
    if (typeof picked !== "string") return;
    localStorage.setItem(DIR_KEY, picked);
    patch({ dumpsDir: picked });
  }

  const rememberDir = () => form.dumpsDir.trim() && localStorage.setItem(DIR_KEY, form.dumpsDir.trim());

  const errors = useMemo(() => validate(form), [form]);
  const errorFor = (k: keyof RestoreForm) => (attempted || touched.has(k) ? errors[k] : undefined);
  const touch = (...keys: (keyof RestoreForm)[]) =>
    setTouched((t) => {
      const next = new Set(t);
      keys.forEach((k) => next.add(k));
      return next;
    });
  const isValid = Object.keys(errors).length === 0;
  const isProd = form.environment === "production";

  async function runTest() {
    setAttempted(true);
    if (!isValid) return;
    setTest({ status: "testing" });
    try {
      // A database that is about to be created does not exist yet: probe the server instead.
      const target = { ...toTarget(form), dbName: form.createDb ? "postgres" : form.dbName.trim() };
      setTest({ status: "ok", result: await testConnection(target, form.password) });
    } catch (e) {
      setTest({ status: "failed", error: String(e) });
    }
  }

  function requestStart() {
    setAttempted(true);
    if (!isValid || running) return;
    if (isProd) setConfirming(true);
    else void start();
  }

  async function start() {
    setConfirming(false);
    const options = toRestoreOptions(form, kind);
    const id = form.connectionId;
    const file = form.file;
    await restoreJob.start((onEvent) =>
      startRestore(options, form.password, (e) => {
        onEvent(e);
        if (e.kind === "finished" || e.kind === "failed")
          void recordRun(id, "lastRestore", { at: Date.now(), ok: e.kind === "finished", file });
      }),
    );
  }

  /** Fill the target from a saved connection; its database becomes the target database. */
  function applyConnection(c: SavedConnection) {
    const fields = connectionFields(c);
    lastGuess.current = "";
    setForm((f) => ({ ...f, ...fields, environment: c.environment, dbName: fields.dbName || f.dbName }));
    setTest({ status: "idle" });
    setTouched(new Set());
    setAttempted(false);
  }

  const forgetConnection = () => setForm((f) => ({ ...f, connectionId: "" }));

  /** Choose a dump by path (e.g. from the Backups list), listing its folder. */
  async function pickFile(path: string) {
    try {
      const d = { ...(await describeDump(path)), modified: null };
      const dir = path.replace(/[\\/][^\\/]+[\\/]?$/, "");
      if (dir && dir !== path) setForm((f) => ({ ...f, dumpsDir: dir }));
      setExtra(d);
      choose(d);
    } catch (e) {
      setListing({ status: "failed", error: String(e) });
    }
  }

  return {
    form,
    patch,
    errors,
    errorFor,
    touch,
    isValid,
    // backup files
    listing,
    all,
    visible,
    filter,
    setFilter,
    chosen,
    kind,
    choose,
    browseFile,
    browseFolder,
    refresh,
    rememberDir,
    // target and options
    isProd,
    env: environments.find((e) => e.value === form.environment)!,
    rules: optionRules(kind),
    jobs: effectiveJobs(form, kind),
    into: `${originOf(form) || "?"} / ${form.dbName.trim() || "?"}`,
    // test and run
    image,
    test,
    status: testStatus(test, attempted && !isValid, "Target not tested"),
    runTest,
    job,
    running,
    requestStart,
    confirming,
    cancelConfirm: () => setConfirming(false),
    start,
    applyConnection,
    forgetConnection,
    pickFile,
    cancel: () => void restoreJob.cancel(),
    dismiss: restoreJob.clear,
  };
}

export type RestoreState = ReturnType<typeof useRestore>;
