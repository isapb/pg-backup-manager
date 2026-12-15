import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { createPortal } from "react-dom";

import { ConnectionFields } from "../components/ConnectionFields";
import { ConnectionPicker } from "../components/ConnectionPicker";
import { ViewHeader } from "../components/ViewHeader";
import { FieldGroup, Segmented, TextField } from "../components/form/controls";
import type { DumpEntry, Phase } from "../lib/api";
import { environments } from "../lib/connection";
import { getConnection } from "../lib/connections";
import { startStep } from "../lib/connectionStart";
import { formatBytes, formatDuration } from "../lib/format";
import { useLayout } from "../lib/layout";
import { baseName, kindLabel } from "../lib/restoreForm";
import { type RestoreState, useRestore } from "../lib/useRestore";
import { RestoreSteps } from "./RestoreSteps";
import styles from "./Restore.module.css";

export const RESTORE_TITLE = "Restore a backup";
export const RESTORE_SUBTITLE = "Choose a backup file, a target, and how to apply it.";

const phaseLabel: Record<Phase, string> = {
  pullingImage: "Pulling client image",
  openingTunnel: "Opening SSH tunnel",
  connecting: "Connecting",
  preparing: "Creating database",
  dumping: "Dumping",
  restoring: "Restoring",
};

/** One page state, two layouts: switching keeps what was typed. */
export function Restore() {
  const layout = useLayout();
  const r = useRestore();
  const [params, setParams] = useSearchParams();
  const [jump, setJump] = useState<{ step: number } | null>(null);

  // /restore?connection=<id> (Connections page) and /restore?file=<path> (Backups list).
  const fromConnection = params.get("connection");
  const fromFile = params.get("file");
  useEffect(() => {
    if (!fromConnection && !fromFile) return;
    setParams({}, { replace: true });
    if (r.running) return;
    if (fromFile) void r.pickFile(fromFile);
    if (fromConnection) {
      void getConnection(fromConnection).then((c) => {
        if (!c) return;
        r.applyConnection(c);
        setJump({ step: startStep(c) });
      });
    }
  }, [fromConnection, fromFile]);

  return (
    <>
      {layout === "steps" ? <RestoreSteps r={r} jump={jump} /> : <RestoreSingle r={r} />}
      {r.confirming && (
        <ConfirmProduction dbName={r.form.dbName.trim()} into={r.into} onCancel={r.cancelConfirm} onConfirm={() => void r.start()} />
      )}
    </>
  );
}

/** Three columns and the progress ring, as in the design's Restore artboard. */
function RestoreSingle({ r }: { r: RestoreState }) {
  const { form, running } = r;
  return (
    <div className={styles.card}>
      <ViewHeader crumb="Backups / restore" title={RESTORE_TITLE} subtitle={RESTORE_SUBTITLE} />
      <RestoreConnectionPicker r={r} />

      <div className={styles.columns}>
        <fieldset className={styles.section} disabled={running} aria-labelledby="file-h">
          <span id="file-h" className="lbl">1 · Backup file</span>
          <DumpPicker r={r} />
        </fieldset>

        <fieldset className={styles.section} disabled={running} aria-labelledby="target-h">
          <span id="target-h" className="lbl">2 · Target</span>
          <EnvironmentPicker r={r} />
          <ConnectionFields form={form} patch={r.patch} errorFor={r.errorFor} touch={r.touch} showDbName={false} image={r.image} />
          <TargetDatabase r={r} />
          <span className={`lbl ${styles.spaced}`}>3 · Options</span>
          <RestoreOptionFields r={r} />
        </fieldset>

        <RestorePanel r={r} label="4 · Restore" />
      </div>

      <RestoreOutcome r={r} />
    </div>
  );
}

// ------------------------------------------------------------------ shared pieces

/** Fill the target from a saved connection, or type it in. */
export function RestoreConnectionPicker({ r }: { r: RestoreState }) {
  return <ConnectionPicker value={r.form.connectionId} onPick={r.applyConnection} onClear={r.forgetConnection} />;
}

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

export const describeEntry = (d: DumpEntry) =>
  [formatWhen(d.modified), kindLabel[d.kind] + (d.gzipped ? " (gzip)" : ""), formatBytes(d.bytes)].filter(Boolean).join(" · ");

/** Folder, filter and the list of backups to choose from. */
export function DumpPicker({ r, tall = false }: { r: RestoreState; tall?: boolean }) {
  const { form, listing, all, visible, filter } = r;
  const error = r.errorFor("file");
  return (
    <>
      <div className={styles.dirRow}>
        <TextField
          label="Folder with backups"
          value={form.dumpsDir}
          onChange={(e) => r.patch({ dumpsDir: e.target.value })}
          onBlur={r.rememberDir}
        />
        <button type="button" className="btn" onClick={r.browseFolder} aria-label="Choose folder" title="Choose folder">
          <FolderIcon />
        </button>
        <button type="button" className="btn" onClick={() => r.refresh(form.dumpsDir)} aria-label="Refresh list" title="Refresh list">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
          </svg>
        </button>
      </div>
      {all.length > 5 && (
        <TextField label={`Filter ${all.length} backups`} placeholder="part of the name…" value={filter} onChange={(e) => r.setFilter(e.target.value)} />
      )}

      <div
        className={`${styles.files} ${tall ? styles.tall : ""}`}
        role="radiogroup"
        aria-label="Backup file"
        aria-invalid={error ? true : undefined}
      >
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
            onClick={() => r.choose(d)}
            title={d.path}
          >
            <span className={styles.fileText}>
              <span className={`mono ${styles.fileName}`}>{baseName(d.path)}</span>
              <span className={styles.fileMeta}>{describeEntry(d)}</span>
            </span>
            <span className={styles.radio} aria-hidden="true" />
          </button>
        ))}
      </div>
      {error && <span className={styles.fieldError}>{error}</span>}
      <button type="button" className="btn" onClick={r.browseFile}>
        <FolderIcon />
        Browse file…
      </button>
    </>
  );
}

