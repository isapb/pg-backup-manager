import { revealItemInDir } from "@tauri-apps/plugin-opener";

import { ConnectionFields } from "../components/ConnectionFields";
import { JobPanel } from "../components/JobPanel";
import { ViewHeader } from "../components/ViewHeader";
import { ColorTags, PathField, Segmented, TextField } from "../components/form/controls";
import { type Environment, extensionOf, formats, previewFileName, scopes } from "../lib/backupForm";
import { formatBytes, formatDuration } from "../lib/format";
import { useLayout } from "../lib/layout";
import { type BackupState, useBackup } from "../lib/useBackup";
import { BackupSteps } from "./BackupSteps";
import styles from "./NewBackup.module.css";

const COMING_LATER = "Not available yet";

export const BACKUP_TITLE = "New backup";
export const BACKUP_SUBTITLE = "Pick a source, choose how to dump it, and where it goes.";

/** One page state, two layouts: switching keeps what was typed. */
export function NewBackup() {
  const layout = useLayout();
  const b = useBackup();
  return layout === "steps" ? <BackupSteps b={b} /> : <BackupSingle b={b} />;
}

/** Everything on one card, as in the design's NewBackup artboard. */
function BackupSingle({ b }: { b: BackupState }) {
  const { form, running, status } = b;
  return (
    <form
      className={`glass ${styles.card}`}
      onSubmit={(e) => {
        e.preventDefault();
        void b.runBackup();
      }}
      noValidate
    >
      <ViewHeader title={BACKUP_TITLE} subtitle={BACKUP_SUBTITLE} />

      <fieldset className={styles.columns} disabled={running}>
        <section className={styles.section} aria-labelledby="src-h">
          <span id="src-h" className="lbl">1 · Source connection</span>
          <ConnectionMeta b={b} />
          <ConnectionFields form={form} patch={b.patch} errorFor={b.errorFor} touch={b.touch} image={b.image} />
        </section>

        <div className={styles.divider} aria-hidden="true" />

        <section className={styles.section} aria-labelledby="opt-h">
          <span id="opt-h" className="lbl">2 · Backup options</span>
          <DumpOptions b={b} />
          <span className={`lbl ${styles.spaced}`}>3 · Destination</span>
          <Destination b={b} />
        </section>
      </fieldset>

      <TestError b={b} />
      <BackupJob b={b} />

      <div className={styles.footer}>
        <button type="button" className="btn" disabled title={COMING_LATER}>Save preset</button>
        <button type="button" className="btn" onClick={b.runTest} disabled={running || b.test.status === "testing"}>
          {b.test.status === "testing" ? "Testing…" : "Test"}
        </button>
        <StatusDot status={status} />
        <div className={styles.grow} />
        <RunBackupButton running={running} />
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ shared pieces

/** Connection name, colour tag and environment (for presets, later). */
export function ConnectionMeta({ b }: { b: BackupState }) {
  const { form, patch } = b;
  return (
    <>
      <TextField label="Connection name" value={form.name} onChange={(e) => patch({ name: e.target.value })} />
      <div className={styles.tagRow}>
        <ColorTags value={form.color} onChange={(i) => patch({ color: i })} />
        <select
          className="f"
          aria-label="Environment"
          value={form.environment}
          onChange={(e) => patch({ environment: e.target.value as Environment })}
        >
          <option value="production">PRODUCTION</option>
          <option value="staging">STAGING</option>
          <option value="development">DEVELOPMENT</option>
          <option value="local">LOCAL</option>
        </select>
      </div>
    </>
  );
}

/** Format, scope, compression, jobs and the option checkboxes. */
export function DumpOptions({ b }: { b: BackupState }) {
  const { form, patch } = b;
  const formatHint = formats.find((f) => f.value === form.format)!.hint;
  return (
    <>
      <Segmented label="Dump format" options={formats} value={form.format} onChange={(v) => patch({ format: v })} />
      <span className={styles.note}>{formatHint}</span>
      <Segmented label="What to dump" options={scopes} value={form.scope} onChange={(v) => patch({ scope: v })} loose />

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
            onChange={(e) => patch({ compression: +e.target.value })}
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
            <button type="button" className="btn" aria-label="Fewer jobs" onClick={() => patch({ jobs: Math.max(1, form.jobs - 1) })}>−</button>
            <span className="mono" aria-live="polite">{form.jobs}</span>
            <button type="button" className="btn" aria-label="More jobs" onClick={() => patch({ jobs: Math.min(16, form.jobs + 1) })}>+</button>
          </div>
        </div>
      )}

      <div className={styles.checks}>
        <label className="check">
          <input type="checkbox" checked={form.ownershipAndGrants} onChange={(e) => patch({ ownershipAndGrants: e.target.checked })} />
          Include ownership &amp; grants
        </label>
        <label className="check">
          <input type="checkbox" checked={form.excludeLargeObjects} onChange={(e) => patch({ excludeLargeObjects: e.target.checked })} />
          Exclude large objects
        </label>
        {form.format === "p" && (
          <label className="check">
            <input type="checkbox" checked={form.gzip} onChange={(e) => patch({ gzip: e.target.checked })} />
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
    </>
  );
}

/** Folder and file name. */
export function Destination({ b }: { b: BackupState }) {
  const { form, patch, errorFor, touch } = b;
  const ext = extensionOf(form);
  return (
    <>
      <div className={styles.destRow}>
        <select className="f" aria-label="Destination type" defaultValue="local">
          <option value="local">Local folder</option>
          <option value="s3" disabled>S3 (coming later)</option>
        </select>
        <PathField label="Destination folder" directory value={form.outDir} onChange={(v) => patch({ outDir: v })} error={errorFor("outDir")} />
      </div>
      <div className={styles.nameRow}>
        <TextField
          label="File name (empty: automatic, with date and time)"
          mono
          value={form.fileName}
          onChange={(e) => patch({ fileName: e.target.value })}
          onBlur={() => touch("fileName")}
          error={errorFor("fileName")}
        />
        {ext && <span className={`mono ${styles.ext}`}>{ext}</span>}
      </div>
      <div className={`f mono ${styles.fileName}`} aria-label="Resulting file name" title="Resulting file name">
        <span className={styles.savedAs}>Saved as</span>
        {previewFileName(form)}
      </div>
    </>
  );
}

export function StatusDot({ status }: { status: BackupState["status"] }) {
  return (
    <span className={`${styles.status} ${styles[status.tone]}`}>
      <span className={styles.dot} />
      {status.text}
    </span>
  );
}

export function TestError({ b }: { b: BackupState }) {
  return b.test.status === "failed" ? <pre className={`mono ${styles.testError}`}>{b.test.error}</pre> : null;
}

export function BackupJob({ b }: { b: BackupState }) {
  if (!b.job) return null;
  return (
    <JobPanel
      job={b.job}
      verb="written"
      onCancel={b.cancel}
      onDismiss={b.dismiss}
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
  );
}

export function RunBackupButton({ running, label = "Run backup" }: { running: boolean; label?: string }) {
  return (
    <button type="submit" className="btn primary" disabled={running}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
        <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
      </svg>
      {running ? "Backing up…" : label}
    </button>
  );
}
