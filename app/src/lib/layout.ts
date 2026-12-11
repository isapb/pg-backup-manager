// Step-by-step or single view for the backup and restore pages: one choice
// for both, remembered between runs. Step by step is the default.
import { useSyncExternalStore } from "react";

export type Layout = "steps" | "single";

const KEY = "layout";
const listeners = new Set<() => void>();

function read(): Layout {
  return localStorage.getItem(KEY) === "single" ? "single" : "steps";
}

export function setLayout(l: Layout) {
  localStorage.setItem(KEY, l);
  listeners.forEach((fn) => fn());
}

export function useLayout(): Layout {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, read);
}
