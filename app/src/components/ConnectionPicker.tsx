import { Link } from "react-router";

import { type SavedConnection, useConnections } from "../lib/connections";
import { tagColors } from "./form/controls";
import styles from "./ConnectionPicker.module.css";

/** Where a saved connection points, in one line. */
export function connectionTarget(c: Pick<SavedConnection, "source" | "container" | "dbHost" | "dbPort" | "dbName" | "useSsh" | "sshHost">) {
  const server = c.source === "container" ? `container ${c.container}` : `${c.dbHost}:${c.dbPort}`;
  const via = c.source !== "container" && c.useSsh ? ` via ${c.sshHost}` : "";
  return `${c.dbName ? `${c.dbName} @ ` : ""}${server}${via}`;
}

/**
 * Fill a backup / restore form from a saved connection, or type it by hand.
 * `value` is the form's connectionId.
 */
export function ConnectionPicker({
  value,
  onPick,
  onClear,
}: {
  value: string;
  onPick: (c: SavedConnection) => void;
  onClear: () => void;
}) {
  const state = useConnections();
  const list = state.status === "ok" ? state.list : [];
  const current = list.find((c) => c.id === value);

  return (
    <section className={`card ${styles.picker}`} aria-label="Saved connection">
      <label className={styles.field}>
        <span className="lbl">Saved connection</span>
        <span className={styles.row}>
          {current && <span className={styles.swatch} style={{ background: tagColors[current.color]?.color }} aria-hidden="true" />}
          <select
            className="f"
            value={current ? current.id : ""}
            disabled={state.status !== "ok"}
            onChange={(e) => {
              const c = list.find((x) => x.id === e.target.value);
              if (c) onPick(c);
              else onClear();
            }}
          >
            <option value="">{state.status === "loading" ? "loading…" : "none: type the server in"}</option>
            {list.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {connectionTarget(c)}
              </option>
            ))}
          </select>
        </span>
      </label>
      <span className="comment">
        {state.status === "failed" ? (
          <span className={styles.bad}>// could not read the saved connections: {state.error}</span>
        ) : current ? (
          <>
            // filled from <span className={styles.name}>{current.name}</span>
            {current.savePasswords ? "" : ", type the passwords below"} ·{" "}
            <Link to={`/connections/${current.id}`}>edit connection →</Link>
          </>
        ) : list.length ? (
          "// pick one to fill in the server, tunnel and login"
        ) : (
          <>
            // no saved connections yet · <Link to="/connections/new">add one →</Link>
          </>
        )}
      </span>
    </section>
  );
}
