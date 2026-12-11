import { useEffect, useMemo, useState } from "react";
import { homeDir, join } from "@tauri-apps/api/path";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import { JobPanel } from "../components/JobPanel";
import { ConnectionFields } from "../components/ConnectionFields";
import { ColorTags, PathField, Segmented, TextField } from "../components/form/controls";
import { type BackupResult, type TestResult, startBackup, testConnection } from "../lib/api";
import {
  type BackupForm,
  type Environment,
  defaultBackupForm,
  formats,
  previewFileName,
  scopes,
  toBackupOptions,
  toCliCommand,
  toTarget,
  validate,
} from "../lib/backupForm";
import { formatBytes, formatDuration } from "../lib/format";
import { createJobStore, useJob } from "../lib/jobStore";
import styles from "./NewBackup.module.css";

const COMING_LATER = "Not available yet";

/** The backup job lives outside the page, so it survives navigating away. */
const backupJob = createJobStore<BackupResult>();
/** Keep what was typed (minus the password) when coming back to the page. */
let savedForm: BackupForm | null = null;

type TestState =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; result: TestResult }
  | { status: "failed"; error: string };

export function NewBackup() {
  const [form, setForm] = useState<BackupForm>(() => savedForm ?? defaultBackupForm());
  const [touched, setTouched] = useState<Set<keyof BackupForm>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [test, setTest] = useState<TestState>({ status: "idle" });
  const job = useJob(backupJob);
  const running = job?.status === "running";

  useEffect(() => {
    savedForm = { ...form, password: "" };
  }, [form]);

  // Default destination: ~/Backups
  useEffect(() => {
    if (form.outDir) return;
    homeDir()
      .then((h) => join(h, "Backups"))
      .then((dir) => setForm((f) => (f.outDir ? f : { ...f, outDir: dir })))
      .catch(() => {});
  }, [form.outDir]);

  const set = <K extends keyof BackupForm>(key: K, value: BackupForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setTest({ status: "idle" });
  };
  const patch = (p: Partial<BackupForm>) => {
    setForm((f) => ({ ...f, ...p }));
    setTest({ status: "idle" });
  };

  const errors = useMemo(() => validate(form), [form]);
  const errorFor = (k: keyof BackupForm) => (attempted || touched.has(k) ? errors[k] : undefined);
  const touch = (k: keyof BackupForm) => () => setTouched((t) => new Set(t).add(k));

  const isValid = Object.keys(errors).length === 0;
  const formatHint = formats.find((f) => f.value === form.format)!.hint;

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
    await backupJob.start((onEvent) => startBackup(options, form.password, onEvent));
  }

  const status = (() => {
    if (attempted && !isValid) return { tone: "bad", text: "Fill in the highlighted fields" };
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
        return { tone: "muted", text: "Not tested yet" };
    }
  })();

  return (
    <form
      className={`glass ${styles.card}`}
      onSubmit={(e) => {
        e.preventDefault();
        void runBackup();
      }}
      noValidate
    >
      <div className={styles.head}>
        <h1>New backup</h1>
        <span className="muted">Pick a source, choose how to dump it, and where it goes.</span>
      </div>

      <fieldset className={styles.columns} disabled={running}>
        {/* ---------------- 1 · Source connection ---------------- */}
        <section className={styles.section} aria-labelledby="src-h">
          <span id="src-h" className="lbl">1 · Source connection</span>
          <TextField label="Connection name" value={form.name} onChange={(e) => set("name", e.target.value)} />
          <div className={styles.tagRow}>
            <ColorTags value={form.color} onChange={(i) => set("color", i)} />
            <select
              className="f"
              aria-label="Environment"
              value={form.environment}
              onChange={(e) => set("environment", e.target.value as Environment)}
            >
              <option value="production">PRODUCTION</option>
              <option value="staging">STAGING</option>
              <option value="development">DEVELOPMENT</option>
              <option value="local">LOCAL</option>
            </select>
          </div>
          <ConnectionFields form={form} patch={patch} errorFor={errorFor} touch={(k) => touch(k)()} />
        </section>

        <div className={styles.divider} aria-hidden="true" />

        {/* ---------------- 2 · Backup options ---------------- */}
        <section className={styles.section} aria-labelledby="opt-h">
          <span id="opt-h" className="lbl">2 · Backup options</span>
          <Segmented label="Dump format" options={formats} value={form.format} onChange={(v) => set("format", v)} />
          <span className={styles.note}>{formatHint}</span>
          <Segmented label="What to dump" options={scopes} value={form.scope} onChange={(v) => set("scope", v)} loose />

          {(form.format === "c" || form.format === "d") && (
            <div className={styles.panel}>
              <label className={styles.sliderHead} htmlFor="compression">
                <span>Compression</span>
                <span className="mono">level {form.compression}</span>
              </label>
              <input
                id="compression"
                type="range"
                min={0}
                max={9}
                value={form.compression}
                onChange={(e) => set("compression", +e.target.value)}
                className={styles.slider}
              />
              <div className={styles.sliderEnds}>
                <span>Faster</span>
                <span>Smaller</span>
              </div>
            </div>
          )}
          {form.format === "d" && (
            <div className={styles.jobs}>
              <span>Parallel jobs</span>
              <div className={styles.stepper}>
                <button type="button" className="btn" aria-label="Fewer jobs" onClick={() => set("jobs", Math.max(1, form.jobs - 1))}>−</button>
                <span className="mono" aria-live="polite">{form.jobs}</span>
                <button type="button" className="btn" aria-label="More jobs" onClick={() => set("jobs", Math.min(16, form.jobs + 1))}>+</button>
              </div>
            </div>
          )}

          <div className={styles.checks}>
            <label className="check">
              <input type="checkbox" checked={form.ownershipAndGrants} onChange={(e) => set("ownershipAndGrants", e.target.checked)} />
              Include ownership &amp; grants
            </label>
            <label className="check">
              <input type="checkbox" checked={form.excludeLargeObjects} onChange={(e) => set("excludeLargeObjects", e.target.checked)} />
              Exclude large objects
            </label>
            {form.format === "p" && (
              <label className="check">
                <input type="checkbox" checked={form.gzip} onChange={(e) => set("gzip", e.target.checked)} />
                Gzip the .sql file
              </label>
            )}
            <label className="check" title={COMING_LATER}>
              <input type="checkbox" disabled />
              Verify after backup
            </label>
            <label className="check" title={COMING_LATER}>
              <input type="checkbox" disabled />
              Encrypt (AES-256)
            </label>
          </div>

          <span className={`lbl ${styles.spaced}`}>3 · Destination</span>
          <div className={styles.destRow}>
            <select className="f" aria-label="Destination type" defaultValue="local">
              <option value="local">Local folder</option>
              <option value="s3" disabled>S3 (coming later)</option>
            </select>
            <PathField label="Destination folder" directory value={form.outDir} onChange={(v) => set("outDir", v)} error={errorFor("outDir")} />
          </div>
          <div className={`f mono ${styles.fileName}`} aria-label="File name">{previewFileName(form)}</div>
        </section>
      </fieldset>

      {test.status === "failed" && <pre className={`mono ${styles.testError}`}>{test.error}</pre>}

      {job && (
        <JobPanel
          job={job}
          verb="written"
          onCancel={() => void backupJob.cancel()}
          onDismiss={backupJob.clear}
          success={(r) => (
            <div className={styles.success}>
              <strong>Backup saved · {formatBytes(r.bytes)} in {formatDuration(r.seconds)}</strong>
              <span className="mono">{r.path}</span>
              <span className="muted">PostgreSQL {r.serverVersion} · {r.route}</span>
              <div>
                <button type="button" className="btn" onClick={() => void revealItemInDir(r.path)}>Show in folder</button>
              </div>
            </div>
          )}
        />
      )}

      {/* ---------------- footer ---------------- */}
      <div className={styles.footer}>
        <button type="button" className="btn" disabled title={COMING_LATER}>Save preset</button>
        <button type="button" className="btn" onClick={runTest} disabled={running || test.status === "testing"}>
          {test.status === "testing" ? "Testing…" : "Test"}
        </button>
        <span className={`${styles.status} ${styles[status.tone]}`}>
          <span className={styles.dot} />
          {status.text}
        </span>
        <div className={styles.grow} />
        <button type="submit" className="btn primary" disabled={running}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
          {running ? "Backing up…" : "Run backup"}
        </button>
      </div>
      <details className={styles.cli}>
        <summary>Equivalent backup.ts command</summary>
        <pre className="mono">{toCliCommand(form)}</pre>
      </details>
    </form>
  );
}
