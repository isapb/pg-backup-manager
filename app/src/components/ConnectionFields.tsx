import { type ReactNode, useEffect, useId, useState } from "react";

import { type RunningContainer, listContainers } from "../lib/api";
import { type ConnectionForm, type Source, pgVersions, sources, sshAuths } from "../lib/connection";
import type { ImageStatus } from "../lib/useImageStatus";
import { FieldGroup, PathField, Segmented, SelectField, Switch, TextField } from "./form/controls";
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
          <span className={styles.warnWord}>warning</span>: <b>{image.image}</b> is not downloaded yet
          <br />
          &nbsp;= <b>note</b>: it is pulled from Docker Hub before the first run (a few minutes)
        </div>
      );
    case "present":
      return <span className={styles.imagePresent}>✓ {image.image} is downloaded</span>;
    case "unknown":
      return (
        <span className="comment">
          // could not check the local images: {image.error.split("\n")[0].replace(/:$/, "")}
        </span>
      );
    default:
      return null;
  }
}

/** The SSH tunnel switch and, when on, the server and how to log in to it. */
export function SshFields(p: FieldProps & { large?: boolean; secretNote?: string; title?: ReactNode }) {
  const { form, patch } = p;
  const bind = binder(p);
  // A Docker container is on this computer: the tunnel only makes sense for a server.
  const setUseSsh = (v: boolean) =>
    patch(v ? { useSsh: true, source: "server", dbPort: form.dbPort || "5432" } : { useSsh: false });

  return (
    <>
      <div className={`${styles.switchLine} ${p.large ? styles.large : ""}`}>
        {p.large ? (
          <span className={styles.question}>
            <strong>Does the connection go through an SSH server?</strong>
            <span className="muted">
              Turn on when the database is only reachable from a bastion or the database server itself. Otherwise the app
              connects directly from this computer.
            </span>
          </span>
        ) : (
          <span className={styles.switchTitle}>{p.title ?? "SSH tunnel"}</span>
        )}
        <span className={styles.switchEnd}>
          <span className="mono muted">
            ssh_tunnel = <span className={styles.value}>{form.useSsh ? "true" : "false"}</span>
          </span>
          <Switch label={<span className="visually-hidden">Use an SSH tunnel</span>} checked={form.useSsh} onChange={setUseSsh} />
        </span>
      </div>
      {form.useSsh && (
        <div className={`${styles.stack} ${p.large ? styles.serverCard : ""}`}>
          {p.large && <span className="lbl">SSH server</span>}
          <div className={styles.sshRow}>
            <TextField label="SSH host" placeholder="bastion.example.net" {...bind("sshHost")} />
            <TextField label="Port" inputMode="numeric" placeholder="22" {...bind("sshPort")} />
            <TextField label="SSH user" placeholder="your user" autoComplete="off" {...bind("sshUser")} />
          </div>
          <FieldGroup label="Authentication">
            <Segmented
              label="SSH login"
              options={sshAuths}
              value={form.sshAuth}
              onChange={(v) => patch({ sshAuth: v, sshSecret: "" })}
              loose
            />
          </FieldGroup>
          {form.sshAuth === "key" ? (
            <>
              <PathField
                label="Private key file (empty: your default keys)"
                value={form.sshKey}
                onChange={(v) => patch({ sshKey: v })}
                filters={KEY_FILTERS}
              />
              <TextField label="Key passphrase (if any)" type="password" autoComplete="off" {...bind("sshSecret")} />
            </>
          ) : (
            <TextField label="SSH password" type="password" autoComplete="off" {...bind("sshSecret")} />
          )}
          <span className="comment">
            {p.secretNote ??
              (form.sshAuth === "key"
                ? "// without a key file, your default keys and ssh-agent are used"
                : "// many servers only accept keys")}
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
      <div className={styles.versionRow}>
        <SelectField
          label="PostgreSQL client version"
          value={form.customPgVersion ? "custom" : form.pgVersion}
          onChange={(e) => {
            const v = e.target.value;
            patch(v === "custom" ? { customPgVersion: true } : { customPgVersion: false, pgVersion: v });
          }}
        >
          {pgVersions.map((v) => (
            <option key={v} value={v}>PostgreSQL {v}</option>
          ))}
          <option value="custom">Custom…</option>
        </SelectField>
        {form.customPgVersion && <TextField label="Custom version" placeholder="e.g. 16.4 or 15-alpine" autoFocus {...bind("pgVersion")} />}
      </div>
      {image && <ImageNote image={image} />}
      {form.customPgVersion && (
        <span className="comment">
          // any tag of the official postgres image: postgres:{form.pgVersion.trim() || "<version>"}
        </span>
      )}
      {!tunnelled && (
        <FieldGroup label="Connect to">
          <Segmented label="Connect to" options={sources} value={form.source} onChange={setSource} loose />
        </FieldGroup>
      )}

      {fromContainer && !tunnelled ? (
        <>
          <div className={styles.hostRow}>
            <TextField label="Container name" list={listId} {...bind("container")} />
            <TextField label="Port" placeholder="auto" inputMode="numeric" {...bind("dbPort")} />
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
          <span className="comment">
            // empty fields are read from the container's POSTGRES_USER, POSTGRES_PASSWORD
            {showDbName ? " and POSTGRES_DB" : ""}
          </span>
        </>
      ) : (
        <>
          {tunnelled && (
            <span className={styles.viaSsh} role="note">
              // via tunnel: the host is resolved on <span className={styles.value}>{sshHost}</span>, use{" "}
              <span className={styles.okWord}>localhost</span> if Postgres runs there
            </span>
          )}
          <div className={styles.hostRow}>
            <TextField label={form.useSsh ? "Postgres host (resolved on the SSH server)" : "Postgres host"} placeholder="db.internal" {...bind("dbHost")} />
            <TextField label="Port" inputMode="numeric" placeholder="5432" {...bind("dbPort")} />
          </div>
          <div className={styles.pairRow}>
            <TextField label="Database user" autoComplete="off" {...bind("dbUser")} />
            <TextField label="Password" type="password" autoComplete="off" {...bind("password")} />
          </div>
          {showDbName && <TextField label="Database name" {...bind("dbName")} />}
          <div className={styles.sslRow} title={COMING_LATER}>
            <SelectField label="SSL mode" disabled defaultValue="prefer">
              <option value="prefer">prefer</option>
            </SelectField>
            <button type="button" className="btn" disabled>Key / Cert…</button>
            <button type="button" className="btn" disabled>CA Cert…</button>
          </div>
          {sshSlot}
          {sshSlot && form.useSsh && (
            <span className="comment">
              // the Postgres host above is resolved on the SSH server: use localhost if Postgres runs there
            </span>
          )}
        </>
      )}
    </>
  );
}
