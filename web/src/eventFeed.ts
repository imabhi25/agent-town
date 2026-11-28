// Formats real store events into a concise, color-coded Live Event Stream (newest first).
import type { TownEvent } from "./types";

export type EventTone = "blue" | "red" | "amber" | "green" | "violet" | "slate";

export interface EventFeedItem {
  id: number;
  time: string;
  tag: string;
  tone: EventTone;
  text: string;
}

const MAX_FEED = 40;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function fmtTime(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function formatWorkerName(id: string): string {
  if (!id) return "worker";
  const m = id.match(/^worker-(\d+)$/i);
  if (m) return `Worker ${m[1]}`;
  return id;
}

export function formatEventFeed(events: TownEvent[], limit = MAX_FEED): EventFeedItem[] {
  const taskNames = new Map<string, string>();
  const jobTask = new Map<string, string>();
  const out: EventFeedItem[] = [];

  for (const e of events) {
    const p = e.payload;
    if (e.type === "task.created") {
      const tid = str(p.task_id);
      const name = str(p.name);
      if (tid && name) taskNames.set(tid, name);
    } else if (e.type === "task.queued") {
      const tid = str(p.task_id);
      const jid = str(p.job_id);
      if (jid && tid) {
        const name = taskNames.get(tid);
        if (name) jobTask.set(jid, name);
      }
    }

    const jobLabel = (jid: string) => jobTask.get(jid) ?? (jid ? `job ${jid.slice(0, 6)}` : "job");
    const worker = str(p.worker);
    const time = fmtTime(e.ts);

    let item: Omit<EventFeedItem, "id" | "time"> | null = null;
    switch (e.type) {
      case "goal.created":
        item = { tag: "GOAL", tone: "violet", text: "Goal submitted to planner" };
        break;
      case "goal.planned":
        item = { tag: "GOAL", tone: "violet", text: `Planned ${Number(p.task_count) || 0} tasks` };
        break;
      case "goal.succeeded":
        item = { tag: "GOAL", tone: "green", text: "Goal finished — 1 result per task" };
        break;
      case "goal.failed":
        item = { tag: "GOAL", tone: "red", text: str(p.reason) || "Goal failed" };
        break;
      case "job.started":
        item = { tag: "CLAIM", tone: "blue", text: `${formatWorkerName(worker)} claimed ${jobLabel(str(p.job_id))}` };
        break;
      case "worker.killed":
        item = { tag: "KILL", tone: "red", text: `${formatWorkerName(worker)} killed mid-job` };
        break;
      case "worker.started":
        item = { tag: "WORKER", tone: "slate", text: `${formatWorkerName(worker)} joined pool` };
        break;
      case "job.recovered": {
        const nextW = formatWorkerName(str(p.new_worker));
        const prevW = formatWorkerName(str(p.previous_worker));
        item = { tag: "XAUTOCLAIM", tone: "amber", text: `${nextW} reclaimed ${jobLabel(str(p.job_id))} from ${prevW}` };
        break;
      }
      case "job.succeeded":
        item = { tag: "COMMIT", tone: "green", text: `${formatWorkerName(worker)} committed ${jobLabel(str(p.job_id))}` };
        break;
      case "task.succeeded": {
        const name = taskNames.get(str(p.task_id)) ?? "task";
        item = { tag: "COMMIT", tone: "green", text: `Task completed: ${name}` };
        break;
      }
      case "job.retry_scheduled": {
        const attempt = Number(p.attempt) || 1;
        const delay = typeof p.delay === "number" ? ` (${p.delay.toFixed(1)}s)` : "";
        item = { tag: "RETRY", tone: "amber", text: `Retry #${attempt} scheduled${delay}` };
        break;
      }
      case "job.dead":
        item = { tag: "DLQ", tone: "red", text: `Moved to DLQ: ${str(p.error) || jobLabel(str(p.job_id))}` };
        break;
      case "job.replayed":
        item = { tag: "REPLAY", tone: "violet", text: `Replayed ${jobLabel(str(p.job_id))} from DLQ` };
        break;
      case "task.awaiting_approval":
        item = { tag: "APPROVAL", tone: "violet", text: `Awaiting approval: ${str(p.name) || "task"}` };
        break;
      case "task.approved":
        item = { tag: "APPROVAL", tone: "green", text: `Approved: ${taskNames.get(str(p.task_id)) ?? "task"}` };
        break;
      case "task.rejected":
        item = { tag: "APPROVAL", tone: "red", text: `Rejected: ${taskNames.get(str(p.task_id)) ?? "task"}` };
        break;
      case "circuit.opened":
        item = { tag: "CIRCUIT", tone: "red", text: `Circuit opened (${str(p.provider) || "llm"})` };
        break;
      case "circuit.closed":
        item = { tag: "CIRCUIT", tone: "green", text: `Circuit closed (${str(p.provider) || "llm"})` };
        break;
      case "chaos.flood":
        item = { tag: "FLOOD", tone: "amber", text: `Flooded ${Number(p.count) || 0} mock jobs` };
        break;
    }

    if (item) out.push({ id: e.id, time, ...item });
  }

  return out.slice(-limit).reverse();
}
