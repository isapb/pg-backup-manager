// Whether the postgres:<version> client image is already downloaded, so the
// page can say a first run will pull it.
import { useEffect, useState } from "react";

import { imageStatus } from "./api";
import { isImageTag } from "./connection";

export type ImageStatus =
  | { status: "checking"; image: string }
  | { status: "present"; image: string }
  | { status: "missing"; image: string }
  /** Docker not running, or not installed. */
  | { status: "unknown"; image: string; error: string }
  /** Not a valid tag yet (a custom version being typed). */
  | { status: "invalid"; image: string };

/** `recheck`: any value that changes when the answer may have (e.g. a job finished). */
export function useImageStatus(pgVersion: string, recheck: unknown): ImageStatus {
  const tag = pgVersion.trim();
  const image = `postgres:${tag}`;
  const [state, setState] = useState<ImageStatus>({ status: "checking", image });

  useEffect(() => {
    if (!isImageTag(tag)) {
      setState({ status: "invalid", image });
      return;
    }
    let live = true;
    setState({ status: "checking", image });
    // Debounced: a custom version is checked once typing pauses.
    const t = setTimeout(() => {
      imageStatus(tag)
        .then((present) => live && setState({ status: present ? "present" : "missing", image }))
        .catch((e) => live && setState({ status: "unknown", image, error: String(e) }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [tag, image, recheck]);

  return state;
}
