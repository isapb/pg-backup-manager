import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { homeDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";

import { ConnectionFields } from "../components/ConnectionFields";
import { Segmented, TextField } from "../components/form/controls";
import {
  type DumpEntry,
  type Phase,
  type RestoreResult,
  type TestResult,
  describeDump,
  listDumps,
  startRestore,
  testConnection,
} from "../lib/api";
import { environments, originOf, toTarget } from "../lib/connection";
import { formatBytes, formatDuration } from "../lib/format";
import { createJobStore, useJob } from "../lib/jobStore";
import {
  type RestoreForm,
  baseName,
  defaultRestoreForm,
  effectiveJobs,
  guessDbName,
  kindLabel,
  optionRules,
  toCliCommand,
  toRestoreOptions,
  validate,
} from "../lib/restoreForm";
import styles from "./Restore.module.css";

/** The restore job lives outside the page, so it survives navigating away. */
const restoreJob = createJobStore<RestoreResult>();
/** Keep what was typed (minus the password) when coming back to the page. */
let savedForm: RestoreForm | null = null;
const DIR_KEY = "restore.dumpsDir";

const phaseLabel: Record<Phase, string> = {
  pullingImage: "Pulling client image",
  openingTunnel: "Opening SSH tunnel",
  connecting: "Connecting",
  preparing: "Creating database",
  dumping: "Dumping",
  restoring: "Restoring",
};

type Listing = { status: "loading" } | { status: "ok"; dumps: DumpEntry[] } | { status: "failed"; error: string };
type TestState =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; result: TestResult }
  | { status: "failed"; error: string };

