import { type ReactNode, useState } from "react";

import styles from "./Stepper.module.css";

/** Layout classes for step bodies: body, stack, summaryGrid. */
export { styles as stepStyles };

export type StepState = "done" | "current" | "todo" | "error";

export type StepDef = { title: string; hint: string };

/** Where each page's steps were left, so coming back resumes there. */
const positions = new Map<string, { step: number; reached: number }>();

/**
 * Step navigation: Next validates the current step's fields; earlier steps
 * and the next valid one can be jumped to.
 */
export function useSteps<F>({
  id,
  fields,
  errors,
  touch,
  running,
  openLast,
}: {
  /** Remembers the position per page. */
  id: string;
  /** The fields each step owns; the last step usually owns none. */
  fields: (keyof F)[][];
  errors: Partial<Record<keyof F, string>>;
  touch: (...keys: (keyof F)[]) => void;
  /** Locks navigation while a job runs. */
  running: boolean;
  /** Start on the last step (a job is showing there). */
  openLast: boolean;
}) {
  const last = fields.length - 1;
  const [pos, setPos] = useState(() => (openLast ? { step: last, reached: last } : (positions.get(id) ?? { step: 0, reached: 0 })));
  const valid = (i: number) => fields[i].every((k) => !errors[k]);

  const go = (step: number) => {
    const next = { step, reached: Math.max(pos.reached, step) };
    positions.set(id, next);
    setPos(next);
  };

  return {
    step: pos.step,
    last,
    go,
    next: () => {
      touch(...fields[pos.step]);
      if (valid(pos.step)) go(pos.step + 1);
    },
    back: pos.step > 0 && !running ? () => go(pos.step - 1) : undefined,
    reachable: (i: number) => !running && i <= pos.reached + 1 && fields.slice(0, i).every((_, j) => valid(j)),
    // Visited steps show done, or error if something there became invalid.
    states: fields.map((_, i): StepState => (i > pos.reached ? "todo" : valid(i) ? "done" : "error")),
  };
}

/**
 * The step bar of the step-by-step layout. Steps that can be reached
 * (done ones, and the next one when the current is valid) are buttons.
 */
export function StepBar({
  steps,
  current,
  states,
  reachable,
  onSelect,
}: {
  steps: StepDef[];
  current: number;
  states: StepState[];
  reachable: (i: number) => boolean;
  onSelect: (i: number) => void;
}) {
  return (
    <ol className={styles.bar} aria-label="Steps">
      {steps.map((s, i) => {
        const state = i === current ? "current" : states[i];
        return (
          <li key={s.title} className={`${styles.step} ${styles[state]}`}>
            <button
              type="button"
              disabled={i === current || !reachable(i)}
              onClick={() => onSelect(i)}
              aria-current={i === current ? "step" : undefined}
            >
              <span className={`slab ${styles.badge}`} aria-hidden="true">
                {state === "done" ? "✓" : state === "error" ? "!" : String(i + 1).padStart(2, "0")}
              </span>
              <span className={styles.text}>
                <span className={styles.title}>{s.title}</span>
                <span className={styles.hint}>{s.hint}</span>
              </span>
            </button>
            {i < steps.length - 1 && <span className={styles.line} aria-hidden="true" />}
          </li>
        );
      })}
    </ol>
  );
}

/** Back / Next under a step; the last step brings its own action instead of Next. */
export function StepNav({
  onBack,
  onNext,
  nextLabel = "Next",
  children,
}: {
  onBack?: () => void;
  onNext?: () => void;
  nextLabel?: string;
  children?: ReactNode;
}) {
  return (
    <div className={styles.nav}>
      {onBack ? (
        <button type="button" className="btn" onClick={onBack}>
← Back
        </button>
      ) : (
        <span />
      )}
      <div className={styles.navEnd}>
        {children}
        {onNext && (
          <button type="button" className="btn primary" onClick={onNext}>
{nextLabel} →
          </button>
        )}
      </div>
    </div>
  );
}

/** One group in a summary step, with a link back to the step that sets it. */
export function SummaryGroup({ title, onEdit, rows }: { title: string; onEdit: () => void; rows: [string, ReactNode][] }) {
  return (
    <section className={styles.group}>
      <div className={styles.groupHead}>
        <span className="lbl">{title}</span>
        <button type="button" className="link-btn" onClick={onEdit}>edit →</button>
      </div>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
