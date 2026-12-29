import { useState } from "react";

type Output = {
  key: string;
  name: string;
  output: { text: string; source?: string; fallback_reason?: string; used_backup?: boolean };
};
type Goal = {
  id: string;
  status: string;
  tasks?: { id: string; key: string; depends_on: string[] }[];
  result?: { tasks?: Output[] };
};

// The API sorts by key (t1, t10, t2…). The deliverable is the one task no other task
// depends on. Older goals without a single endpoint retain the ordinary list.
function finalOutput(graph: Goal["tasks"], rows: Output[]) {
  if (!Array.isArray(graph) || graph.length !== rows.length ||
      !graph.every(t => typeof t?.id === "string" && Array.isArray(t.depends_on))) return;
  const inputs = new Set(graph.flatMap(t => t.depends_on));
  const ends = graph.filter(t => !inputs.has(t.id));
  if (ends.length === 1) return rows.find(row => row.key === ends[0].key);
}

function Source({ output }: Pick<Output, "output">) {
  if (output.source === "gemini") return (
    <span className="result-source real">{output.used_backup === true ? "Gemini · backup" : "Gemini"}</span>
  );
  if (output.source === "mock") return (
    <span className="result-source">{output.fallback_reason === "daily_cap" ? "Demo · daily limit" : "Demo"}</span>
  );
  return null;
}

// Only recognize simple text emphasis. Model output never creates links, HTML or images.
// Leave code samples and very long outputs intact. Copy always uses the original text.
function Answer({ text }: { text: string }) {
  if (text.length > 20_000 || text.includes("`") || text.includes("~~~") ||
      (!text.includes("**") && !/^#{1,6} /m.test(text))) return <p>{text}</p>;
  return (
    <p>{text.split(/\r?\n/).map((line, i) => {
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      const parts = (heading?.[1] ?? line).split(/\*\*([^*\n]+)\*\*/g)
        .map((part, j) => j % 2 ? <b key={j}>{part}</b> : part);
      return (
        <span key={i}>
          {i > 0 && "\n"}
          {heading ? <span role="heading" aria-level={4}>{parts}</span> : parts}
        </span>
      );
    })}</p>
  );
}

function FinalResult({ row }: { row: Output }) {
  const [notice, setNotice] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(row.output.text);
      setNotice("Copied");
    } catch {
      setNotice("Select the text above to copy it.");
    }
  };
  return (
    <div className="final-result">
      <div className="result-heading"><strong>Final result</strong><Source output={row.output} /></div>
      <span className="muted">{row.name}</span>
      <Answer text={row.output.text} />
      <div className="result-copy">
        <button type="button" onClick={copy}>Copy result</button>
        <span role="status">{notice}</span>
      </div>
    </div>
  );
}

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
  const [results, setResults] = useState<{ final?: Output; steps: Output[] }>();
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const fetchResults = async () => {
    if (results || status === "loading") return;
    setStatus("loading");
    try {
      const goal = await load(id);
      const rows = goal.result?.tasks;
      if (goal.id !== id || goal.status !== "succeeded" || !Array.isArray(rows) || !rows.length ||
          !rows.every((t) => typeof t?.key === "string" && typeof t.name === "string" &&
            typeof t.output?.text === "string")) throw new Error("Missing results");
      const final = finalOutput(goal.tasks, rows);
      setResults({ final, steps: rows.filter(row => row !== final) });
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
      {results?.final && <FinalResult row={results.final} />}
      {results?.steps.map((t) => results.final ? (
        <details key={t.key} className="result-step">
          <summary><strong>{t.name}</strong> <Source output={t.output} /></summary>
          <Answer text={t.output.text} />
        </details>
      ) : (
        <div key={t.key}>
          <div className="result-heading">
            <strong>{t.name}</strong>
            <Source output={t.output} />
          </div>
          <Answer text={t.output.text} />
        </div>
      ))}
    </details>
  );
}