function formatWhen(ms: number | null): string {
  if (ms == null) return "";
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const describe = (d: DumpEntry) =>
  [formatWhen(d.modified), kindLabel[d.kind] + (d.gzipped ? " (gzip)" : ""), formatBytes(d.bytes)].filter(Boolean).join(" · ");

export function Restore() {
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

  useEffect(() => {
    savedForm = { ...form, password: "" };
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
  const rules = optionRules(kind);
  const jobs = effectiveJobs(form, kind);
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

  const errors = useMemo(() => validate(form), [form]);
  const errorFor = (k: keyof RestoreForm) => (attempted || touched.has(k) ? errors[k] : undefined);
  const touch = (k: keyof RestoreForm) => setTouched((t) => new Set(t).add(k));
  const isValid = Object.keys(errors).length === 0;
  const isProd = form.environment === "production";
  const env = environments.find((e) => e.value === form.environment)!;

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
    await restoreJob.start((onEvent) => startRestore(options, form.password, onEvent));
  }

  // ---------------------------------------------------------------- progress ring
  const C = 2 * Math.PI * 88;
  const done = job?.status === "finished";
  const pct = done ? 100 : job?.total ? Math.min(99, Math.floor((job.bytes / job.total) * 100)) : 0;
  const indeterminate = running && !job?.total;
  const ringLabel = (() => {
    if (!job) return isValid ? "Ready" : "Not ready";
    switch (job.status) {
      case "running":
        return job.phase ? phaseLabel[job.phase] : "Starting";
      case "finished":
        return "Restore complete";
      case "failed":
        return "Failed";
      case "cancelled":
        return "Cancelled";
    }
  })();
  const elapsed = job ? ((job.endedAt ?? Date.now()) - job.startedAt) / 1000 : 0;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const testText = (() => {
    switch (test.status) {
      case "testing":
        return { tone: "muted", text: "Testing…" };
      case "ok": {
        const r = test.result;
        return { tone: "ok", text: `Connected · PostgreSQL ${r.serverVersion} · ${r.millis} ms` };
      }
      case "failed":
        return { tone: "bad", text: "Connection failed" };
      default:
        return attempted && !isValid
          ? { tone: "bad", text: "Fill in the highlighted fields" }
          : { tone: "muted", text: "Target not tested" };
    }
  })();

  const into = `${originOf(form) || "?"} / ${form.dbName.trim() || "?"}`;

  return (
    <div className={`glass ${styles.card}`}>
      <div className={styles.head}>
        <h1>Restore a backup</h1>
        <span className="muted">Choose a backup file, a target, and how to apply it.</span>
      </div>

      <div className={styles.columns}>
        {/* ---------------- 1 · Backup file ---------------- */}
        <fieldset className={styles.section} disabled={running} aria-labelledby="file-h">
          <span id="file-h" className="lbl">1 · Backup file</span>
          <div className={styles.dirRow}>
            <TextField
              label="Folder with backups"
              mono
              value={form.dumpsDir}
              onChange={(e) => patch({ dumpsDir: e.target.value })}
              onBlur={() => form.dumpsDir.trim() && localStorage.setItem(DIR_KEY, form.dumpsDir.trim())}
            />
            <button type="button" className="btn" onClick={browseFolder} aria-label="Choose folder" title="Choose folder">
              <FolderIcon />
            </button>
            <button type="button" className="btn" onClick={() => refresh(form.dumpsDir)} aria-label="Refresh list" title="Refresh list">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
              </svg>
            </button>
          </div>
          {all.length > 5 && (
            <TextField label={`Filter ${all.length} backups`} value={filter} onChange={(e) => setFilter(e.target.value)} />
          )}

          <div className={styles.files} role="radiogroup" aria-label="Backup file" aria-invalid={errorFor("file") ? true : undefined}>
            {listing.status === "loading" && <span className={styles.empty}>Looking for backups…</span>}
            {listing.status === "failed" && <span className={`${styles.empty} ${styles.bad}`}>{listing.error}</span>}
            {listing.status === "ok" && all.length === 0 && (
              <span className={styles.empty}>No backups in this folder. Pick another folder or browse to a file.</span>
            )}
            {listing.status === "ok" && all.length > 0 && visible.length === 0 && (
              <span className={styles.empty}>No backup matches “{filter}”.</span>
            )}
            {visible.map((d) => (
              <button
                key={d.path}
                type="button"
                role="radio"
                aria-checked={d.path === form.file}
                className={styles.file}
                onClick={() => choose(d)}
                title={d.path}
              >
                <span className={styles.fileText}>
                  <span className={`mono ${styles.fileName}`}>{baseName(d.path)}</span>
                  <span className={styles.fileMeta}>{describe(d)}</span>
                </span>
                <span className={styles.radio} aria-hidden="true" />
              </button>
            ))}
          </div>
          {errorFor("file") && <span className={styles.fieldError}>{errorFor("file")}</span>}
          <button type="button" className="btn" onClick={browseFile}>
            <FolderIcon />
            Browse file…
          </button>
        </fieldset>

        {/* ---------------- 2 · Target · 3 · Options ---------------- */}
        <fieldset className={styles.section} disabled={running} aria-labelledby="target-h">
          <span id="target-h" className="lbl">2 · Target</span>
          <Segmented
            label="Target environment"
            options={environments}
            value={form.environment}
            onChange={(v) => patch({ environment: v })}
          />
          <ConnectionFields form={form} patch={patch} errorFor={errorFor} touch={touch} showDbName={false} />
          <div className={styles.targetDb}>
            <span className={styles.swatch} style={{ background: env.color }} aria-hidden="true" />
            <TextField
              label="Target database"
              mono
              value={form.dbName}
              onChange={(e) => patch({ dbName: e.target.value })}
              onBlur={() => touch("dbName")}
              error={errorFor("dbName")}
            />
          </div>
          {isProd && (
            <div className={styles.prodWarning} role="note">
              <WarnIcon />
              This is a production target. You'll be asked to type the database name before it runs.
            </div>
          )}

          <span className={`lbl ${styles.spaced}`}>3 · Options</span>
          <div className={styles.checks}>
            <label className="check" title={rules.clean ? undefined : "Plain SQL runs through psql, which has no --clean"}>
              <input type="checkbox" checked={rules.clean && form.clean} disabled={!rules.clean} onChange={(e) => patch({ clean: e.target.checked })} />
              Drop existing objects first (--clean)
            </label>
            <label className="check">
              <input type="checkbox" checked={form.createDb} onChange={(e) => patch({ createDb: e.target.checked })} />
              Create database if missing
            </label>
            <label className="check">
              <input type="checkbox" checked={form.singleTransaction} onChange={(e) => patch({ singleTransaction: e.target.checked })} />
              Single transaction (all or nothing)
            </label>
            <label className="check" title={rules.noOwner ? undefined : "Only archive formats can skip ownership"}>
              <input type="checkbox" checked={rules.noOwner && form.noOwner} disabled={!rules.noOwner} onChange={(e) => patch({ noOwner: e.target.checked })} />
              Skip ownership (--no-owner)
            </label>
          </div>
          <div className={styles.jobs}>
            <span>Parallel jobs</span>
            <div className={styles.stepper}>
              <button type="button" className="btn" aria-label="Fewer jobs" disabled={jobs !== form.jobs || form.jobs <= 1} onClick={() => patch({ jobs: form.jobs - 1 })}>−</button>
              <span className="mono" aria-live="polite">{jobs}</span>
              <button type="button" className="btn" aria-label="More jobs" disabled={jobs !== form.jobs || form.jobs >= 16} onClick={() => patch({ jobs: form.jobs + 1 })}>+</button>
            </div>
          </div>
          {chosen && !rules.jobs && <span className={styles.note}>A {kindLabel[chosen.kind]} backup is restored with one job.</span>}
          {rules.jobs && form.singleTransaction && (
            <span className={styles.note}>A single transaction runs on one connection, so it uses one job.</span>
          )}
          {kind === "plain" && (
            <span className={styles.note}>Plain SQL is replayed with psql and stops at the first error.</span>
          )}
        </fieldset>

        {/* ---------------- 4 · Restore ---------------- */}
        <section className={styles.runPanel} aria-labelledby="run-h">
          <span id="run-h" className={`lbl ${styles.runLabel}`}>4 · Restore</span>
          <div className={`${styles.ring} ${job ? styles[job.status] : ""}`}>
            <svg width="220" height="220" viewBox="0 0 220 220" aria-hidden="true">
              <circle cx="110" cy="110" r="88" className={styles.track} />
              <circle
                cx="110"
                cy="110"
                r="88"
                className={`${styles.arc} ${indeterminate ? styles.spin : ""}`}
                strokeDasharray={C}
                strokeDashoffset={indeterminate ? C * 0.75 : C - (C * pct) / 100}
              />
            </svg>
            <div
              className={styles.ringInner}
              role="progressbar"
              aria-label="Restore progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={indeterminate ? undefined : pct}
              aria-valuetext={ringLabel}
            >
              <span className={`mono ${styles.pct}`}>{indeterminate ? formatDuration(elapsed) : `${pct}%`}</span>
              <span className={styles.phase}>{ringLabel}</span>
            </div>
          </div>
          {running && <span className={`mono ${styles.item}`}>{job?.item ?? job?.logs.at(-1)?.message ?? ""}</span>}

          <dl className={styles.summary}>
            <div><dt>From</dt><dd className="mono">{chosen ? baseName(chosen.path) : "—"}</dd></div>
            <div><dt>Into</dt><dd className="mono">{into}</dd></div>
            <div><dt>Jobs</dt><dd className="mono">{jobs}</dd></div>
            {job && job.status !== "running" && <div><dt>Took</dt><dd className="mono">{formatDuration(elapsed)}</dd></div>}
          </dl>

          {done && job?.result && (
            <span className={styles.ok}>
              Restored into {job.result.dbName} · PostgreSQL {job.result.serverVersion}
            </span>
          )}
          {job?.status === "cancelled" && (
            <span className={styles.note}>
              {form.singleTransaction ? "Nothing was applied: the transaction was rolled back." : "The database may be partly restored."}
            </span>
          )}

          <div className={styles.testLine}>
            <span className={`${styles.status} ${styles[testText.tone]}`}>
              <span className={styles.dot} />
              {testText.text}
            </span>
            <button type="button" className="btn" onClick={runTest} disabled={running || test.status === "testing"}>
              Test
            </button>
          </div>

          {running ? (
            <button type="button" className={`btn ${styles.cta}`} onClick={() => void restoreJob.cancel()} disabled={job?.id == null}>
              Cancel restore
            </button>
          ) : (
            <button type="button" className={`btn primary ${styles.cta}`} onClick={requestStart}>
              {done ? "Restore again" : "Start restore"}
            </button>
          )}
        </section>
      </div>

      {test.status === "failed" && <pre className={`mono ${styles.errorBox}`}>{test.error}</pre>}
      {job?.status === "failed" && (
        <div className={styles.failure}>
          <strong>Restore failed after {formatDuration(elapsed)}</strong>
          <pre className={`mono ${styles.errorBox}`}>{job.error}</pre>
          <button type="button" className="btn" onClick={restoreJob.clear}>Dismiss</button>
        </div>
      )}
      {job && job.logs.some((l) => l.level === "warn") && (
        <ul className={styles.warnings}>
          {job.logs.filter((l) => l.level === "warn").map((w, i) => <li key={i}>{w.message}</li>)}
        </ul>
      )}

      <details className={styles.cli}>
        <summary>Equivalent restore.ts command</summary>
        <pre className="mono">{toCliCommand(form, kind)}</pre>
      </details>

      {confirming && (
        <ConfirmProduction
          dbName={form.dbName.trim()}
          into={into}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void start()}
        />
      )}
    </div>
  );
}

/** Production restores need the database name typed out, as restore.ts asks. */
function ConfirmProduction({
  dbName,
  into,
  onCancel,
  onConfirm,
}: {
  dbName: string;
  into: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState("");
  const matches = typed === dbName;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  // Portalled: the glass card's backdrop-filter would otherwise contain this fixed overlay.
  return createPortal(
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form
        className={`glass ${styles.dialog}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-h"
        aria-describedby="confirm-d"
        onSubmit={(e) => {
          e.preventDefault();
          if (matches) onConfirm();
        }}
      >
        <h2 id="confirm-h"><WarnIcon /> Restore into production?</h2>
        <p id="confirm-d">
          This writes into <span className="mono">{into}</span> and can overwrite its data. Type{" "}
          <strong className="mono">{dbName}</strong> to continue.
        </p>
        <TextField label="Database name" mono autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
        <div className={styles.dialogActions}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className={`btn ${styles.danger}`} disabled={!matches}>Restore into production</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

const FolderIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

const WarnIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{ flex: "none" }}>
    <path d="M12 9v4m0 4h.01M10.3 3.9L2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
  </svg>
);
