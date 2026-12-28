// Phase B model: the event store -> what the town shows. Pure (no three.js, no React, no clock), so
// every rule is unit tested in townModel.test.ts and a recorded trace and the live feed give the
// identical town.
//
// Why replay from the event list instead of keeping state per event: the store already dedupes and
// sorts (ts, id) and keeps at most 500 events, so folding over them is cheap, and out-of-order or
// duplicate delivery can never leave this model in a state the store would not produce.
//
// What the events carry (see PLAN.md "What the event stream really carries"; one correction: depends_on holds task ids):
//  - a task has no zone field, so the zone is the DAG stage = 1 + deepest stage of its dependencies;
//  - job events carry job_id + worker; the job -> task link is only `task.queued {job_id, task_id}`;
//  - jobs with no task (planner job, flood jobs) belong to the Foreman, not a zone.
import { zones as districts } from "../../../docs/reference/town-layout.json";
import { liveChanges, type StoreState } from "../store";
import type { TownEvent } from "../types";

export type BuildingStatus =
  | "planned" // ghost foundation
  | "queued" // job exists, no worker yet
  | "running" // scaffold up, a worker is on it
  | "retrying" // orange, counting down to the next attempt
  | "awaiting_approval" // waits at the approval gate
  | "succeeded" // building raised
  | "dead"; // rubble and a red beacon (DLQ)

export interface TaskView {
  id: string;
  key: string;
  name: string;
  role: string;
  group: string;
  stage: number; // DAG stage, 1-based
  zone: number; // zone index 1..zones (stages past the last zone merge into it)
  slot: number; // 0-based position inside the zone, in creation order
  status: BuildingStatus;
  stoppedReason?: "rejected" | "cancelled";
  recovering: boolean; // true after worker.killed mid-job until XAUTOCLAIM / next worker picks it up
  jobId: string | null;
  worker: string | null;
  attempt: number; // last retry_scheduled attempt (0 = none yet)
  retryAtMs: number | null; // wall time (ms) the next attempt starts; the UI counts down to it
  needsApproval: boolean;
  progress: number; // 0..1: the last job.progress of the current attempt; 1 once built
}

export interface WorkerView {
  id: string;
  taskId: string | null; // null = idle or on a task-less job
  jobId: string | null;
  gone: boolean; // killed
}

export interface TownModel {
  goalId: string | null;
  goalStatus: "none" | "running" | "succeeded" | "failed";
  startedMs: number | null;
  finishedMs: number | null;
  tasks: TaskView[]; // current goal only, creation order
  zones: { zone: number; tasks: number; built: number; label: string }[];
  workers: WorkerView[];
  circuitOpen: boolean; // llm circuit: every barrier lowers
  deadJobs: number;
  retries: number; // job.retry_scheduled events for this goal's tasks
  focusTaskId: string | null; // the task the latest event was about: the Foreman looks at it
}

