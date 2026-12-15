import { type ReactNode, useEffect } from "react";

import { DatabaseFields, SshFields } from "../components/ConnectionFields";
import { type StepDef, StepBar, StepNav, SummaryGroup, stepStyles, useSteps } from "../components/Stepper";
import { ViewHeader } from "../components/ViewHeader";
import { formatBytes } from "../lib/format";
import { type RestoreForm, baseName, kindLabel } from "../lib/restoreForm";
import type { RestoreState } from "../lib/useRestore";
import {
  DumpPicker,
  EnvironmentPicker,
  RESTORE_SUBTITLE,
  RESTORE_TITLE,
  RestoreConnectionPicker,
  RestoreOptionFields,
  RestoreOutcome,
  RestorePanel,
  TargetDatabase,
  WarnIcon,
} from "./Restore";
import styles from "./Restore.module.css";

const STEPS: StepDef[] = [
  { title: "SSH tunnel", hint: "bastion or direct" },
  { title: "Target", hint: "version · server · database" },
  { title: "Backup file", hint: "file · options" },
  { title: "Review", hint: "check and restore" },
];

/** The fields each step owns, to validate before moving on. */
const STEP_FIELDS: (keyof RestoreForm)[][] = [
  ["sshHost", "sshPort", "sshUser", "sshKey", "sshSecret"],
  ["pgVersion", "container", "dbHost", "dbPort", "dbUser", "password", "dbName"],
  ["file"],
  [],
];
const REVIEW = STEPS.length - 1;

export function RestoreSteps({ r, jump }: { r: RestoreState; jump: { step: number } | null }) {
  const { form, running } = r;
  const s = useSteps({ id: "restore", fields: STEP_FIELDS, errors: r.errors, touch: r.touch, running, openLast: !!r.job });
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
      }}
      noValidate
    >
      <ViewHeader crumb="Backups / restore" title={RESTORE_TITLE} subtitle={RESTORE_SUBTITLE} step={step} steps={STEPS.length} />
      <StepBar steps={STEPS} current={step} states={s.states} reachable={s.reachable} onSelect={s.go} />

      <div className={stepStyles.body} key={step}>
        {step === 0 && (
          <fieldset className={`${stepStyles.stack} ${styles.plain}`} disabled={running}>
            <RestoreConnectionPicker r={r} />
            <SshFields form={form} patch={r.patch} errorFor={r.errorFor} touch={r.touch} large />
            {!form.useSsh && <span className="comment">// direct connection: the database host is reached from this computer</span>}
          </fieldset>
        )}

        {step === 1 && (
          <div className={styles.columns}>
            <fieldset className={styles.section} disabled={running} aria-label="Target server">
              <span className="lbl">Where to restore</span>
              <DatabaseFields form={form} patch={r.patch} errorFor={r.errorFor} touch={r.touch} showDbName={false} image={r.image} />
            </fieldset>
            <fieldset className={styles.section} disabled={running} aria-label="Target database">
              <span className="lbl">Environment</span>
              <EnvironmentPicker r={r} />
              <span className={`lbl ${styles.spaced}`}>Target database</span>
              <TargetDatabase r={r} />
              <span className="comment">// picking a backup in the next step suggests its database name, unless you typed one here</span>
            </fieldset>
          </div>
        )}

        {step === 2 && (
          <div className={styles.columns}>
            <fieldset className={styles.section} disabled={running} aria-label="Backup file">
              <span className="lbl">Backup file</span>
              <DumpPicker r={r} tall />
            </fieldset>
            <fieldset className={styles.section} disabled={running} aria-label="Restore options">
              <span className="lbl">Options</span>
              <RestoreOptionFields r={r} />
            </fieldset>
          </div>
        )}

        {step === REVIEW && (
          <div className={styles.columns}>
            <fieldset className={`${stepStyles.summaryGrid} ${styles.plain} ${styles.reviewGroups}`} disabled={running}>
              <Review r={r} onEdit={s.go} />
            </fieldset>
            <RestorePanel r={r} label="Restore" startLabel={r.image.status === "missing" ? "Pull Postgres image and restore" : "Start restore"} />
          </div>
        )}
      </div>

      {step === REVIEW && <RestoreOutcome r={r} />}
      <StepNav onBack={s.back} onNext={step < REVIEW ? s.next : undefined} />
    </form>
  );
}

function Review({ r, onEdit }: { r: RestoreState; onEdit: (step: number) => void }) {
  const f = r.form;
  const mono = (s: string) => <span className="mono">{s}</span>;
  const yesNo = (v: boolean) => (v ? "Yes" : "No");

  const ssh: [string, ReactNode][] = f.useSsh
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

  const target: [string, ReactNode][] = [
    ["Environment", <span className={styles.envTag}><span className={styles.swatch} style={{ background: r.env.color }} />{r.env.label}</span>],
    ["Server", f.source === "container" ? mono(`container ${f.container}`) : mono(`${f.dbHost}:${f.dbPort}`)],
    ["Database", mono(f.dbName.trim())],
    ["User", f.dbUser.trim() ? mono(f.dbUser.trim()) : "From the container (POSTGRES_USER)"],
    ["Client", mono(`postgres:${f.pgVersion.trim()}`)],
  ];

  const file: [string, ReactNode][] = r.chosen
    ? [
        ["File", mono(baseName(r.chosen.path))],
        ["Format", `${kindLabel[r.chosen.kind]}${r.chosen.gzipped ? " (gzip)" : ""} · ${formatBytes(r.chosen.bytes)}`],
      ]
    : [["File", "None chosen"]];
  const opts: [string, ReactNode][] = [
    ["Drop objects first", r.rules.clean ? yesNo(f.clean) : "Not for plain SQL"],
    ["Create if missing", yesNo(f.createDb)],
    ["Single transaction", yesNo(f.singleTransaction)],
    ["Skip ownership", r.rules.noOwner ? yesNo(f.noOwner) : "Not for plain SQL"],
    ["Parallel jobs", String(r.jobs)],
  ];

  return (
    <>
      {r.isProd && (
        <div className={`${styles.prodWarning} ${styles.wide}`} role="note">
          <WarnIcon />
          Production target: you'll be asked to type the database name before it runs.
        </div>
      )}
      <SummaryGroup title="01 · SSH tunnel" onEdit={() => onEdit(0)} rows={ssh} />
      <SummaryGroup title="02 · Target" onEdit={() => onEdit(1)} rows={target} />
      <SummaryGroup title="03 · Backup file" onEdit={() => onEdit(2)} rows={file} />
      <SummaryGroup title="03 · Options" onEdit={() => onEdit(2)} rows={opts} />
    </>
  );
}
