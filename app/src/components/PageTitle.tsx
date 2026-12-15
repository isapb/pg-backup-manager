import type { ReactNode } from "react";

import styles from "./PageTitle.module.css";

/** Breadcrumb label, slab title and a caption; actions on the right. */
export function PageTitle({
  crumb,
  title,
  caption,
  children,
}: {
  crumb: string;
  title: string;
  caption?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className={styles.head}>
      <div className={styles.titles}>
        <span className="lbl">{crumb}</span>
        <h1>{title}</h1>
        {caption && <span className={styles.caption}>{caption}</span>}
      </div>
      {children && <div className={styles.actions}>{children}</div>}
    </header>
  );
}
