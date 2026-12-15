import { setLayout, useLayout } from "../lib/layout";
import { PageTitle } from "./PageTitle";
import { Switch } from "./form/controls";
import styles from "./ViewHeader.module.css";

/** Title of the backup / restore pages, with progress and the step-by-step switch. */
export function ViewHeader({
  crumb,
  title,
  subtitle,
  step,
  steps,
}: {
  crumb: string;
  title: string;
  subtitle: string;
  /** In the step layout: the current step (0-based) and how many there are. */
  step?: number;
  steps?: number;
}) {
  const layout = useLayout();
  return (
    <PageTitle crumb={crumb} title={title} caption={subtitle}>
      {step != null && steps != null && (
        <span className={`mono ${styles.progress}`}>
          progress <span className={styles.bar}>[{"#".repeat(step + 1)}{".".repeat(steps - step - 1)}]</span> {step + 1}/{steps}
        </span>
      )}
      <span className={styles.switch}>
        <Switch label="Step by step" checked={layout === "steps"} onChange={(on) => setLayout(on ? "steps" : "single")} />
      </span>
    </PageTitle>
  );
}
