import { useEffect } from "react";

import { DatabaseFields, SshFields } from "../components/ConnectionFields";
import { type StepDef, StepBar, StepNav, SummaryGroup, stepStyles, useSteps } from "../components/Stepper";
import { ViewHeader } from "../components/ViewHeader";
import { type BackupForm, formats, previewFileName, scopes } from "../lib/backupForm";
import { baseName } from "../lib/restoreForm";
import type { BackupState } from "../lib/useBackup";
import {
  BACKUP_SUBTITLE,
  BACKUP_TITLE,
  BackupConnectionPicker,
  BackupJob,
  ConnectionMeta,
  Destination,
  DumpOptions,
  RunBackupButton,
  StatusDot,
  TestError,
} from "./NewBackup";
import styles from "./NewBackup.module.css";

const STEPS: StepDef[] = [
  { title: "SSH tunnel", hint: "bastion or direct" },
  { title: "Database", hint: "version · server · login" },
  { title: "Backup", hint: "folder · file · options" },
  { title: "Review", hint: "check and run" },
];

/** The fields each step owns, to validate before moving on. */
const STEP_FIELDS: (keyof BackupForm)[][] = [
  ["sshHost", "sshPort", "sshUser", "sshKey", "sshSecret"],
  ["pgVersion", "container", "dbHost", "dbPort", "dbUser", "password", "dbName"],
  ["outDir", "fileName"],
  [],
];
const REVIEW = STEPS.length - 1;

export function BackupSteps({ b, jump }: { b: BackupState; jump: { step: number } | null }) {
  const { form, running } = b;
  const s = useSteps({ id: "backup", fields: STEP_FIELDS, errors: b.errors, touch: b.touch, running, openLast: !!b.job });
  const { step } = s;

  // Filled from a saved connection: skip to the first step that needs typing.
  useEffect(() => {
    if (jump) s.go(jump.step);
  }, [jump]);

  return (
    <form
      className={styles.card}
      onSubmit={(e) => {
        e.preventDefault();
        if (step < REVIEW) s.next();
        else void b.runBackup();
      }}
      noValidate
    >
      <ViewHeader crumb="Backups / new backup" title={BACKUP_TITLE} subtitle={BACKUP_SUBTITLE} step={step} steps={STEPS.length} />
      <StepBar steps={STEPS} current={step} states={s.states} reachable={s.reachable} onSelect={s.go} />

      <fieldset className={stepStyles.body} disabled={running} key={step}>
        {step === 0 && (
          <div className={stepStyles.stack}>
            <BackupConnectionPicker b={b} />
            <SshFields form={form} patch={b.patch} errorFor={b.errorFor} touch={b.touch} large />
            {!form.useSsh && <span className="comment">// direct connection: the database host is reached from this computer</span>}
          </div>
        )}

        {step === 1 && (
          <div className={styles.columns}>
            <section className={styles.section} aria-label="Database">
              <span className="lbl">Database</span>
              <DatabaseFields form={form} patch={b.patch} errorFor={b.errorFor} touch={b.touch} image={b.image} />
            </section>
            <section className={`${styles.section} ${styles.narrowSection}`} aria-label="Connection details">
              <span className="lbl">Name this connection <span className="muted">(optional)</span></span>
              <ConnectionMeta b={b} />
            </section>
          </div>
        )}

        {step === 2 && (
          <div className={styles.columns}>
            <section className={styles.section} aria-label="Backup options">
              <span className="lbl">Backup options</span>
              <DumpOptions b={b} />
            </section>
            <section className={`${styles.section} ${styles.narrowSection}`} aria-label="Destination">
              <span className="lbl">Destination</span>
              <Destination b={b} />
            </section>
          </div>
        )}

        {step === REVIEW && <Review b={b} onEdit={s.go} />}
      </fieldset>

      {step === REVIEW && (
        <>
          <TestError b={b} />
          <BackupJob b={b} />
        </>
      )}

      <StepNav onBack={s.back} onNext={step < REVIEW ? s.next : undefined}>
        {step === REVIEW && (
          <>
            <StatusDot status={b.status} />
            <button type="button" className="btn" onClick={b.runTest} disabled={running || b.test.status === "testing"}>
              {b.test.status === "testing" ? "Testing…" : "Test connection"}
            </button>
            <RunBackupButton running={running} label={b.image.status === "missing" ? "Pull Postgres image and backup" : "Backup"} />
          </>
        )}
      </StepNav>
    </form>
  );
}

function Review({ b, onEdit }: { b: BackupState; onEdit: (step: number) => void }) {
  const f = b.form;
  const container = f.source === "container";
  const yesNo = (v: boolean) => (v ? "Yes" : "No");
  const mono = (s: string) => <span className="mono">{s}</span>;

  const ssh: [string, React.ReactNode][] = f.useSsh
    ? [
        ["SSH server", mono(`${f.sshUser.trim() || "(your user)"}@${f.sshHost.trim()}:${f.sshPort}`)],
        [
          "Login",
          f.sshAuth === "password"
            ? "Password"
            : `${f.sshKey.trim() ? baseName(f.sshKey.trim()) : "Default keys / ssh-agent"}${f.sshSecret ? " · with passphrase" : ""}`,
        ],
      ]
    : [["SSH tunnel", "No, direct connection"]];

  const db: [string, React.ReactNode][] = [
    ["Server", container ? mono(`container ${f.container}${f.dbPort ? `:${f.dbPort}` : ""}`) : mono(`${f.dbHost}:${f.dbPort}`)],
    ["Database", f.dbName.trim() ? mono(f.dbName.trim()) : "From the container (POSTGRES_DB)"],
    ["User", f.dbUser.trim() ? mono(f.dbUser.trim()) : "From the container (POSTGRES_USER)"],
    ["Client", mono(`postgres:${f.pgVersion.trim()}`)],
  ];
  if (f.name.trim()) db.unshift(["Name", `${f.name.trim()} · ${f.environment}`]);

  const fmt = formats.find((x) => x.value === f.format)!;
  const opts: [string, React.ReactNode][] = [
    ["Format", `${fmt.label} · ${fmt.hint}`],
    ["What", scopes.find((s) => s.value === f.scope)!.label],
  ];
  if (f.format === "c" || f.format === "d") opts.push(["Compression", `Level ${f.compression}`]);
  if (f.format === "d") opts.push(["Parallel jobs", String(f.jobs)]);
  if (f.format === "p") opts.push(["Gzip", yesNo(f.gzip)]);
  opts.push(["Ownership & grants", f.ownershipAndGrants ? "Included" : "Left out"]);
  opts.push(["Large objects", f.excludeLargeObjects ? "Left out" : "Included"]);

  return (
    <div className={stepStyles.summaryGrid}>
      <SummaryGroup title="01 · SSH tunnel" onEdit={() => onEdit(0)} rows={ssh} />
      <SummaryGroup title="02 · Database" onEdit={() => onEdit(1)} rows={db} />
      <SummaryGroup title="03 · Backup options" onEdit={() => onEdit(2)} rows={opts} />
      <SummaryGroup
        title="03 · Destination"
        onEdit={() => onEdit(2)}
        rows={[
          ["Folder", mono(f.outDir)],
          ["File name", mono(previewFileName(f))],
        ]}
      />
    </div>
  );
}
