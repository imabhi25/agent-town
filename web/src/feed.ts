// The "What's happening" feed: the event stream told in plain English, so a first-time visitor can
// follow a crash and its recovery without knowing the engine. Pure (no React, no clock): a recorded
// trace and the live feed give the same lines, and every rule is unit tested in feed.test.ts.
//
// Noise is left out on purpose: job.progress, job.created, task.created, goal.started and
// task.succeeded (job.succeeded already says it) would bury the lines that matter.
import type { TownEvent } from "./types";

export type Tone = "info" | "good" | "warn" | "bad" | "crash" | "recover" | "ask";

export interface FeedLine {
  id: number; // the event id
  tone: Tone;
  text: string;
  atMs: number; // ms since the first event in the list, for the "+3.2s" stamp
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Fold the events (sorted, oldest first) into feed lines, oldest first. */
export function narrate(events: TownEvent[]): FeedLine[] {
  const taskName = new Map<string, string>(); // task_id -> name
  const jobLabel = new Map<string, string>(); // job_id -> what the job is, in words
  const busy = new Map<string, string>(); // worker -> job_id it is on
  let sawRate = false;
  const out: FeedLine[] = [];
  const t0 = events.length ? Date.parse(events[0].ts) : 0;

  const label = (jobId: string) => jobLabel.get(jobId) ?? "a mock job";
  const done = (worker: string) => busy.delete(worker);

  for (const e of events) {
    const p = e.payload ?? {};
    const worker = str(p.worker);
    const jobId = str(p.job_id);
    let tone: Tone = "info";
    let text = "";
    switch (e.type) {
      case "goal.created":
        if (jobId) jobLabel.set(jobId, "the planning job");
        text = "A new goal arrived. The planner is splitting it into tasks.";
        break;
      case "goal.planned": {
        const n = num(p.task_count);
        const by = str(p.source) === "gemini" ? "Gemini" : "The mock planner";
        text = `${by} planned ${n ?? "the"} task${n === 1 ? "" : "s"} as a dependency graph.`;
        break;
      }
      case "task.created":
        taskName.set(str(p.task_id), str(p.name) || "a task");
        break;
      case "task.queued": {
        const name = taskName.get(str(p.task_id)) ?? "A task";
        if (jobId) jobLabel.set(jobId, name);
        text = `${name} is queued on the Redis stream.`;
        break;
      }
      case "job.started":
        if (worker) busy.set(worker, jobId);
        text = `${worker || "A worker"} picked up ${label(jobId)}.`;
        break;
      case "job.succeeded":
        done(worker);
        tone = "good";
        text = `${worker || "A worker"} finished ${label(jobId)}.`;
        break;
      case "job.retry_scheduled": {
        done(worker);
        const attempt = num(p.attempt);
        const delay = num(p.delay);
        tone = "warn";
        const retry = ["Retry", attempt !== null ? String(attempt) : "", delay !== null ? `in ${delay.toFixed(1)}s` : ""];
        text = `${cap(label(jobId))} failed${p.error ? ` (${str(p.error)})` : ""}. ${retry.filter(Boolean).join(" ")} with backoff.`;
        break;
      }
      case "job.dead": {
        done(worker);
        const n = num(p.attempts);
        tone = "bad";
        text = `${cap(label(jobId))} gave up${n ? ` after ${n} attempts` : ""} and moved to the dead-letter queue.`;
        break;
      }
      case "job.replayed":
        tone = "recover";
        text = `${cap(label(jobId))} was replayed from the dead-letter queue.`;
        break;
      case "job.reconciled":
        tone = "recover";
        text = `The reconciler re-queued ${label(jobId)}.`;
        break;
      case "worker.started":
        text = `${worker || "A worker"} came online.`;
        break;
      case "worker.killed": {
        const job = busy.get(worker);
        done(worker);
        tone = "crash";
        text = job
          ? `${worker} was killed in the middle of ${label(job)}. Its message stays unacknowledged in Redis.`
          : `${worker || "A worker"} was killed.`;
        break;
      }
      case "job.recovered": {
        const prev = str(p.previous_worker) || "the dead worker";
        const next = str(p.new_worker) || "another worker";
        tone = "recover";
        text = `Lease expired: ${next} reclaimed ${label(jobId)} from ${prev} (XAUTOCLAIM).`;
        break;
      }
      case "task.awaiting_approval":
        tone = "ask";
        text = `${str(p.name) || taskName.get(str(p.task_id)) || "A task"} is waiting for a person to approve it.`;
        break;
      case "task.approved":
        tone = "good";
        text = `${taskName.get(str(p.task_id)) ?? "A task"} was approved.`;
        break;
      case "task.rejected":
        tone = "bad";
        text = `${taskName.get(str(p.task_id)) ?? "A task"} was rejected.`;
        break;
      case "task.failed":
      case "task.cancelled":
        tone = "bad";
        text = `${taskName.get(str(p.task_id)) ?? "A task"} ${e.type === "task.failed" ? "failed" : "was cancelled"}.`;
        break;
      case "chaos.flood": {
        const n = num(p.count);
        tone = "warn";
        text = `Flooded the queue with ${n ?? "some"} mock job${n === 1 ? "" : "s"}.`;
        break;
      }
      case "chaos.config": {
        const r = num(p.failure_rate);
        if (r === null || (!sawRate && r === 0)) {
          sawRate = true; // the default 0% at the start is not news
          break;
        }
        sawRate = true;
        tone = r > 0 ? "warn" : "info";
        text = `The mock provider now fails ${Math.round(r * 100)}% of calls.`;
        break;
      }
      case "circuit.opened":
        tone = "bad";
        text = "Circuit breaker tripped: calls to the provider are paused.";
        break;
      case "circuit.closed":
        tone = "good";
        text = "Circuit breaker closed: calls to the provider resume.";
        break;
      case "goal.succeeded":
        tone = "good";
        text = "Goal complete: every task is built.";
        break;
      case "goal.failed":
        tone = "bad";
        text = "The goal failed.";
        break;
    }
    if (text) out.push({ id: e.id, tone, text, atMs: Math.max(0, Date.parse(e.ts) - t0) });
  }
  return out;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const NOTABLE: Tone[] = ["crash", "recover", "bad", "ask", "warn"];
const HOLD = 4; // a notable line stays as the caption while fewer than this many lines follow it

/** The caption over the map: the newest notable line (a crash, a recovery, a retry...) if it is
 * still recent, so it is not replaced at once by routine "picked up" lines; else the newest line. */
export function headline(lines: FeedLine[]): FeedLine | null {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - HOLD); i--) {
    if (NOTABLE.includes(lines[i].tone)) return lines[i];
  }
  return lines.length ? lines[lines.length - 1] : null;
}

export function stamp(ms: number): string {
  const s = ms / 1000;
  return s < 60 ? `+${s.toFixed(1)}s` : `+${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}