/** Short labels: the target column is narrow. */
const envOptions = environments.map((e) => ({ value: e.value, label: e.value === "production" ? "prod" : e.value === "development" ? "dev" : e.value }));

export function EnvironmentPicker({ r }: { r: RestoreState }) {
  return (
    <FieldGroup label="Environment">
      <Segmented label="Target environment" options={envOptions} value={r.form.environment} onChange={(v) => r.patch({ environment: v })} />
    </FieldGroup>
  );
}

/** The database to restore into, with the production warning. */
export function TargetDatabase({ r }: { r: RestoreState }) {
  return (
    <>
      <div className={styles.targetDb}>
        <span className={styles.swatch} style={{ background: r.env.color }} aria-hidden="true" />
        <TextField
          label="Target database"
          value={r.form.dbName}
          onChange={(e) => r.patch({ dbName: e.target.value })}
          onBlur={() => r.touch("dbName")}
          error={r.errorFor("dbName")}
        />
      </div>
      {r.isProd && (
        <div className={styles.prodWarning} role="note">
          <WarnIcon />
          This is a production target. You'll be asked to type the database name before it runs.
        </div>
      )}
    </>
  );
}

export function RestoreOptionFields({ r }: { r: RestoreState }) {
  const { form, rules, jobs, chosen, kind, patch } = r;
  return (
    <>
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
      {chosen && !rules.jobs && <span className="comment">// a {kindLabel[chosen.kind]} backup is restored with one job</span>}
      {rules.jobs && form.singleTransaction && (
        <span className="comment">// a single transaction runs on one connection, so it uses one job</span>
      )}
      {kind === "plain" && <span className="comment">// plain SQL is replayed with psql and stops at the first error</span>}
    </>
  );
}

/** The progress ring, what goes where, Test and Start. */
export function RestorePanel({
  r,
  label,
  startLabel = "Start restore",
}: {
  r: RestoreState;
  label: string;
  /** The Review step says when the image is pulled first. */
  startLabel?: string;
}) {
  const { job, running, chosen } = r;
  const C = 2 * Math.PI * 88;
  const done = job?.status === "finished";
  const pct = done ? 100 : job?.total ? Math.min(99, Math.floor((job.bytes / job.total) * 100)) : 0;
  const indeterminate = running && !job?.total;
  const ringLabel = (() => {
    if (!job) return r.isValid ? "Ready" : "Not ready";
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

  return (
    <section className={styles.runPanel} aria-label="Restore">
      <span className={`lbl ${styles.runLabel}`}>{label}</span>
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
        <div><dt>Into</dt><dd className="mono">{r.into}</dd></div>
        <div><dt>Jobs</dt><dd className="mono">{r.jobs}</dd></div>
        {job && job.status !== "running" && <div><dt>Took</dt><dd className="mono">{formatDuration(elapsed)}</dd></div>}
      </dl>

      {done && job?.result && (
        <span className={styles.ok}>Restored into {job.result.dbName} · PostgreSQL {job.result.serverVersion}</span>
      )}
      {job?.status === "cancelled" && (
        <span className={styles.note}>
          {r.form.singleTransaction ? "Nothing was applied: the transaction was rolled back." : "The database may be partly restored."}
        </span>
      )}

      <div className={styles.testLine}>
        <span className={`${styles.status} ${styles[r.status.tone]}`}>
          <span className={styles.dot} />
          {r.status.text}
        </span>
        <button type="button" className="btn" onClick={r.runTest} disabled={running || r.test.status === "testing"}>
          Test
        </button>
      </div>

      {running ? (
        <button type="button" className={`btn ${styles.cta}`} onClick={r.cancel} disabled={job?.id == null}>
          Cancel restore
        </button>
      ) : (
        <button type="button" className={`btn primary ${styles.cta}`} onClick={r.requestStart}>
          {done ? "Restore again" : startLabel}
        </button>
      )}
    </section>
  );
}

/** Test errors, a failed restore, and warnings, under the columns. */
export function RestoreOutcome({ r }: { r: RestoreState }) {
  const { job } = r;
  const elapsed = job ? ((job.endedAt ?? Date.now()) - job.startedAt) / 1000 : 0;
  const warnings = job?.logs.filter((l) => l.level === "warn") ?? [];
  return (
    <>
      {r.test.status === "failed" && <pre className={`mono ${styles.errorBox}`}>{r.test.error}</pre>}
      {job?.status === "failed" && (
        <div className={styles.failure}>
          <strong>Restore failed after {formatDuration(elapsed)}</strong>
          <pre className={`mono ${styles.errorBox}`}>{job.error}</pre>
          <button type="button" className="btn" onClick={r.dismiss}>Dismiss</button>
        </div>
      )}
      {warnings.length > 0 && (
        <ul className={styles.warnings}>
          {warnings.map((w, i) => <li key={i}>{w.message}</li>)}
        </ul>
      )}
    </>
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

export const WarnIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{ flex: "none" }}>
    <path d="M12 9v4m0 4h.01M10.3 3.9L2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
  </svg>
);
