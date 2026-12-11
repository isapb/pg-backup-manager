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
  { color: "#8a93a3", name: "Gray" },
  { color: "#3a6fd8", name: "Blue" },
  { color: "#c9a063", name: "Ochre" },
  { color: "#3f9c5a", name: "Green" },
  { color: "#c0392b", name: "Red" },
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

/** A text input with a visually hidden label and an inline error. */
export function TextField({
  label,
  error,
  mono = false,
  ...input
}: { label: string; error?: string; mono?: boolean } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className={styles.field}>
      <span className="visually-hidden">{label}</span>
      <input
        className={`f ${mono ? "mono" : ""}`}
        placeholder={label}
        aria-invalid={error ? true : undefined}
        {...input}
      />
      {error && <span className={styles.error}>{label}: {error}</span>}
    </label>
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
    <div className={styles.field}>
      <div className={styles.pathField}>
        <TextField label={label} mono value={value} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="btn" onClick={browse}>Browse…</button>
      </div>
      {error && <span className={styles.error}>{label}: {error}</span>}
    </div>
  );
}
