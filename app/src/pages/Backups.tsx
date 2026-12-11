import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";

import { PageHeader } from "../components/PageHeader";
import { checkEnvironment, type Environment } from "../lib/api";
import styles from "./Backups.module.css";

export function Backups() {
  const [env, setEnv] = useState<Environment | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      setEnv(await checkEnvironment());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <>
      <PageHeader
        title="Backups"
        subtitle="Backup history, schedules and storage will appear here."
        actions={
          <>
            <Link className="btn" to="/restore">Restore…</Link>
            <Link className="btn primary" to="/backup">New backup</Link>
          </>
        }
      />

      <section className={`glass ${styles.panel}`}>
        <div className={styles.panelHead}>
          <h2>Environment</h2>
          <button className="btn" onClick={refresh}>Re-check</button>
        </div>
        {error ? (
          <p className={styles.bad}>Could not run the check: {error}</p>
        ) : !env ? (
          <p className="muted">Checking docker and ssh…</p>
        ) : (
          <ul className={styles.tools}>
            {[env.docker, env.ssh].map((t) => (
              <li key={t.name}>
                <span className={`chip ${t.ready ? styles.ok : styles.bad}`}>{t.ready ? "Ready" : "Missing"}</span>
                <span className="mono">{t.name}</span>
                <span className="muted">{t.version ?? ""}</span>
                {t.detail && <span className="muted">· {t.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
