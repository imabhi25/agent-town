import { useState } from "react";

type Output = {
  key: string;
  name: string;
  output: { text: string; source?: string; fallback_reason?: string; used_backup?: boolean };
};
type Goal = { id: string; status: string; result?: { tasks?: Output[] } };

// A Gemini plan can still have demo tasks if the daily budget runs out mid-goal.
// Only show known codes. Older servers and previously stored goals may omit them.
export function planSummary(source: unknown, reason: unknown, backup?: unknown): string {
  if (source === "gemini") {
    return backup === true ? "Gemini planned this goal using the backup model." : "Gemini planned this goal.";
  }
  if (source !== "mock" && source !== "fallback") return "";
  switch (reason) {
    case "disabled": return "Demo plan · Gemini is switched off.";
    case "not_configured": return "Demo plan · Gemini isn’t configured.";
    case "daily_cap": return "Demo plan · The daily Gemini limit resets at 00:00 UTC.";
    case "rate_limited": return "Demo plan · Gemini rate limit reached.";
    case "timeout": return "Demo plan · Gemini timed out.";
    case "high_demand": return "Demo plan · Gemini reported high demand.";
    case "unavailable": return "Demo plan · Gemini was unavailable.";
    case "invalid_plan": return "Demo plan · Gemini returned an invalid plan.";
    default: return "This goal uses a demo plan.";
  }
}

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
          <div className="result-heading">
            <strong>{t.name}</strong>
            {t.output.source === "gemini" && (
              <span className="result-source real">
                {t.output.used_backup === true ? "Gemini · backup" : "Gemini"}
              </span>
            )}
            {t.output.source === "mock" && (
              <span className="result-source">
                {t.output.fallback_reason === "daily_cap" ? "Demo · daily limit" : "Demo"}
              </span>
            )}
          </div>
          <p>{t.output.text}</p>
        </div>
      ))}
    </details>
  );
}
