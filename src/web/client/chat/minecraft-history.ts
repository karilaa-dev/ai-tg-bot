import { useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Activity } from "../../../minecraft/types.js";

// A previous worker logged both the question and a paraphrase at the end
// of the same turn. Keep the actual question and the turn's tool details.
// A fresh owner message, another task or a deliverable breaks the pair.
export function questionHistory(rows: Activity[], pending: { task: string; items: { title: string }[] }[]) {
  const result: Activity[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind !== "bot" || !row.task) {
      result.push(row);
      continue;
    }
    const next = rows[i + 1];
    const last = next?.toolActivity?.calls.at(-1);
    const echo = next?.kind === "bot" && !next.task && !next.files?.length && !next.openui && !next.action
      && last?.name === "mc_ask" && last.status === "succeeded";
    if (echo) i++;
    if (pending.some(q => q.task === row.task && q.items[0]?.title === row.text)) continue;
    result.push(echo ? { ...row, toolActivity: next.toolActivity, durationMs: next.durationMs } : row);
  }
  return result;
}

// The API returns a sliding window. Preserve the rows just pushed out of
// that window while reading earlier messages or waiting on another page.
export function useActivityScrollback(
  latest: Activity[], following: RefObject<boolean>, loading: boolean,
  setOlder: Dispatch<SetStateAction<Activity[]>>, setEnd: Dispatch<SetStateAction<boolean>>,
) {
  const previous = useRef<Activity[]>([]);
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = latest;
    if (!last.length || !latest.length || latest[0].id <= last[0].id) return;
    const overlap = last.findIndex(row => row.id === latest[0].id);
    if (overlap < 0 || (following.current && !loading)) {
      setOlder([]);
      setEnd(false);
    } else {
      setOlder(rows => [...rows, ...last.slice(0, overlap)]);
    }
  }, [latest, loading, following, setOlder, setEnd]);
}
