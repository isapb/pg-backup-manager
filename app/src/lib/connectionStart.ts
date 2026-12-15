// Which step to open when a backup / restore is started from a saved connection.
import type { SavedConnection } from "./connections";

/**
 * 0 (SSH tunnel) when the SSH password must be typed, 1 (database / target)
 * when the database password must be, else 2 (backup options / backup file).
 */
export function startStep(c: SavedConnection): number {
  if (c.savePasswords) return 2;
  if (c.source !== "container" && c.useSsh && c.sshAuth === "password") return 0;
  return c.source === "container" ? 2 : 1;
}
