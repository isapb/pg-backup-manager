import { type ReactNode, useEffect, useState } from "react";

import type { Phase } from "../lib/api";
import { formatBytes, formatDuration } from "../lib/format";
import type { JobState } from "../lib/jobStore";
import styles from "./JobPanel.module.css";

export const phaseLabel: Record<Phase, string> = {
  pullingImage: "Pulling the client image (first use only)",
  openingTunnel: "Opening SSH tunnel",
  connecting: "Connecting",
  preparing: "Preparing the database",
  dumping: "Dumping",
  restoring: "Restoring",
};

/** Live progress of a backup or restore, then its outcome. */
export function JobPanel<R>({
  job,
  verb,
  onCancel,
  onDismiss,
  success,
}: {
  job: JobState<R>;
  /** "written" for backups, "read" for restores */
  verb: string;
  onCancel: () => void;
  onDismiss: () => void;
  success: (result: R) => ReactNode;
}) {
  const running = job.status === "running";
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const elapsed = ((job.endedAt ?? Date.now()) - job.startedAt) / 1000;
  const pct = job.total ? Math.min(100, (job.bytes / job.total) * 100) : null;
  const warnings = job.logs.filter((l) => l.level === "warn");

  return (
    <section className={`${styles.panel} ${styles[job.status]}`} aria-live="polite">
      {running && (
        <>
          <div className={styles.row}>
            <strong>{job.phase ? phaseLabel[job.phase] : "Starting"}…</strong>
            <span className="mono muted">{formatDuration(elapsed)}</span>
          </div>
          <div
            className={styles.bar}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
          >
            <div className={pct == null ? styles.indeterminate : styles.fill} style={pct == null ? undefined : { width: `${pct}%` }} />
          </div>
          <div className={styles.row}>
            <span className={`mono ${styles.item}`}>{job.item ?? job.logs.at(-1)?.message ?? ""}</span>
            <span className="mono muted">
              {formatBytes(job.bytes)} {verb}
              {job.total ? ` of ${formatBytes(job.total)}` : ""}
            </span>
          </div>
          <div className={styles.actions}>
            <button type="button" className="btn" onClick={onCancel} disabled={job.id == null}>Cancel</button>
          </div>
        </>
      )}

      {job.status === "finished" && job.result && (
        <>
          {success(job.result)}
          <div className={styles.actions}>
            <button type="button" className="btn" onClick={onDismiss}>Done</button>
          </div>
        </>
      )}

      {job.status === "failed" && (
        <>
          <strong>Failed after {formatDuration(elapsed)}</strong>
          <pre className={`mono ${styles.error}`}>{job.error}</pre>
          <div className={styles.actions}>
            <button type="button" className="btn" onClick={onDismiss}>Dismiss</button>
          </div>
        </>
      )}

      {job.status === "cancelled" && (
        <>
          <strong>Cancelled</strong>
          <span className="muted">Nothing was kept: the partial output was deleted.</span>
          <div className={styles.actions}>
            <button type="button" className="btn" onClick={onDismiss}>Dismiss</button>
          </div>
        </>
      )}

      {warnings.length > 0 && (
        <ul className={styles.warnings}>
          {warnings.map((w, i) => (
            <li key={i}>{w.message}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
