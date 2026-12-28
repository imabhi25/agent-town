import { describe, expect, it } from "vitest";
import { initialState, reduce } from "../store";
import type { TownEvent, Trace } from "../types";
import happy from "../../public/traces/happy-path.json";
import retries from "../../public/traces/retries.json";
import chaos from "../../public/traces/chaos-recovery.json";
import dlq from "../../public/traces/dlq-replay-approval.json";
import { deriveTown, stagesOf } from "./townModel";

const TRACES: Record<string, unknown> = { "happy-path": happy, retries, "chaos-recovery": chaos, "dlq-replay-approval": dlq };
const trace = (name: string) => TRACES[name] as Trace; // JSON imports (no node:fs: CI has no Node types)

let nextId = 1;
const ev = (type: string, payload: Record<string, unknown>, ts = "2026-01-01T00:00:00Z"): TownEvent => ({
  id: nextId++, stream_id: `${nextId}-0`, type, payload, ts,
});
const G = { goal_id: "g1" };
const created = (key: string, deps: string[] = [], extra: Record<string, unknown> = {}) =>
  ev("task.created", { ...G, key, name: key, task_id: `id-${key}`, depends_on: deps.map((d) => `id-${d}`), needs_approval: false, ...extra });
const store = (events: TownEvent[]) => reduce(initialState, { type: "events", events }).state;

const DIAMOND = [created("t1"), created("t2", ["t1"]), created("t3", ["t1"]), created("t4", ["t2", "t3"])];

describe("stagesOf", () => {
  it("is 1 + the deepest dependency", () => {
    const s = stagesOf([
      { id: "a", depends_on: [] }, { id: "b", depends_on: ["a"] }, { id: "c", depends_on: ["a", "b"] },
    ]);
    expect([s.get("a"), s.get("b"), s.get("c")]).toEqual([1, 2, 3]);
  });
  it("survives a cycle and an unknown dependency", () => {
    const s = stagesOf([{ id: "a", depends_on: ["b"] }, { id: "b", depends_on: ["a"] }, { id: "c", depends_on: ["zzz"] }]);
    expect(s.size).toBe(3);
    expect(s.get("c")).toBe(2);
  });
});

