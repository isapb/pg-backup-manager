import { useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router";

import { type Environment, checkEnvironment } from "../lib/api";
import styles from "./Layout.module.css";

type Item = { to: string; label: string; icon?: "plug" | "db"; branch?: "├" | "└" };

const groups: Item[][] = [
  [
    { to: "/connections", label: "Connections", icon: "plug" },
    { to: "/connections/new", label: "New connection", branch: "└" },
  ],
  [
    { to: "/", label: "Backups", icon: "db" },
    { to: "/backup", label: "New backup", branch: "├" },
    { to: "/restore", label: "Restore", branch: "└" },
  ],
];

const icons = {
  plug: <path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5" />,
  db: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
};

export function Layout() {
  const [env, setEnv] = useState<Environment | null>(null);
  useEffect(() => {
    checkEnvironment().then(setEnv).catch(() => setEnv(null));
  }, []);

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar}>
        <div className={styles.brand}>
          <svg width="24" height="24" viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
            <rect x="1" y="1" width="6" height="2" fill="#3b8cff" />
            <rect x="1" y="4" width="6" height="2" fill="#3b8cff" />
            <rect x="2" y="2" width="1" height="1" fill="#0c0f15" />
            <rect x="2" y="5" width="1" height="1" fill="#0c0f15" />
            <rect x="0" y="3" width="8" height="1" fill="#1f5fc4" />
          </svg>
          <span className="slab">
            PG Backup<br />
            <span className={styles.accent}>Manager</span>
          </span>
        </div>
        <nav aria-label="Main" className={styles.nav}>
          {groups.map((g) => (
            <div key={g[0].to} className={styles.group}>
              {g.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end
                  className={({ isActive }) =>
                    [styles.link, item.branch ? styles.sub : "", isActive ? styles.active : ""].join(" ")
                  }
                >
                  {item.icon ? (
                    <svg className={styles.icon} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      {icons[item.icon]}
                    </svg>
                  ) : (
                    <span className={`mono ${styles.branch}`} aria-hidden="true">{item.branch}</span>
                  )}
                  {item.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className={styles.grow} />
        <span className={`mono ${styles.footer}`}>
          v0.1.0 ·{" "}
          {env == null ? (
            "checking…"
          ) : (
            <>
              <span className={env.docker.ready ? styles.ok : styles.bad}>docker {env.docker.ready ? "ok" : "missing"}</span>
              {!env.ssh.ready && <span className={styles.bad}> · ssh missing</span>}
            </>
          )}
        </span>
      </aside>
      <main className={styles.main}>
        <div className={styles.content}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}
