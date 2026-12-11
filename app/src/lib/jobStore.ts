// State of a backup or restore job, kept outside React so it survives
// switching pages while the job runs in the background.
import { useSyncExternalStore } from "react";

import { type EngineEvent, type JobEvent, type Phase, cancelJob } from "./api";

export type JobStatus = "running" | "finished" | "failed" | "cancelled";

export type LogLine = { level: "info" | "warn" | "debug"; message: string };

export type JobState<R> = {
  id: number | null;
  status: JobStatus;
  phase: Phase | null;
  bytes: number;
  total: number | null;
  item: string | null;
  logs: LogLine[];
  startedAt: number;
  endedAt: number | null;
  result: R | null;
  error: string | null;
};

export type JobStore<R> = {
  get: () => JobState<R> | null;
  subscribe: (fn: () => void) => () => void;
  start: (launch: (onEvent: (e: JobEvent<R>) => void) => Promise<number>) => Promise<void>;
  cancel: () => Promise<void>;
  clear: () => void;
};

export function createJobStore<R>(): JobStore<R> {
  let state: JobState<R> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: JobState<R> | null) => {
    state = next;
    listeners.forEach((l) => l());
  };
  const update = (patch: Partial<JobState<R>>) => state && set({ ...state, ...patch });

  function apply(e: EngineEvent) {
    if (!state) return;
    switch (e.type) {
      case "phase":
        return update({ phase: e.phase });
      case "progress":
        return update({ bytes: e.bytes, total: e.total, item: e.item ?? state.item });
      case "log":
        if (e.level === "debug") return;
        return update({ logs: [...state.logs, { level: e.level, message: e.message }].slice(-50) });
    }
  }

  function onEvent(e: JobEvent<R>) {
    if (e.kind === "update") return apply(e.event);
    const ended = { endedAt: Date.now() };
    if (e.kind === "finished") update({ ...ended, status: "finished", result: e.result });
    else if (e.kind === "failed") update({ ...ended, status: "failed", error: e.error });
    else update({ ...ended, status: "cancelled" });
  }

  return {
    get: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async start(launch) {
      set({
        id: null, status: "running", phase: null, bytes: 0, total: null, item: null,
        logs: [], startedAt: Date.now(), endedAt: null, result: null, error: null,
      });
      try {
        const id = await launch(onEvent);
        update({ id });
      } catch (e) {
        update({ status: "failed", error: String(e), endedAt: Date.now() });
      }
    },
    async cancel() {
      if (state?.id != null && state.status === "running") await cancelJob(state.id);
    },
    clear: () => set(null),
  };
}

export function useJob<R>(store: JobStore<R>) {
  return useSyncExternalStore(store.subscribe, store.get);
}
