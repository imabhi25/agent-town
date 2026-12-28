// Formats real store events into a concise, color-coded Live Event Stream (newest first).
import { agentLabel } from "./agentPersonas";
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

export function formatWorkerName(id: string, taskRole?: string | null): string {
  if (!id) return "Builder";
  return agentLabel(id, taskRole);
}

export function formatEventFeed(events: TownEvent[], limit = MAX_FEED): EventFeedItem[] {
  const taskNames = new Map<string, string>();
  const taskRoles = new Map<string, string>();
  const jobTask = new Map<string, string>();
  const jobRoles = new Map<string, string>();
  const out: EventFeedItem[] = [];

  for (const e of events) {
    const p = e.payload;
    if (e.type === "task.created") {
      const tid = str(p.task_id);
      const name = str(p.name);
      const role = str(p.role);
      if (tid && name) taskNames.set(tid, name);
      if (tid && role) taskRoles.set(tid, role);
    } else if (e.type === "task.queued") {
      const tid = str(p.task_id);
      const jid = str(p.job_id);
      if (jid && tid) {
        const name = taskNames.get(tid);
        const role = taskRoles.get(tid);
        if (name) jobTask.set(jid, name);
        if (role) jobRoles.set(jid, role);
      }
    }

    const jobLabel = (jid: string) => jobTask.get(jid) ?? (jid ? `job ${jid.slice(0, 6)}` : "job");
    const jobRole = (jid: string) => jobRoles.get(jid);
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
      case "goal.resumed":
        item = { tag: "GOAL", tone: "violet", text: "Goal resumed after replay" };
        break;
      case "job.started": {
        const jid = str(p.job_id);
        item = { tag: "CLAIM", tone: "blue", text: `${formatWorkerName(worker, jobRole(jid))} claimed ${jobLabel(jid)}` };
        break;
      }
      case "worker.killed":
        item = { tag: "KILL", tone: "red", text: `${formatWorkerName(worker)} paused mid-job` };
        break;
      case "worker.started":
        item = { tag: "WORKER", tone: "slate", text: `${formatWorkerName(worker)} joined crew` };
        break;
      case "job.recovered": {
        const jid = str(p.job_id);
        const role = jobRole(jid);
        const nextW = formatWorkerName(str(p.new_worker), role);
        const prevW = formatWorkerName(str(p.previous_worker));
        item = { tag: "XAUTOCLAIM", tone: "amber", text: `${nextW} reclaimed ${jobLabel(jid)} from ${prevW}` };
        break;
      }
      case "job.succeeded": {
        const jid = str(p.job_id);
        item = { tag: "COMMIT", tone: "green", text: `${formatWorkerName(worker, jobRole(jid))} committed ${jobLabel(jid)}` };
        break;
      }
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
