import { useEffect, useId, useState } from "react";

import { type RunningContainer, listContainers } from "../lib/api";
import { type ConnectionForm, type Source, pgVersions, sources } from "../lib/connection";
import { PathField, Segmented, Switch, TextField } from "./form/controls";
import styles from "./ConnectionFields.module.css";

const COMING_LATER = "Not available yet";

type Key = keyof ConnectionForm;

/**
 * Client version, server or container, credentials and SSH tunnel: the
 * connection part of both the backup and the restore form.
 */
export function ConnectionFields({
  form,
  patch,
  errorFor,
  touch,
  showDbName = true,
}: {
  form: ConnectionForm;
  patch: (p: Partial<ConnectionForm>) => void;
  errorFor: (k: Key) => string | undefined;
  touch: (k: Key) => void;
  /** Off when the page shows its own database field (Restore's "Target database"). */
  showDbName?: boolean;
}) {
  const listId = useId();
  const [containers, setContainers] = useState<RunningContainer[]>([]);

  // Offer running containers when that source is picked.
  useEffect(() => {
    if (form.source !== "container") return;
    listContainers().then(setContainers).catch(() => setContainers([]));
  }, [form.source]);

  const bind = (k: Key) => ({
    value: form[k] as string,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => patch({ [k]: e.target.value }),
    onBlur: () => touch(k),
    error: errorFor(k),
  });

  const setSource = (source: Source) =>
    // A container's port is detected from the image; a server's defaults to 5432.
    patch({ source, dbPort: source === "container" ? "" : form.dbPort || "5432" });

  const fromContainer = form.source === "container";

  return (
    <>
      <div className={form.customPgVersion ? styles.versionRow : undefined}>
        <select
          className="f"
          aria-label="PostgreSQL client version"
          value={form.customPgVersion ? "custom" : form.pgVersion}
          onChange={(e) => {
            const v = e.target.value;
            patch(v === "custom" ? { customPgVersion: true } : { customPgVersion: false, pgVersion: v });
          }}
        >
          {pgVersions.map((v) => (
            <option key={v} value={v}>PostgreSQL · client {v} (postgres:{v} image)</option>
          ))}
          <option value="custom">Custom version…</option>
        </select>
        {form.customPgVersion && <TextField label="Version, e.g. 16.4 or 15-alpine" mono autoFocus {...bind("pgVersion")} />}
      </div>
      {form.customPgVersion && (
        <span className={styles.note}>
          Any tag of the official postgres image, used as postgres:{form.pgVersion.trim() || "<version>"}. It is
          downloaded on first use.
        </span>
      )}
      <Segmented label="Connect to" options={sources} value={form.source} onChange={setSource} loose />

      {fromContainer ? (
        <>
          <div className={styles.hostRow}>
            <TextField label="Container name" mono list={listId} {...bind("container")} />
            <TextField label="Port (auto)" mono inputMode="numeric" {...bind("dbPort")} />
          </div>
          <datalist id={listId}>
            {containers.map((c) => (
              <option key={c.name} value={c.name}>{c.image}</option>
            ))}
          </datalist>
          <div className={styles.pairRow}>
            <TextField label="User (from container)" autoComplete="off" {...bind("dbUser")} />
            <TextField label="Password (from container)" type="password" autoComplete="off" {...bind("password")} />
          </div>
          {showDbName && <TextField label="Database name (from container)" {...bind("dbName")} />}
          <span className={styles.note}>
            Empty fields are read from the container's POSTGRES_USER, POSTGRES_PASSWORD
            {showDbName ? " and POSTGRES_DB" : ""}.
          </span>
        </>
      ) : (
        <>
          <div className={styles.hostRow}>
            <TextField label={form.useSsh ? "Database host (from the SSH server)" : "Database host"} mono {...bind("dbHost")} />
            <TextField label="Port" mono inputMode="numeric" {...bind("dbPort")} />
          </div>
          <div className={styles.pairRow}>
            <TextField label="Database user" autoComplete="off" {...bind("dbUser")} />
            <TextField label="Password" type="password" autoComplete="off" {...bind("password")} />
          </div>
          {showDbName && <TextField label="Database name" {...bind("dbName")} />}
          <div className={styles.sslRow} title={COMING_LATER}>
            <select className="f" aria-label="SSL mode" disabled defaultValue="prefer">
              <option value="prefer">SSL: prefer</option>
            </select>
            <button type="button" className="btn" disabled>Key / Cert…</button>
            <button type="button" className="btn" disabled>CA Cert…</button>
          </div>

          <div className={styles.switchLine}>
            <Switch label="SSH tunnel" checked={form.useSsh} onChange={(v) => patch({ useSsh: v })} />
            <span className="muted">Connect through a bastion host</span>
          </div>
          {form.useSsh && (
            <div className={styles.stack}>
              <div className={styles.hostRow}>
                <TextField label="SSH server address" mono {...bind("sshHost")} />
                <TextField label="SSH port" mono inputMode="numeric" {...bind("sshPort")} />
              </div>
              <TextField label="SSH user (default: your user)" {...bind("sshUser")} />
              <PathField label="SSH key file (optional)" value={form.sshKey} onChange={(v) => patch({ sshKey: v })} />
              <span className={styles.note}>
                The database host above is looked up on the SSH server: use localhost if PostgreSQL runs there, or an
                address the server can reach. Keys with a passphrase must be loaded in your ssh-agent.
              </span>
            </div>
          )}
        </>
      )}
    </>
  );
}
