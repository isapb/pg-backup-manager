import { useState } from "react";
import { Link } from "react-router";

import { tagColors } from "../components/form/controls";
import { PageTitle } from "../components/PageTitle";
import { testConnection } from "../lib/api";
import { environments, toTarget } from "../lib/connection";
import { type SavedConnection, ago, connectionFields, useConnections } from "../lib/connections";
import styles from "./Connections.module.css";

type Probe = { status: "testing" } | { status: "ok"; text: string } | { status: "failed"; error: string };

export function Connections() {
  const state = useConnections();
  const [query, setQuery] = useState("");
  const [probes, setProbes] = useState<Record<string, Probe>>({});

  const list = state.status === "ok" ? state.list : [];
  const q = query.trim().toLowerCase();
  const shown = q
    ? list.filter((c) => [c.name, c.dbHost, c.dbName, c.sshHost, c.container].some((v) => v?.toLowerCase().includes(q)))
    : list;
  const viaSsh = list.filter((c) => c.useSsh && c.source !== "container").length;

  async function probe(c: SavedConnection) {
    setProbes((p) => ({ ...p, [c.id]: { status: "testing" } }));
    try {
      const f = connectionFields(c);
      const r = await testConnection(toTarget(f), f.password);
      setProbes((p) => ({ ...p, [c.id]: { status: "ok", text: `● reachable · PostgreSQL ${r.serverVersion} · ${r.millis} ms` } }));
    } catch (e) {
      setProbes((p) => ({ ...p, [c.id]: { status: "failed", error: String(e) } }));
    }
  }

  return (
    <>
      <PageTitle
        crumb="Connections"
        title="Connections"
        caption="Each connection keeps the Postgres server and its SSH tunnel together, ready for backups and restores."
      >
        <Link className="btn primary" to="/connections/new">New connection →</Link>
      </PageTitle>

      <div className={styles.toolbar}>
        <label className={styles.search}>
          <span className={styles.prompt} aria-hidden="true">&gt;</span>
          <input aria-label="Search connections" placeholder="search connection…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {state.status === "ok" && (
          <span className="comment">
            {list.length} connection{list.length === 1 ? "" : "s"} · {viaSsh} through SSH
          </span>
        )}
      </div>

      {state.status === "failed" && <pre className={styles.error}>{state.error}</pre>}
      {state.status === "loading" && <span className="comment">// loading…</span>}
      {state.status === "ok" && list.length === 0 && (
        <div className={`card ${styles.empty}`}>
          <span className="slab">No connections yet</span>
          <span className="comment">// save a server once, then back it up or restore into it in two clicks</span>
          <Link className="btn primary" to="/connections/new">New connection →</Link>
        </div>
      )}
      {state.status === "ok" && list.length > 0 && shown.length === 0 && (
        <span className="comment">// nothing matches “{query.trim()}”</span>
      )}

      <div className={styles.list}>
        {shown.map((c) => (
          <ConnectionCard key={c.id} c={c} probe={probes[c.id]} onTest={() => void probe(c)} />
        ))}
      </div>
    </>
  );
}

function ConnectionCard({ c, probe, onTest }: { c: SavedConnection; probe?: Probe; onTest: () => void }) {
  const env = environments.find((e) => e.value === c.environment);
  const last = c.lastBackup;
  const container = c.source === "container";
  const tunnel = !container && c.useSsh;

  let status: { text: string; tone: "ok" | "bad" | "muted" };
  if (probe?.status === "testing") status = { text: "○ testing…", tone: "muted" };
  else if (probe?.status === "ok") status = { text: probe.text, tone: "ok" };
  else if (probe?.status === "failed") status = { text: "● unreachable", tone: "bad" };
  else if (last) status = last.ok ? { text: "○ ok last run", tone: "ok" } : { text: "○ failed last run", tone: "bad" };
  else status = { text: "○ never backed up", tone: "muted" };

  return (
    <article className={`card ${styles.conn} ${status.tone === "bad" ? styles.connBad : ""}`}>
      <div className={styles.connHead}>
        <span className={styles.swatch} style={{ background: tagColors[c.color]?.color ?? tagColors[0].color }} aria-hidden="true" />
        <h2 className={styles.name}>{c.name}</h2>
        {env && <span className="pill">{env.label.toUpperCase()}</span>}
        <span className={styles.grow} />
        <span className={`mono ${styles.status} ${styles[status.tone]}`}>{status.text}</span>
      </div>
      <div className={styles.connBody}>
        <div className={styles.col}>
          <span className="lbl">Postgres</span>
          <dl className={styles.dl}>
            <dt>server</dt>
            <dd>{container ? `container ${c.container}${c.dbPort ? `:${c.dbPort}` : ""}` : `${c.dbHost}:${c.dbPort}`}</dd>
            <dt>database</dt>
            <dd>{c.dbName || (container ? "from the container" : "—")}</dd>
            <dt>user</dt>
            <dd>{c.dbUser || (container ? "from the container" : "—")}</dd>
            <dt>client</dt>
            <dd>postgres:{c.pgVersion}</dd>
          </dl>
        </div>
        <div className={styles.col}>
          <span className="lbl">SSH tunnel</span>
          {tunnel ? (
            <dl className={styles.dl}>
              <dt>server</dt>
              <dd>{c.sshHost}:{c.sshPort}</dd>
              <dt>user</dt>
              <dd>{c.sshUser || "your user"}</dd>
              <dt>login</dt>
              <dd>{c.sshAuth === "password" ? "password" : `key · ${c.sshKey ? c.sshKey.split(/[\\/]/).pop() : "default keys"}`}</dd>
            </dl>
          ) : (
            <span className="comment">// {container ? "local Docker container" : "direct connection"}, no tunnel</span>
          )}
          <span className="comment">// passwords {c.savePasswords ? "saved on this device" : "asked for at each run"}</span>
        </div>
      </div>
      {probe?.status === "failed" && <pre className={styles.probeError}>{probe.error}</pre>}
      <div className={styles.connFoot}>
        <span className="comment">last backup · {last ? `${ago(last.at)}${last.ok ? "" : " (failed)"}` : "never"}</span>
        <span className={styles.grow} />
        <button type="button" className="link-btn" onClick={onTest} disabled={probe?.status === "testing"}>test</button>
        <Link className="link-btn" to={`/connections/${c.id}`}>edit</Link>
        <Link className="btn small" to={`/restore?connection=${c.id}`}>Restore →</Link>
        <Link className="btn small primary" to={`/backup?connection=${c.id}`}>Back up →</Link>
      </div>
    </article>
  );
}
