import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { DatabaseFields, SshFields } from "../components/ConnectionFields";
import { ColorTags, FieldGroup, SelectField, TextField } from "../components/form/controls";
import { PageTitle } from "../components/PageTitle";
import { testConnection } from "../lib/api";
import { type ConnectionForm, type Environment, type Errors, environments, toTarget, validateConnection } from "../lib/connection";
import { type ConnectionDraft, connectionFields, defaultDraft, deleteConnection, getConnection, saveConnection } from "../lib/connections";
import { type TestState, testStatus } from "../lib/useBackup";
import { useImageStatus } from "../lib/useImageStatus";
import styles from "./ConnectionEdit.module.css";

type Key = keyof ConnectionForm;
type Load = { status: "loading" } | { status: "ready" } | { status: "missing" };

/** New connection (/connections/new) or edit one (/connections/:id). */
export function ConnectionEdit() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<ConnectionDraft>(defaultDraft);
  const [load, setLoad] = useState<Load>(id ? { status: "loading" } : { status: "ready" });
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [test, setTest] = useState<TestState>({ status: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const image = useImageStatus(draft.pgVersion, null);

  useEffect(() => {
    if (!id) {
      setDraft(defaultDraft());
      setLoad({ status: "ready" });
      return;
    }
    setLoad({ status: "loading" });
    getConnection(id).then((c) => {
      if (!c) return setLoad({ status: "missing" });
      const { lastBackup: _b, lastRestore: _r, createdAt: _c, updatedAt: _u, ...rest } = c;
      // Fields added since it was saved get their defaults.
      setDraft({ ...defaultDraft(), ...rest });
      setLoad({ status: "ready" });
    });
  }, [id]);

  const form: ConnectionForm = connectionFields({ ...draft, savePasswords: true });
  const patch = (p: Partial<ConnectionDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setTest({ status: "idle" });
    setSaveError(null);
  };

  const errors = useMemo(() => {
    const e: Errors<ConnectionForm> & { name?: string } = validateConnection(form);
    // Without saving passwords, the SSH password is asked for at each run.
    if (!draft.savePasswords) delete e.sshSecret;
    if (!draft.name.trim()) e.name = "Required";
    return e;
  }, [draft]);
  const isValid = Object.keys(errors).length === 0;
  const errorFor = (k: string) => (attempted || touched.has(k) ? errors[k as Key] : undefined);
  const touch = (k: string) => setTouched((t) => new Set(t).add(k));
  const fieldProps = { form, patch: patch as (p: Partial<ConnectionForm>) => void, errorFor, touch };

  async function runTest() {
    setAttempted(true);
    const e = validateConnection(form);
    if (Object.keys(e).length) return;
    setTest({ status: "testing" });
    try {
      setTest({ status: "ok", result: await testConnection(toTarget(form), form.password) });
    } catch (err) {
      setTest({ status: "failed", error: String(err) });
    }
  }

  async function save() {
    setAttempted(true);
    if (!isValid || saving) return;
    setSaving(true);
    try {
      await saveConnection({ ...draft, name: draft.name.trim() });
      navigate("/connections");
    } catch (err) {
      setSaveError(String(err));
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!id) return;
    try {
      await deleteConnection(id);
      navigate("/connections");
    } catch (err) {
      setSaveError(String(err));
    }
  }

  const editing = !!id;
  const title = editing ? "Edit connection" : "New connection";

  if (load.status === "missing") {
    return (
      <>
        <PageTitle crumb="Connections / edit" title="Connection not found" caption="It may have been deleted." />
        <Link className="btn" to="/connections">← Connections</Link>
      </>
    );
  }
  if (load.status === "loading") return <span className="comment">// loading…</span>;

  const status = testStatus(test, attempted && !isValid);
  const secretNote = draft.savePasswords
    ? "// saved on this device with the connection (not encrypted yet)"
    : "// not saved: asked for at each backup / restore";

  return (
    <form
      className={styles.page}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <PageTitle
        crumb={`Connections / ${editing ? "edit" : "new connection"}`}
        title={title}
        caption="Register a Postgres server and, if needed, the SSH server used to reach it."
      />

      <section className={`card ${styles.section}`} aria-label="Identity">
        <span className="lbl">00 · Identity</span>
        <div className={styles.identity}>
          <TextField
            label="Connection name"
            placeholder="Production"
            value={draft.name}
            onChange={(e) => patch({ name: e.target.value })}
            onBlur={() => touch("name")}
            error={attempted || touched.has("name") ? errors.name : undefined}
          />
          <FieldGroup label="Color">
            <ColorTags value={draft.color} onChange={(i) => patch({ color: i })} />
          </FieldGroup>
          <SelectField label="Tag" value={draft.environment} onChange={(e) => patch({ environment: e.target.value as Environment })}>
            {environments.map((e) => (
              <option key={e.value} value={e.value}>{e.value.toUpperCase()}</option>
            ))}
          </SelectField>
        </div>
      </section>

      <div className={styles.columns}>
        <section className={`card ${styles.section}`} aria-label="Postgres">
          <span className="lbl">01 · Postgres</span>
          <DatabaseFields {...fieldProps} image={image} />
          <label className="check">
            <input type="checkbox" checked={draft.savePasswords} onChange={(e) => patch({ savePasswords: e.target.checked })} />
            Save the passwords on this device
          </label>
          <span className="comment">
            {draft.savePasswords
              ? "// stored in this app's settings folder, readable only by your user, not encrypted yet"
              : "// off: you type the database and SSH passwords at each run"}
          </span>
        </section>

        <section className={`card ${styles.section}`} aria-label="SSH tunnel">
          <SshFields {...fieldProps} title={<span className="lbl">02 · SSH tunnel</span>} secretNote={secretNote} />
          {!draft.useSsh && (
            <span className="comment">
              // direct connection: the Postgres host is reached from this computer.
              <br />
              // turn this on when the database is only reachable from a bastion.
            </span>
          )}
        </section>
      </div>

      {test.status === "failed" && <pre className={styles.error}>{test.error}</pre>}
      {saveError && <pre className={styles.error}>{saveError}</pre>}

      <div className={styles.footer}>
        <Link className="btn" to="/connections">Cancel</Link>
        {editing &&
          (confirmDelete ? (
            <>
              <button type="button" className={`btn ${styles.danger}`} onClick={() => void remove()}>Delete for good</button>
              <button type="button" className="link-btn" onClick={() => setConfirmDelete(false)}>keep it</button>
            </>
          ) : (
            <button type="button" className="link-btn danger" onClick={() => setConfirmDelete(true)}>delete</button>
          ))}
        <span className={styles.grow} />
        <span className={`mono ${styles.status} ${styles[status.tone]}`}>
          {status.tone === "ok" ? "✓ " : status.tone === "bad" ? "✗ " : "○ "}
          {status.text.toLowerCase()}
        </span>
        <button type="button" className="btn" onClick={() => void runTest()} disabled={test.status === "testing"}>
          {test.status === "testing" ? "Testing…" : "Test connection"}
        </button>
        <button type="submit" className="btn primary" disabled={saving}>
          {saving ? "Saving…" : "Save connection →"}
        </button>
      </div>
    </form>
  );
}