describe("deriveTown", () => {
  it("keeps the elapsed time and completing worker on reload without showing a busy worker", () => {
    const snapshot = {
      ...trace("happy-path").snapshot,
      goals: [{ id: "g1", status: "succeeded", planned_at: "2026-01-01T00:00:00Z" }],
      tasks: [{ id: "a", ...G, name: "Research", status: "succeeded", worker: "w",
        job_id: "j", completed_at: "2026-01-01T00:00:09Z" }],
      workers: [{ id: "w", job_id: null }],
    };
    const model = deriveTown({ snapshot, events: [] });
    expect(model.tasks[0].worker).toBe("w");
    expect(model.workers[0].jobId).toBeNull();
    expect(model.finishedMs! - model.startedMs!).toBe(9000);
  });

  it("rebuilds the plan and worker assignments after the creation events have expired", () => {
    const snapshot = {
      ...trace("happy-path").snapshot,
      goals: [{ id: "g1", status: "running" }],
      tasks: [
        { id: "a", ...G, name: "Research", status: "succeeded" },
        { id: "b", ...G, name: "Draft", status: "queued", job_status: "running", job_id: "j1",
          role: "Writer", group: "Content", worker: "w", depends_on: ["a"] },
        { id: "c", ...G, name: "Publish", status: "awaiting_approval", needs_approval: true },
      ],
      workers: [{ id: "w", job_id: "j1" }],
      last_event_id: "123-0",
    };
    const old = { ...ev("task.cancelled", { ...G, task_id: "b" }), stream_id: "99-0" };
    const newer = { ...ev("job.progress", { job_id: "j1", worker: "w", percent: 75 }), stream_id: "123-1" };
    const model = deriveTown({ snapshot, events: [old, newer] });
    expect(model.goalStatus).toBe("running");
    expect(model.tasks[0]).toMatchObject({ status: "succeeded", progress: 1 });
    expect(model.tasks[1]).toMatchObject({
      status: "running", role: "Writer", group: "Content", worker: "w", stage: 2, progress: 0.75,
    });
    expect(model.tasks[2].status).toBe("awaiting_approval");
    expect(model.workers[0].taskId).toBe("b");
    expect(deriveTown({ snapshot, events: [] }, null).tasks).toEqual([]);
    expect(deriveTown({ snapshot, events: [] }, null).workers).toHaveLength(1);
  });

  it("reopens only the failed and cancelled tasks during a replay", () => {
    const events = [...DIAMOND,
      ev("task.succeeded", { ...G, task_id: "id-t1" }),
      ev("task.queued", { ...G, task_id: "id-t2", job_id: "j" }),
      ev("task.failed", { ...G, task_id: "id-t2" }),
      ev("goal.failed", G),
      ev("task.cancelled", { ...G, task_id: "id-t4" }),
      ev("goal.resumed", { ...G, status: "running" }),
      ev("job.replayed", { ...G, task_id: "id-t2", job_id: "j" }),
    ];
    const model = deriveTown(store(events));
    expect(model.goalStatus).toBe("running");
    expect(model.tasks.map((t) => t.status)).toEqual(["succeeded", "queued", "planned", "planned"]);
  });
  it("is empty before any goal", () => {
    const m = deriveTown(store([ev("worker.started", { worker: "w1" })]));
    expect(m.goalStatus).toBe("none");
    expect(m.tasks).toEqual([]);
    expect(m.workers.map((w) => w.id)).toEqual(["w1"]);
  });

  it("puts the diamond in three zones of 1, 2, 1 tasks, each in its own slot", () => {
    const m = deriveTown(store(DIAMOND));
    expect(m.tasks.map((t) => [t.key, t.zone, t.slot])).toEqual([["t1", 1, 0], ["t2", 2, 0], ["t3", 2, 1], ["t4", 3, 0]]);
    expect(m.zones.map((z) => z.tasks)).toEqual([1, 2, 1]);
    expect(m.tasks.every((t) => t.status === "planned")).toBe(true);
  });

  it("merges stages past the last zone into it", () => {
    const chain = ["a", "b", "c", "d", "e", "f", "g", "h"].map((k, i, a) => created(k, i ? [a[i - 1]] : []));
    const m = deriveTown(store(chain));
    expect(Math.max(...m.tasks.map((t) => t.zone))).toBe(6);
    expect(m.tasks.filter((t) => t.zone === 6).length).toBe(3);
  });

  it("follows a job: queued, running, then built", () => {
    const base = [...DIAMOND, ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" })];
    expect(deriveTown(store(base)).tasks[0].status).toBe("queued");
    const run = [...base, ev("job.started", { job_id: "j1", worker: "w1" })];
    const m = deriveTown(store(run));
    expect(m.tasks[0]).toMatchObject({ status: "running", worker: "w1" });
    expect(m.workers[0]).toMatchObject({ id: "w1", taskId: "id-t1" });
    const done = [...run, ev("job.succeeded", { job_id: "j1", worker: "w1" }), ev("task.succeeded", { ...G, task_id: "id-t1" })];
    const d = deriveTown(store(done));
    expect(d.tasks[0].status).toBe("succeeded");
    expect(d.workers[0].taskId).toBeNull();
    expect(d.zones[0]).toEqual({ zone: 1, tasks: 1, built: 1, label: "" });
  });

  it("shows a retry with its countdown, then running again", () => {
    const e = [
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "w1" }),
      ev("job.retry_scheduled", { job_id: "j1", worker: "w1", attempt: 1, delay: 2 }, "2026-01-01T00:00:10Z"),
    ];
    const t = deriveTown(store(e)).tasks[0];
    expect(t).toMatchObject({ status: "retrying", attempt: 1 });
    expect(t.retryAtMs).toBe(Date.parse("2026-01-01T00:00:12Z"));
    const again = deriveTown(store([...e, ev("job.started", { job_id: "j1", worker: "w2" }, "2026-01-01T00:00:13Z")])).tasks[0];
    expect(again).toMatchObject({ status: "running", worker: "w2", retryAtMs: null });
  });

  it("raises a building with job.progress, never down within an attempt, and to 1 when built", () => {
    const run = [...DIAMOND, ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }), ev("job.started", { job_id: "j1", worker: "w1" })];
    const at = (...more: TownEvent[]) => deriveTown(store([...run, ...more])).tasks[0].progress;
    expect(at()).toBe(0);
    const p25 = ev("job.progress", { job_id: "j1", worker: "w1", percent: 25 });
    const p50 = ev("job.progress", { job_id: "j1", worker: "w1", percent: 50 });
    expect(at(p25, p50)).toBe(0.5);
    // a late duplicate of 25 after 50 does not lower it (the store sorts by ts then id; same ts here)
    expect(at(p50, { ...p25, id: 9999, stream_id: "9999-0" })).toBe(0.5);
    expect(at(p25, ev("job.succeeded", { job_id: "j1", worker: "w1" }), ev("task.succeeded", { ...G, task_id: "id-t1" }))).toBe(1);
  });

  it("a retry knocks the building back to the scaffold, and the next attempt starts at 0", () => {
    const e = [
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "w1" }),
      ev("job.progress", { job_id: "j1", worker: "w1", percent: 75 }),
      ev("job.retry_scheduled", { job_id: "j1", worker: "w1", attempt: 1, delay: 1 }),
    ];
    expect(deriveTown(store(e)).tasks[0]).toMatchObject({ status: "retrying", progress: 0 });
    const again = deriveTown(store([...e, ev("job.started", { job_id: "j1", worker: "w2" }), ev("job.progress", { job_id: "j1", worker: "w2", percent: 25 })]));
    expect(again.tasks[0]).toMatchObject({ status: "running", worker: "w2", progress: 0.25 });
  });

  it("places a job that was already running when the page connected (first event is job.progress)", () => {
    const e = [...DIAMOND, ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }), ev("job.progress", { job_id: "j1", worker: "w3", percent: 50 })];
    const m = deriveTown(store(e));
    expect(m.tasks[0]).toMatchObject({ status: "running", worker: "w3", progress: 0.5 });
    expect(m.workers.find((w) => w.id === "w3")?.taskId).toBe("id-t1");
  });

  it("ignores progress for a job that is not one of this goal's tasks, or already built", () => {
    const done = [
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("task.succeeded", { ...G, task_id: "id-t1" }),
      ev("job.progress", { job_id: "j1", worker: "w1", percent: 25 }),
      ev("job.progress", { job_id: "flood", worker: "w2", percent: 25 }),
    ];
    const m = deriveTown(store(done));
    expect(m.tasks[0]).toMatchObject({ status: "succeeded", progress: 1 });
    expect(m.tasks.slice(1).every((t) => t.progress === 0)).toBe(true);
  });

  it("the Foreman watches the task of the latest event", () => {
    const e = [...DIAMOND, ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }), ev("task.queued", { ...G, task_id: "id-t3", job_id: "j3" })];
    expect(deriveTown(store(e)).focusTaskId).toBe("id-t3");
    expect(deriveTown(store([...e, ev("job.started", { job_id: "j1", worker: "w1" })])).focusTaskId).toBe("id-t1");
  });

  it("counts retries of this goal's tasks and the goal's elapsed time", () => {
    const e = [
      ev("goal.started", G, "2026-01-01T00:00:00Z"),
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("job.retry_scheduled", { job_id: "j1", worker: "w1", attempt: 1, delay: 1 }, "2026-01-01T00:00:01Z"),
      ev("job.retry_scheduled", { job_id: "j1", worker: "w1", attempt: 2, delay: 1 }, "2026-01-01T00:00:03Z"),
      ev("job.retry_scheduled", { job_id: "other", worker: "w1", attempt: 1, delay: 1 }, "2026-01-01T00:00:04Z"),
      ev("goal.succeeded", G, "2026-01-01T00:00:09Z"),
    ];
    const m = deriveTown(store(e));
    expect(m.retries).toBe(2);
    expect(m.finishedMs! - m.startedMs!).toBe(9000);
  });

  it("dead job leaves rubble and replay rebuilds it", () => {
    const e = [
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("job.dead", { job_id: "j1", worker: "w1", error: "x" }),
    ];
    const m = deriveTown(store(e));
    expect(m.tasks[0].status).toBe("dead");
    expect(m.deadJobs).toBe(1);
    const r = deriveTown(store([...e, ev("job.replayed", { job_id: "j1" })]));
    expect(r.tasks[0].status).toBe("queued");
    expect(r.deadJobs).toBe(0);
  });

  it("hands a killed worker's job to the new worker (job.recovered)", () => {
    const e = [
      ...DIAMOND,
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "w1" }),
      ev("worker.killed", { worker: "w1" }),
      ev("worker.started", { worker: "w2" }),
    ];
    const killed = deriveTown(store(e));
    expect(killed.tasks[0]).toMatchObject({ status: "running", recovering: true, worker: null });
    const m = deriveTown(store([...e, ev("job.recovered", { job_id: "j1", new_worker: "w2", previous_worker: "w1" })]));
    expect(m.tasks[0]).toMatchObject({ status: "running", recovering: false, worker: "w2" });
    expect(m.workers.find((w) => w.id === "w1")?.gone).toBe(true);
    expect(m.workers.find((w) => w.id === "w2")?.taskId).toBe("id-t1");
  });

  it("approval gate and circuit barrier", () => {
    const e = [...DIAMOND, ev("task.awaiting_approval", { ...G, task_id: "id-t4", name: "t4" }), ev("circuit.opened", { provider: "llm" })];
    const m = deriveTown(store(e));
    expect(m.tasks[3].status).toBe("awaiting_approval");
    expect(m.circuitOpen).toBe(true);
    const ok = deriveTown(store([...e, ev("circuit.closed", { provider: "llm" }), ev("task.approved", { ...G, task_id: "id-t4" })]));
    expect(ok.circuitOpen).toBe(false);
    expect(ok.tasks[3].status).toBe("planned");
    expect(deriveTown(store([...e.slice(0, -1), ev("circuit.opened", { provider: "planner" })])).circuitOpen).toBe(false);
  });

  it("ignores jobs that belong to no task (planner, flood)", () => {
    const m = deriveTown(store([...DIAMOND, ev("job.started", { job_id: "planner-job", worker: "w1" })]));
    expect(m.tasks.every((t) => t.status === "planned")).toBe(true);
    expect(m.workers[0]).toMatchObject({ id: "w1", taskId: null, jobId: "planner-job" });
  });

  it("is unchanged by duplicate and out-of-order delivery (the store sorts and dedupes)", () => {
    const e = [...DIAMOND, ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }), ev("job.started", { job_id: "j1", worker: "w1" })];
    const shuffled = [...e].reverse().concat(e[2]);
    expect(deriveTown(store(shuffled))).toEqual(deriveTown(store(e)));
  });

  it("only shows the latest goal", () => {
    const old = ev("task.created", { goal_id: "g0", key: "t1", name: "old", task_id: "old-1", depends_on: [], needs_approval: false }, "2025-12-31T00:00:00Z");
    const m = deriveTown(store([old, ...DIAMOND]));
    expect(m.goalId).toBe("g1");
    expect(m.tasks).toHaveLength(4);
  });

  it("derives an 8-task, 6-worker Gemma 4 goal with roles and thematic groups across districts", () => {
    const multi = [
      created("t1", [], { role: "Researcher", group: "Research" }),
      created("t2", [], { role: "Scout", group: "Research" }),
      created("t3", ["t1"], { role: "Architect", group: "Brand" }),
      created("t4", ["t1", "t2"], { role: "Designer", group: "Brand" }),
      created("t5", ["t3"], { role: "Builder", group: "Operations" }),
      created("t6", ["t3", "t4"], { role: "Ops", group: "Operations" }),
      created("t7", ["t5", "t6"], { role: "Tester", group: "Launch" }),
      created("t8", ["t7"], { role: "Reviewer", group: "Launch", needs_approval: true }),
      ev("task.queued", { ...G, task_id: "id-t1", job_id: "j1" }),
      ev("task.queued", { ...G, task_id: "id-t2", job_id: "j2" }),
      ev("task.queued", { ...G, task_id: "id-t3", job_id: "j3" }),
      ev("task.queued", { ...G, task_id: "id-t4", job_id: "j4" }),
      ev("task.queued", { ...G, task_id: "id-t5", job_id: "j5" }),
      ev("task.queued", { ...G, task_id: "id-t6", job_id: "j6" }),
      ev("job.started", { job_id: "j1", worker: "worker-1" }),
      ev("job.started", { job_id: "j2", worker: "worker-2" }),
      ev("job.started", { job_id: "j3", worker: "worker-3" }),
      ev("job.started", { job_id: "j4", worker: "worker-4" }),
      ev("job.started", { job_id: "j5", worker: "worker-5" }),
      ev("job.started", { job_id: "j6", worker: "worker-6" }),
      ev("job.progress", { job_id: "j3", worker: "worker-3", percent: 50 }),
      ev("worker.killed", { worker: "worker-3" }),
    ];
    const m = deriveTown(store(multi));
    expect(m.tasks).toHaveLength(8);
    expect(m.workers).toHaveLength(6);
    expect(m.zones.map((z) => [z.zone, z.label])).toEqual([
      [1, "Research"],
      [2, "Brand"],
      [3, "Operations"],
      [4, "Launch"],
      [5, "Launch"],
    ]);
    expect(m.tasks[2]).toMatchObject({ recovering: true, worker: null, progress: 0.5 });
    expect(m.tasks.map((t) => t.role)).toEqual([
      "Researcher", "Scout", "Architect", "Designer", "Builder", "Ops", "Tester", "Reviewer",
    ]);
  });
});

describe("recorded traces", () => {
  const run = (name: string) => {
    const t = trace(name);
    return deriveTown(store(t.events));
  };
  const SHAPES: Record<string, number[]> = {
    "happy-path": [1, 2, 1],
    retries: [1, 2, 1], // the recorded diamond; fixed-planner retries preset has its own shape
    "chaos-recovery": [1, 2, 1],
    "dlq-replay-approval": [1, 2, 1],
  };
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: diamond layout and the goal ends built`, () => {
      const m = run(name);
      expect(m.zones.map((z) => z.tasks)).toEqual(shape);
      expect(m.goalStatus).toBe("succeeded");
      expect(m.tasks.every((t) => t.status === "succeeded")).toBe(true);
      expect(m.finishedMs! - m.startedMs!).toBeGreaterThan(0);
    });
  }
});
