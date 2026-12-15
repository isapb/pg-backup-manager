import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import { ConnectionFields } from "../components/ConnectionFields";
import { ConnectionPicker } from "../components/ConnectionPicker";
import { JobPanel } from "../components/JobPanel";
import { ViewHeader } from "../components/ViewHeader";
import { ColorTags, FieldGroup, PathField, Segmented, TextField } from "../components/form/controls";
import { type Environment, extensionOf, formats, previewFileName, scopes } from "../lib/backupForm";
import { getConnection } from "../lib/connections";
import { startStep } from "../lib/connectionStart";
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
  const [params, setParams] = useSearchParams();
  /** Step to open after filling the form from a saved connection. */
  const [jump, setJump] = useState<{ step: number } | null>(null);

  // /backup?connection=<id>: the "Back up →" shortcut on the Connections page.
  const fromConnection = params.get("connection");
  useEffect(() => {
    if (!fromConnection) return;
    setParams({}, { replace: true });
    if (b.running) return;
    void getConnection(fromConnection).then((c) => {
      if (!c) return;
      b.applyConnection(c);
      setJump({ step: startStep(c) });
    });
  }, [fromConnection]);

  return layout === "steps" ? <BackupSteps b={b} jump={jump} /> : <BackupSingle b={b} />;
}

/** Fill the form from a saved connection, or type it in. */
export function BackupConnectionPicker({ b }: { b: BackupState }) {
  return <ConnectionPicker value={b.form.connectionId} onPick={b.applyConnection} onClear={b.forgetConnection} />;
}

/** Everything on one card, as in the design's NewBackup artboard. */
function BackupSingle({ b }: { b: BackupState }) {
  const { form, running, status } = b;
  return (
    <form
      className={styles.card}
      onSubmit={(e) => {
        e.preventDefault();
        void b.runBackup();
      }}
      noValidate
    >
      <ViewHeader crumb="Backups / new backup" title={BACKUP_TITLE} subtitle={BACKUP_SUBTITLE} />
      <BackupConnectionPicker b={b} />

      <fieldset className={styles.columns} disabled={running}>
        <section className={styles.section} aria-labelledby="src-h">
          <span id="src-h" className="lbl">1 · Source connection</span>
          <ConnectionMeta b={b} />
          <ConnectionFields form={form} patch={b.patch} errorFor={b.errorFor} touch={b.touch} image={b.image} />
        </section>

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

/** Connection name, colour tag and environment, and saving them as a connection. */
export function ConnectionMeta({ b }: { b: BackupState }) {
  const { form, patch } = b;
  const [saving, setSaving] = useState<"idle" | "saving" | { error: string }>("idle");
  async function save() {
    setSaving("saving");
    try {
      await b.saveAsConnection();
      setSaving("idle");
    } catch (e) {
      setSaving({ error: String(e) });
    }
  }
  return (
    <>
      <TextField label="Connection name" placeholder="Production" value={form.name} onChange={(e) => patch({ name: e.target.value })} />
      <FieldGroup label="Color and tag">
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
      </FieldGroup>
      {form.connectionId ? (
        <span className="comment">
          // from a saved connection · <Link to={`/connections/${form.connectionId}`}>edit it →</Link>
        </span>
      ) : (
        <div className={styles.saveConn}>
          <button type="button" className="btn small" disabled={!form.name.trim() || saving === "saving"} onClick={() => void save()}>
            {saving === "saving" ? "Saving…" : "Save as connection"}
          </button>
          <span className="comment">
            {typeof saving === "object" ? (
              <span className={styles.bad}>{saving.error}</span>
            ) : form.name.trim() ? (
              "// keeps the server and tunnel for next time (no passwords)"
            ) : (
              "// name it to save it in Connections"
            )}
          </span>
        </div>
      )}
    </>
  );
}

/** Format, scope, compression, jobs and the option checkboxes. */
export function DumpOptions({ b }: { b: BackupState }) {
  const { form, patch } = b;
  const formatHint = formats.find((f) => f.value === form.format)!.hint;
  return (
    <>
      <FieldGroup label="Format">
        <Segmented label="Dump format" options={formats} value={form.format} onChange={(v) => patch({ format: v })} />
      </FieldGroup>
      <span className="comment">// {formatHint}</span>
      <FieldGroup label="Contents">
        <Segmented label="What to dump" options={scopes} value={form.scope} onChange={(v) => patch({ scope: v })} loose />
      </FieldGroup>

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
      <PathField label="Folder" directory value={form.outDir} onChange={(v) => patch({ outDir: v })} error={errorFor("outDir")} />
      <div className={styles.nameRow}>
        <TextField
          label="File name (optional)"
          placeholder="leave empty for the default name"
          value={form.fileName}
          onChange={(e) => patch({ fileName: e.target.value })}
          onBlur={() => touch("fileName")}
          error={errorFor("fileName")}
        />
        {ext && <span className={`mono ${styles.ext}`}>{ext}</span>}
      </div>
      <div className={styles.savedAs} aria-label="Resulting file name">
        saved as
        <br />
        <span className={styles.savedName}>{previewFileName(form)}</span>
      </div>
      <span className="comment">// an existing file is never overwritten</span>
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
      {running ? "Backing up…" : `${label} →`}
    </button>
  );
}
