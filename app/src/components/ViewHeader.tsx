import { setLayout, useLayout } from "../lib/layout";
import { Switch } from "./form/controls";
import styles from "./ViewHeader.module.css";

/** Title of the backup / restore card, with the step-by-step switch. */
export function ViewHeader({ title, subtitle }: { title: string; subtitle: string }) {
  const layout = useLayout();
  return (
    <div className={styles.head}>
      <div className={styles.titles}>
        <h1>{title}</h1>
        <span className="muted">{subtitle}</span>
      </div>
      <Switch
        label="Step by step"
        checked={layout === "steps"}
        onChange={(on) => setLayout(on ? "steps" : "single")}
      />
    </div>
  );
}