export const EMPTY_MODEL: TownModel = {
  goalId: null, goalStatus: "none", startedMs: null, finishedMs: null,
  tasks: [], zones: [], workers: [], circuitOpen: false, deadJobs: 0, retries: 0, focusTaskId: null,
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const ms = (e: TownEvent) => Date.parse(e.ts);

/** Stage of each task id: 1 + the deepest stage among its dependencies (no dependencies = 1).
 * `depends_on` in task.created holds task ids (checked against the recorded traces), not keys. */
export function stagesOf(tasks: { id: string; depends_on: string[] }[]): Map<string, number> {
  const byKey = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, number>();
  const visit = (k: string, seen: Set<string>): number => {
    const known = memo.get(k);
    if (known) return known;
    const t = byKey.get(k);
    if (!t || seen.has(k)) return 1; // unknown dependency or a cycle: treat as a root, never loop
    seen.add(k);
    const s = 1 + Math.max(0, ...t.depends_on.map((d) => visit(d, seen)));
    memo.set(k, s);
    return s;
  };
  for (const t of tasks) visit(t.id, new Set());
  return memo;
}

function taskView(id: string, data: Record<string, unknown>): TaskView {
  const jobId = str(data.job_id) || null;
  const status = data.status === "queued" ? data.job_status ?? "queued" : data.status;
  const stoppedReason = status === "rejected" || status === "cancelled" ? status : undefined;
  return {
    id, key: str(data.key), name: str(data.name), role: str(data.role), group: str(data.group),
    stage: 1, zone: 1, slot: 0, needsApproval: data.needs_approval === true,
    jobId, worker: status === "running" || status === "succeeded" ? str(data.worker) || null : null,
    status: status === "failed" || stoppedReason ? "dead"
      : status === "queued" || status === "running" || status === "retrying" ||
        status === "succeeded" || status === "awaiting_approval" ? status : "planned",
    stoppedReason, recovering: false, attempt: Number(data.attempts) || 0, retryAtMs: null,
    progress: status === "succeeded" ? 1 : 0,
  };
}

export function deriveTown(
  state: Pick<StoreState, "events"> & Partial<Pick<StoreState, "snapshot">>,
  selected?: string | null,
): TownModel {
  const { snapshot } = state;
  const events = liveChanges(snapshot, state.events);
  // null means a POST is in flight. Only follow the global feed when no goal was selected.
  let goalId = selected ?? null;
  if (selected === undefined) {
    goalId = str(snapshot?.goals[0]?.id) || null;
    for (const e of events) {
      if (e.type === "task.created" || e.type === "goal.created") goalId = str(e.payload.goal_id) || goalId;
    }
  }

  const tasks = new Map<string, TaskView>();
  const deps = new Map<string, string[]>();
  const jobToTask = new Map<string, string>();
  const workers = new Map<string, WorkerView>();
  const goal = snapshot?.goals.find((g) => g.id === goalId);
  let started: number | null = goal?.planned_at ? Date.parse(str(goal.planned_at)) : null;
  let finished: number | null = null;
  let goalStatus: TownModel["goalStatus"] =
    goal?.status === "running" || goal?.status === "failed" || goal?.status === "succeeded" ? goal.status : "none";
  let circuitOpen = snapshot?.open_circuits?.includes("llm") ?? false;
  const dead = new Set(snapshot?.dead_jobs?.map((j) => j.job_id));
  let retries = 0;
  let focus: string | null = null;

  const setWorker = (id: string, jobId: string | null) => {
    if (!id) return;
    const w = workers.get(id) ?? { id, taskId: null, jobId: null, gone: false };
    w.jobId = jobId;
    w.taskId = jobId ? (jobToTask.get(jobId) ?? null) : null;
    w.gone = false;
    workers.set(id, w);
  };
  const taskOfJob = (jobId: string) => {
    const id = jobToTask.get(jobId);
    return id ? tasks.get(id) : undefined;
  };
  const addTask = (id: string, p: Record<string, unknown>) => {
    if (!id) return;
    const t = taskView(id, p);
    tasks.set(id, t);
    deps.set(id, Array.isArray(p.depends_on) ? (p.depends_on as string[]) : []);
    if (t.jobId) jobToTask.set(t.jobId, id);
    if (t.status === "running" && t.worker && !snapshot?.workers.some((w) => w.id === t.worker)) {
      t.recovering = true;
      t.worker = null;
    }
  };

  // The last 100 events can consist entirely of unrelated jobs. The snapshot still
  // contains the selected graph and the task-to-job links needed by future events.
  for (const t of snapshot?.tasks ?? []) {
    if (t.goal_id !== goalId) continue;
    addTask(str(t.id), t);
    if (goalStatus === "succeeded" && t.completed_at) {
      const completed = Date.parse(str(t.completed_at));
      if (Number.isFinite(completed)) finished = Math.max(finished ?? completed, completed);
    }
  }
  for (const w of snapshot?.workers ?? []) setWorker(w.id, w.job_id);

  for (const e of events) {
    const p = e.payload;
    const inGoal = str(p.goal_id) === goalId;
    switch (e.type) {
      case "task.created":
        if (inGoal) addTask(str(p.task_id), p);
        break;
      case "goal.resumed":
        if (inGoal) {
          goalStatus = p.status === "planning" ? "none" : "running";
          for (const t of tasks.values()) {
            if (t.stoppedReason === "cancelled") {
              t.status = "planned";
              t.stoppedReason = undefined;
            }
          }
        }
        break;
      case "goal.started":
        if (inGoal) {
          goalStatus = "running";
          started = ms(e);
        }
        break;
      case "goal.failed":
        if (inGoal) goalStatus = "failed";
        break;
      case "goal.succeeded":
        if (inGoal) {
          goalStatus = "succeeded";
          finished = ms(e);
        }
        break;
      case "task.queued": {
        const t = tasks.get(str(p.task_id));
        if (!t) break;
        jobToTask.set(str(p.job_id), t.id);
        t.jobId = str(p.job_id);
        if (t.status !== "succeeded") t.status = "queued";
        break;
      }
      case "task.awaiting_approval": {
        const t = tasks.get(str(p.task_id));
        if (t) t.status = "awaiting_approval";
        break;
      }
      case "task.approved": {
        const t = tasks.get(str(p.task_id));
        if (t && t.status === "awaiting_approval") t.status = "planned";
        break;
      }
      case "task.succeeded": {
        const t = tasks.get(str(p.task_id));
        if (t) {
          t.status = "succeeded";
          t.recovering = false;
          t.retryAtMs = null;
          t.progress = 1;
        }
        break;
      }
      case "task.failed":
      case "task.rejected":
      case "task.cancelled": {
        const t = tasks.get(str(p.task_id));
        if (t) {
          t.status = "dead";
          t.recovering = false;
          t.worker = null;
          t.stoppedReason = e.type === "task.rejected" ? "rejected"
            : e.type === "task.cancelled" ? "cancelled" : undefined;
        }
        break;
      }
      case "worker.started":
        setWorker(str(p.worker), null);
        break;
      case "worker.killed": {
        const killedId = str(p.worker);
        const w = workers.get(killedId);
        if (w) {
          w.gone = true;
          w.jobId = null;
          w.taskId = null;
        }
        for (const t of tasks.values()) {
          if (t.worker === killedId && t.status === "running") {
            t.recovering = true;
            t.worker = null;
          }
        }
        break;
      }
      case "job.started": {
        const t = taskOfJob(str(p.job_id));
        setWorker(str(p.worker), str(p.job_id));
        if (t && t.status !== "succeeded") {
          t.status = "running";
          t.recovering = false;
          t.worker = str(p.worker);
          t.retryAtMs = null;
          t.progress = 0; // a new attempt starts from scratch (the provider call is re-run)
        }
        break;
      }
      case "job.progress": {
        // A worker reports 25/50/75% while the call runs (app/worker.py _progress_reporter). It is
        // also proof the worker is on the job, so a page that connected mid-job can place it.
        const t = taskOfJob(str(p.job_id));
        if (!t || t.status === "succeeded" || t.status === "dead") break;
        setWorker(str(p.worker), str(p.job_id));
        if (t.status !== "running") {
          t.status = "running";
          t.retryAtMs = null;
        }
        t.recovering = false;
        t.worker = str(p.worker);
        // Only ever up within an attempt: a duplicate or late event cannot shrink a building.
        t.progress = Math.max(t.progress, Math.min(1, Math.max(0, Number(p.percent) / 100 || 0)));
        break;
      }
      case "job.recovered": {
        // A killed worker's job was reclaimed: the new worker carries on the same building.
        const t = taskOfJob(str(p.job_id));
        setWorker(str(p.new_worker), str(p.job_id));
        if (t && t.status !== "succeeded") {
          t.status = "running";
          t.recovering = false;
          t.worker = str(p.new_worker);
          t.progress = 0; // the new worker runs the call again
        }
        break;
      }
      case "job.succeeded":
        setWorker(str(p.worker), null);
        break;
      case "job.retry_scheduled": {
        const t = taskOfJob(str(p.job_id));
        setWorker(str(p.worker), null);
        if (t) retries++;
        if (t && t.status !== "succeeded") {
          t.status = "retrying";
          t.recovering = false;
          t.worker = null;
          t.attempt = Number(p.attempt) || t.attempt + 1;
          t.progress = 0; // knocked back to the scaffold until the next attempt
          t.retryAtMs = ms(e) + (Number(p.delay) || 0) * 1000;
        }
        break;
      }
      case "job.dead": {
        const t = taskOfJob(str(p.job_id));
        setWorker(str(p.worker), null);
        dead.add(str(p.job_id));
        if (t) {
          t.status = "dead";
          t.recovering = false;
          t.worker = null;
          t.retryAtMs = null;
          t.progress = 0;
        }
        break;
      }
      case "job.replayed": {
        const t = taskOfJob(str(p.job_id));
        dead.delete(str(p.job_id));
        if (t && t.status === "dead") {
          t.status = "queued";
          t.attempt = 0;
        }
        break;
      }
      case "circuit.opened":
        if (str(p.provider) === "llm") circuitOpen = true;
        break;
      case "circuit.closed":
        if (str(p.provider) === "llm") circuitOpen = false;
        break;
    }
    // What the Foreman watches: the task this event was about (by task id, or by its job).
    const about = tasks.get(str(p.task_id)) ?? taskOfJob(str(p.job_id));
    if (about) focus = about.id;
  }

  // Zones and slots: stage from the dependency graph, slot = creation order inside the zone.
  const list = [...tasks.values()];
  const stages = stagesOf(list.map((t) => ({ id: t.id, depends_on: deps.get(t.id) ?? [] })));
  const next = new Map<number, number>();
  for (const t of list) {
    t.stage = stages.get(t.id) ?? 1;
    t.zone = Math.min(t.stage, districts.length);
    t.slot = next.get(t.zone) ?? 0;
    next.set(t.zone, t.slot + 1);
  }
  const zones = [...next.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([zone, n]) => {
      const inZone = list.filter((t) => t.zone === zone);
      const groupCounts = new Map<string, number>();
      let topGroup = "";
      let topCount = 0;
      for (const t of inZone) {
        if (!t.group) continue;
        const c = (groupCounts.get(t.group) ?? 0) + 1;
        groupCounts.set(t.group, c);
        if (c > topCount) {
          topGroup = t.group;
          topCount = c;
        }
      }
      return {
        zone,
        tasks: n,
        built: inZone.filter((t) => t.status === "succeeded").length,
        label: topGroup,
      };
    });

  return {
    goalId, goalStatus, startedMs: started, finishedMs: finished, tasks: list, zones,
    workers: [...workers.values()], circuitOpen, deadJobs: dead.size, retries, focusTaskId: focus,
  };
}
