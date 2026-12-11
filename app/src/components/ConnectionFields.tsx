import { type ReactNode, useEffect, useId, useState } from "react";

import { type RunningContainer, listContainers } from "../lib/api";
import { type ConnectionForm, type Source, pgVersions, sources, sshAuths } from "../lib/connection";
import type { ImageStatus } from "../lib/useImageStatus";
import { PathField, Segmented, Switch, TextField } from "./form/controls";
import styles from "./ConnectionFields.module.css";

const COMING_LATER = "Not available yet";
const KEY_FILTERS = [
  { name: "SSH keys", extensions: ["pem", "key", "ppk"] },
  { name: "All files", extensions: ["*"] },
];

type Key = keyof ConnectionForm;

export type FieldProps = {
  form: ConnectionForm;
  patch: (p: Partial<ConnectionForm>) => void;
  errorFor: (k: Key) => string | undefined;
  touch: (k: Key) => void;
};

function binder({ form, patch, errorFor, touch }: FieldProps) {
  return (k: Key) => ({
    value: form[k] as string,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => patch({ [k]: e.target.value }),
    onBlur: () => touch(k),
    error: errorFor(k),
  });
}

/**
 * Client version, server or container, credentials and SSH tunnel: the
 * connection part of the single-view backup and restore forms.
 */
export function ConnectionFields({
  showDbName = true,
  image,
  ...p
}: FieldProps & { showDbName?: boolean; image?: ImageStatus }) {
  return <DatabaseFields {...p} showDbName={showDbName} image={image} sshSlot={<SshFields {...p} />} />;
}

/** Whether the client image still has to be downloaded. */
function ImageNote({ image }: { image: ImageStatus }) {
  switch (image.status) {
    case "missing":
      return (
        <div className={styles.imageMissing} role="note">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
          <span>
            <strong className="mono">{image.image}</strong> is not downloaded yet. It will be pulled from Docker Hub
            before the first run, which can take a few minutes.
          </span>
        </div>
      );
    case "present":
      return <span className={styles.imagePresent}>✓ {image.image} is downloaded</span>;
    case "unknown":
      return (
        <span className={styles.imageUnknown}>
          Could not check the local images: {image.error.split("\n")[0].replace(/:$/, "")}
        </span>
      );
    default:
      return null;
  }
}

/** The SSH tunnel switch and, when on, the server and how to log in to it. */
export function SshFields(p: FieldProps & { large?: boolean }) {
  const { form, patch } = p;
  const bind = binder(p);
  // A Docker container is on this computer: the tunnel only makes sense for a server.
  const setUseSsh = (v: boolean) =>
    patch(v ? { useSsh: true, source: "server", dbPort: form.dbPort || "5432" } : { useSsh: false });

  return (
    <>
      <div className={`${styles.switchLine} ${p.large ? styles.large : ""}`}>
        <Switch label="SSH tunnel" checked={form.useSsh} onChange={setUseSsh} />
        <span className="muted">Connect through a bastion host</span>
      </div>
      {form.useSsh && (
        <div className={styles.stack}>
          <div className={styles.hostRow}>
            <TextField label="SSH server address" mono {...bind("sshHost")} />
            <TextField label="SSH port" mono inputMode="numeric" {...bind("sshPort")} />
          </div>
          <TextField label="SSH user (default: your user)" autoComplete="off" {...bind("sshUser")} />
          <Segmented
            label="SSH login"
            options={sshAuths}
            value={form.sshAuth}
            onChange={(v) => patch({ sshAuth: v, sshSecret: "" })}
            loose
          />
          {form.sshAuth === "key" ? (
            <>
              <PathField
                label="Key file, e.g. server.pem (default: your SSH keys)"
                value={form.sshKey}
                onChange={(v) => patch({ sshKey: v })}
                filters={KEY_FILTERS}
              />
              <TextField label="Key passphrase (if the key has one)" type="password" autoComplete="off" {...bind("sshSecret")} />
            </>
          ) : (
            <TextField label="SSH password" type="password" autoComplete="off" {...bind("sshSecret")} />
          )}
          <span className={styles.note}>
            {form.sshAuth === "key"
              ? "Without a key file, your default keys and ssh-agent are used. The passphrase is never saved."
              : "The password is never saved. Many servers only accept keys."}
          </span>
        </div>
      )}
    </>
  );
}

/** Client version, server or container, and the database credentials. */
export function DatabaseFields({
  showDbName = true,
  sshSlot,
  image,
  ...p
}: FieldProps & {
  /** Shown under the version: whether its image still has to be pulled. */
  image?: ImageStatus;
  /** Off when the page shows its own database field (Restore's "Target database"). */
  showDbName?: boolean;
  /** The SSH fields, shown under a server's fields in the single view. */
  sshSlot?: ReactNode;
}) {
  const { form, patch } = p;
  const bind = binder(p);
  const listId = useId();
  const [containers, setContainers] = useState<RunningContainer[]>([]);

  // Offer running containers when that source is picked.
  useEffect(() => {
    if (form.source !== "container") return;
    listContainers().then(setContainers).catch(() => setContainers([]));
  }, [form.source]);

  const setSource = (source: Source) =>
    // A container's port is detected from the image; a server's defaults to 5432.
    patch({ source, dbPort: source === "container" ? "" : form.dbPort || "5432" });

  const fromContainer = form.source === "container";
  // Without the SSH fields beside them (the step layout), the tunnel was set up
  // in an earlier step: a container is not an option then.
  const tunnelled = !sshSlot && form.useSsh;
  const sshHost = form.sshHost.trim() || "the SSH server";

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
      {image && <ImageNote image={image} />}
      {form.customPgVersion && (
        <span className={styles.note}>
          Any tag of the official postgres image, used as postgres:{form.pgVersion.trim() || "<version>"}. It is
          downloaded on first use.
        </span>
      )}
      {!tunnelled && <Segmented label="Connect to" options={sources} value={form.source} onChange={setSource} loose />}

      {fromContainer && !tunnelled ? (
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
          {tunnelled && (
            <div className={styles.viaSsh} role="note">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z" />
              </svg>
              <span>
                Through the SSH tunnel, host and port are looked up on <strong className="mono">{sshHost}</strong>: use{" "}
                <span className="mono">localhost</span> if PostgreSQL runs on that server, or an address it can reach.
              </span>
            </div>
          )}
          <div className={styles.hostRow}>
            <TextField label={form.useSsh ? `Database host (from ${sshHost})` : "Database host"} mono {...bind("dbHost")} />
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
          {sshSlot}
          {sshSlot && form.useSsh && (
            <span className={styles.note}>
              The database host above is looked up on the SSH server: use localhost if PostgreSQL runs there, or an
              address the server can reach.
            </span>
          )}
        </>
      )}
    </>
  );
}
