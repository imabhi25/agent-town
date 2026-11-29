// Clean, number-free agent personas and district names used across 3D/2D views, feed, and Blueprint.
export const AGENT_PERSONAS = [
  "Researcher",
  "Architect",
  "Builder",
  "Designer",
  "Tester",
  "Reviewer",
  "Scout",
  "Ops",
] as const;

export const DISTRICT_NAMES = [
  "Discovery",
  "Architecture",
  "Construction",
  "Verification",
  "Launch",
  "Operations",
] as const;

function hashIndex(text: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h % mod;
}

/** Deterministic, number-free persona name for any internal worker ID (e.g. "worker-1" -> "Researcher"). */
export function workerPersona(id: string): string {
  const clean = id.trim();
  if (!clean) return "Builder";
  const m = clean.match(/(\d+)$/);
  if (m) {
    const idx = Math.max(0, Number.parseInt(m[1], 10) - 1);
    return AGENT_PERSONAS[idx % AGENT_PERSONAS.length];
  }
  return AGENT_PERSONAS[hashIndex(clean, AGENT_PERSONAS.length)];
}

/** Prefer a task's explicit role when present; otherwise use the worker's deterministic persona. */
export function agentLabel(workerId: string, taskRole?: string | null): string {
  if (typeof taskRole === "string") {
    const cleaned = taskRole.trim().replace(/\s+/g, " ");
    if (cleaned) return cleaned;
  }
  return workerPersona(workerId);
}

/** Clean thematic name for a DAG stage district (1-based). */
export function districtTitle(zone: number): string {
  const idx = Math.max(0, zone - 1);
  return DISTRICT_NAMES[idx % DISTRICT_NAMES.length];
}
