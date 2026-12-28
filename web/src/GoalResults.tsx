import { useState } from "react";

type Output = { key: string; name: string; output: { text: string } };
type Goal = { id: string; status: string; result?: { tasks?: Output[] } };

/** Task output can be large. Fetch it only when the visitor opens their completed goal. */
export function GoalResults({ id, load }: { id: string; load: (id: string) => Promise<Goal> }) {
  const [tasks, setTasks] = useState<Output[]>();
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const fetchResults = async () => {
    if (tasks || status === "loading") return;
    setStatus("loading");
    try {
      const goal = await load(id);
      const rows = goal.result?.tasks;
      if (goal.id !== id || goal.status !== "succeeded" || !Array.isArray(rows) || !rows.length ||
          !rows.every((t) => typeof t?.key === "string" && typeof t.name === "string" &&
            typeof t.output?.text === "string")) throw new Error("Missing results");
      setTasks(rows);
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  };
  return (
    <details className="task-results" onToggle={(e) => { if (e.currentTarget.open) void fetchResults(); }}>
      <summary>Task results</summary>
      {status === "loading" && <p role="status">Loading results…</p>}
      {status === "error" && (
        <p role="alert">Couldn’t load results. <button type="button" onClick={fetchResults}>Try again</button></p>
      )}
      {tasks?.map((t) => (
        <div key={t.key}>
          <strong>{t.name}</strong>
          <p>{t.output.text}</p>
        </div>
      ))}
    </details>
  );
}
