import type { InputHTMLAttributes, ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";

import styles from "./controls.module.css";

/** A row of mutually exclusive buttons (radio group). */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  loose = false,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  loose?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`${styles.segmented} ${loose ? styles.loose : ""}`}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={styles.segment}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`${styles.switchRow} ${disabled ? styles.disabled : ""}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={styles.track}
        onClick={() => onChange(!checked)}
      >
        <span className={styles.knob} />
      </button>
      {label}
    </label>
  );
}

export const tagColors = [
  { color: "#6f7a8d", name: "Gray" },
  { color: "#3b8cff", name: "Blue" },
  { color: "#f5c451", name: "Yellow" },
  { color: "#8ad36b", name: "Green" },
  { color: "#ff6b6b", name: "Red" },
];

export function ColorTags({ value, onChange }: { value: number; onChange: (i: number) => void }) {
  return (
    <div role="radiogroup" aria-label="Colour tag" className={styles.tags}>
      {tagColors.map((t, i) => (
        <button
          key={t.name}
          type="button"
          role="radio"
          aria-checked={value === i}
          aria-label={`${t.name} colour tag`}
          className={styles.tag}
          style={{ background: t.color }}
          onClick={() => onChange(i)}
        />
      ))}
    </div>
  );
}

/** A text input with its label above and an inline error. */
export function TextField({
  label,
  error,
  mono: _mono,
  hideLabel = false,
  ...input
}: { label: string; error?: string; mono?: boolean; hideLabel?: boolean } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className={styles.field}>
      <span className={hideLabel ? "visually-hidden" : "fl"}>{label}</span>
      <input className="f" aria-invalid={error ? true : undefined} {...input} />
      {error && <span className={styles.error}>{error}</span>}
    </label>
  );
}

/** A <select> with its label above. */
export function SelectField({
  label,
  children,
  ...select
}: { label: string; children: ReactNode } & React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <label className={styles.field}>
      <span className="fl">{label}</span>
      <select className="f" {...select}>
        {children}
      </select>
    </label>
  );
}

/** A label above any control (radio groups, colour tags). */
export function FieldGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.field}>
      <span className="fl">{label}</span>
      {children}
    </div>
  );
}

/** A path input with a Browse… button that opens the native file or folder picker. */
export function PathField({
  label,
  value,
  onChange,
  directory = false,
  error,
  filters,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  directory?: boolean;
  error?: string;
  /** File type filters for the picker, e.g. [{ name: "Keys", extensions: ["pem"] }]. */
  filters?: { name: string; extensions: string[] }[];
}) {
  async function browse() {
    const picked = await open({ directory, multiple: false, title: label, defaultPath: value || undefined, filters });
    if (typeof picked === "string") onChange(picked);
  }
  return (
    <label className={styles.field}>
      <span className="fl">{label}</span>
      <span className={styles.pathField}>
        <input className="f" value={value} aria-invalid={error ? true : undefined} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="btn" onClick={browse}>Browse…</button>
      </span>
      {error && <span className={styles.error}>{error}</span>}
    </label>
  );
}
