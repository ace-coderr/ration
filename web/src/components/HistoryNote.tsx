import type { HistoryStatus } from "@/state/data";

/** Says how fresh the history on screen is. Silent when it is up to date. */
export function HistoryNote({ history }: { history: HistoryStatus }) {
  if (history.current && !history.failed.length) return null;
  const upTo = history.upTo
    ? new Date(history.upTo * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;
  return (
    <p className="helper" role="status" style={{ margin: "0 0 10px" }}>
      {history.failed.length
        ? `Couldn't read the newest blocks on ${history.failed.join(" and ")}. Trying again.`
        : "Reading the newest blocks…"}
      {upTo ? ` The history shown is complete up to ${upTo}.` : ""}
    </p>
  );
}
