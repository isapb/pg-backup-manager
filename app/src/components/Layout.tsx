import { NavLink, Outlet } from "react-router";

import styles from "./Layout.module.css";

const nav = [
  { to: "/", label: "Backups" },
  { to: "/backup", label: "New backup" },
  { to: "/restore", label: "Restore" },
];

export function Layout() {
  return (
    <>
      <div className={styles.backdrop} aria-hidden="true" />
      <div className={styles.shell}>
        <aside className={`glass ${styles.sidebar}`}>
          <div className={styles.brand}>PG Backup Manager</div>
          <nav className={styles.nav}>
            {nav.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end
                className={({ isActive }) => (isActive ? styles.active : undefined)}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </aside>
        <main className={styles.main}>
          <Outlet />
        </main>
      </div>
    </>
  );
}
