import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { homeDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";

import { phaseLabel } from "../components/JobPanel";
import { PageTitle } from "../components/PageTitle";
import { tagColors } from "../components/form/controls";
import { type DumpEntry, type Environment, checkEnvironment, listDumps } from "../lib/api";
import { ago, useConnections } from "../lib/connections";
import { formatBytes } from "../lib/format";
import { useJob } from "../lib/jobStore";
import { baseName, guessDbName, kindLabel } from "../lib/restoreForm";
import { backupJob } from "../lib/useBackup";
import styles from "./Backups.module.css";

/** Where the list is read from: the folder last used for restores, else ~/Backups. */
const DIR_KEY = "restore.dumpsDir";

type Listing = { status: "loading" } | { status: "ok"; dumps: DumpEntry[] } | { status: "failed"; error: string };
type Kind = DumpEntry["kind"] | "all";

const kinds: { value: Kind; label: string }[] = [
  { value: "all", label: "all" },
  { value: "custom", label: "custom" },
  { value: "plain", label: "sql" },
  { value: "directory", label: "dir" },
  { value: "tar", label: "tar" },
];

export function Backups() {
  const [dir, setDir] = useState(() => localStorage.getItem(DIR_KEY) ?? "");
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [env, setEnv] = useState<Environment | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const job = useJob(backupJob);
  const conns = useConnections();

  useEffect(() => {
    checkEnvironment().then(setEnv).catch(() => setEnv(null));
    if (!dir) {
      homeDir()
        .then((h) => join(h, "Backups"))
        .then(setDir)
        .catch(() => setListing({ status: "ok", dumps: [] }));
    }
  }, []);

  const refresh = useCallback(() => {
    if (!dir) return;
    setListing({ status: "loading" });
    listDumps(dir)
      .then((dumps) => setListing({ status: "ok", dumps }))
      .catch((e) => setListing({ status: "failed", error: String(e) }));
  }, [dir]);

  useEffect(refresh, [refresh]);
  // A backup that just finished shows up in the list.
  useEffect(() => {
    if (job?.status === "finished") refresh();
  }, [job?.status]);

  async function chooseDir() {
    const picked = await open({ directory: true, multiple: false, title: "Folder with backups", defaultPath: dir || undefined });
    if (typeof picked !== "string") return;
    localStorage.setItem(DIR_KEY, picked);
    setDir(picked);
  }

  const dumps = listing.status === "ok" ? listing.dumps : [];
  const q = query.trim().toLowerCase();
  const rows = dumps.filter((d) => (kind === "all" || d.kind === kind) && (!q || baseName(d.path).toLowerCase().includes(q)));
  const databases = new Set(dumps.map((d) => guessDbName(d.path)));
  const total = dumps.reduce((n, d) => n + d.bytes, 0);
  const newest = dumps.find((d) => d.modified != null);
  const saved = conns.status === "ok" ? conns.list : [];
  const colorFor = (db: string) => {
    const c = saved.find((x) => x.dbName === db);
    return c ? (tagColors[c.color]?.color ?? tagColors[0].color) : "#3a4458";
  };
  const missing = env && [env.docker, env.ssh].filter((t) => !t.ready);

  return (
    <>
      <PageTitle
        crumb="Backups"
        title="Your backups"
        caption={
          <>
            Every dump in <span className={`mono ${styles.dir}`}>{dir || "…"}</span>, newest first.{" "}
            <button type="button" className="link-btn" onClick={() => void chooseDir()}>change folder</button>
          </>
        }
      >
        <Link className="btn" to="/restore">↺ Restore</Link>
        <Link className="btn primary" to="/backup">New backup →</Link>
      </PageTitle>

      {missing && missing.length > 0 && (
        <section className={`card ${styles.warn}`}>
          <span className="lbl">Setup</span>
          {missing.map((t) => (
            <span key={t.name} className="mono">
              <span className={styles.bad}>✗ {t.name}</span> {t.detail ?? "not found"}
            </span>
          ))}
          <span className="comment">// backups and restores run in Docker containers; SSH tunnels need the ssh client</span>
        </section>
      )}

      <section className={styles.stats}>
        <div className={`card ${styles.stat}`}>
          <span className={styles.statKey}>last_backup</span>
          <span className={`slab ${styles.statValue}`}>{newest?.modified ? ago(newest.modified) : "—"}</span>
          <span className={styles.statNote}>{newest ? guessDbName(newest.path) : "no backups yet"}</span>
        </div>
        <div className={`card ${styles.stat}`}>
          <span className={styles.statKey}>files</span>
          <span className={`slab ${styles.statValue}`}>{dumps.length}</span>
          <span className={styles.statNote}>{databases.size} database{databases.size === 1 ? "" : "s"}</span>
        </div>
        <div className={`card ${styles.stat}`}>
          <span className={styles.statKey}>disk_used</span>
          <span className={`slab ${styles.statValue}`}>{formatBytes(total)}</span>
          <span className={styles.statNote}>in this folder</span>
        </div>
        <div className={`card ${styles.stat}`}>
          <span className={styles.statKey}>connections</span>
          <span className={`slab ${styles.statValue}`}>{saved.length}</span>
          <Link className={styles.statNote} to="/connections">manage →</Link>
        </div>
      </section>

      {job?.status === "running" && <Running />}

      <section className={styles.listSection}>
        <div className={styles.toolbar}>
          <label className={styles.search}>
            <span className={styles.prompt} aria-hidden="true">&gt;</span>
            <input aria-label="Filter backups" placeholder="filter by name…" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <div className={styles.chips} role="radiogroup" aria-label="Format">
            {kinds.map((k) => (
              <button key={k.value} type="button" role="radio" aria-checked={kind === k.value} className={styles.chip} onClick={() => setKind(k.value)}>
                {k.label}
              </button>
            ))}
            <button type="button" className={styles.chip} onClick={refresh} aria-label="Refresh list" title="Refresh list">↻</button>
          </div>
        </div>
        <div className={`card ${styles.tableBox}`}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>FILE</th>
                <th>DATABASE</th>
                <th>CREATED</th>
                <th>FORMAT</th>
                <th>SIZE</th>
                <th><span className="visually-hidden">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => {
                const db = guessDbName(d.path);
                return (
                  <tr key={d.path}>
                    <td className={styles.file} title={d.path}>{baseName(d.path)}</td>
                    <td>
                      <span className={styles.db}>
                        <span className={styles.tag} style={{ background: colorFor(db) }} aria-hidden="true" />
                        {db}
                      </span>
                    </td>
                    <td className={styles.dim}>{d.modified ? formatWhen(d.modified) : "—"}</td>
                    <td>
                      <span className="pill">{kindLabel[d.kind]}{d.gzipped ? "·gz" : ""}</span>
                    </td>
                    <td className={styles.dim}>{formatBytes(d.bytes)}</td>
                    <td className={styles.action}>
                      <Link to={`/restore?file=${encodeURIComponent(d.path)}`}>restore →</Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {listing.status === "loading" && <p className="comment">// reading {dir || "the folder"}…</p>}
          {listing.status === "failed" && <pre className={styles.error}>{listing.error}</pre>}
          {listing.status === "ok" && dumps.length === 0 && (
            <p className="comment">// no backups here yet · <Link to="/backup">make the first one →</Link></p>
          )}
          {listing.status === "ok" && dumps.length > 0 && rows.length === 0 && <p className="comment">// nothing matches</p>}
        </div>
      </section>
    </>
  );
}

function Running() {
  const job = useJob(backupJob)!;
  const pct = job.total ? Math.min(99, Math.floor((job.bytes / job.total) * 100)) : null;
  const cells = 16;
  const filled = pct == null ? 0 : Math.round((pct / 100) * cells);
  return (
    <section className={`card ${styles.running}`}>
      <span className="lbl">Running</span>
      <span className="mono">{job.phase ? phaseLabel[job.phase] : "Starting"}</span>
      <span className={`mono ${styles.bar}`}>
        {pct == null ? (
          <>{formatBytes(job.bytes)} written</>
        ) : (
          <>
            [{"█".repeat(filled)}{"░".repeat(cells - filled)}] <span className={styles.pct}>{pct}%</span>
          </>
        )}
      </span>
      <Link className="btn small" to="/backup">Open</Link>
      <button type="button" className="btn small" onClick={() => void backupJob.cancel()} disabled={job.id == null}>Cancel</button>
    </section>
  );
}

function formatWhen(ms: number): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    year: sameYear ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
