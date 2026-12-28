import { describe, expect, it, vi } from "vitest";
import { ChaosDemoController, DEMO_PRESET, isDemoActive } from "./chaosDemo";
import { TownStore } from "./townStore";
import type { Snapshot, TownEvent } from "./types";

let seq = 100;
const ev = (type: string, payload: Record<string, unknown> = {}): TownEvent => {
  seq++;
  return { id: seq, stream_id: `${seq}-0`, type, payload, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString() };
};

const snap = (workers = ["worker-1", "worker-2"]): Snapshot => ({
  type: "snapshot",
  goals: [],
  tasks: [],
  workers: workers.map((id) => ({ id, job_id: null })),
  queue: { depth: 0, queued: 0, retrying: 0, running: 0, succeeded: 0, dead: 0 },
  stats: {},
  dead_jobs: [],
  events: [],
  last_event_id: "0-0",
});

function setup(opts: { workers?: string[]; submitOk?: boolean } = {}) {
  let nowMs = 10_000;
  let nextTimerId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const store = new TownStore();
  store.setStatus("open");
  store.dispatch(snap(opts.workers ?? ["worker-1", "worker-2"]));

  const api = {
    submitPresetGoal: vi.fn().mockResolvedValue(
      opts.submitOk === false
        ? { ok: false, status: 429, message: "Daily live-goal cap reached." }
        : { ok: true, status: 201, message: "", goalId: "g-demo" },
    ),
    killWorker: vi.fn().mockResolvedValue({ ok: true, status: 200, message: "" }),
    startWorker: vi.fn().mockResolvedValue({ ok: true, status: 200, message: "" }),
  };
  const reportError = vi.fn();

  const ctl = new ChaosDemoController({
    api,
    store,
    now: () => nowMs,
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id as number);
    },
    reportError,
  });

  const advanceMs = (ms: number) => {
    nowMs += ms;
    for (const item of intervals.values()) item.fn();
  };

  const push = (...events: TownEvent[]) => {
    store.dispatch({ type: "events", events });
  };

  const flush = () => new Promise((r) => setTimeout(r, 0));

  return { ctl, store, api, reportError, intervals, advanceMs, push, flush };
}

describe("ChaosDemoController", () => {
  const live = { mode: "live", health: "connected", socketOpen: true } as const;
  const running = () => [
    ev("task.created", { task_id: "t", goal_id: "g-demo" }),
    ev("task.queued", { task_id: "t", goal_id: "g-demo", job_id: "j" }),
    ev("job.started", { job_id: "j", worker: "worker-1" }),
  ];

  it("does not stop anyone when the crew is empty or a backup could not start", async () => {
    const empty = setup({ workers: [] });
    await empty.ctl.start(live);
    expect(empty.ctl.getState().error).toContain("Start a worker");
    expect(empty.api.submitPresetGoal).not.toHaveBeenCalled();
    const alone = setup({ workers: ["worker-1"] });
    alone.api.startWorker.mockResolvedValue({ ok: false, status: 409, message: "At capacity" });
    await alone.ctl.start(live);
    alone.push(...running());
    await alone.flush();
    expect(alone.ctl.getState().error).toBe("At capacity");
    expect(alone.api.killWorker).not.toHaveBeenCalled();
  });

  it("never guesses whose goal to use if the response omitted its ID", async () => {
    const s = setup();
    s.api.submitPresetGoal.mockResolvedValue({ ok: true, status: 201 });
    await s.ctl.start(live);
    s.push(...running());
    expect(s.ctl.getState().step).toBe("error");
    expect(s.api.killWorker).not.toHaveBeenCalled();
  });

  it("does not target a finished task or another visitor's new job in the same batch", async () => {
    const s = setup();
    await s.ctl.start(live);
    s.push(...running(),
      ev("job.succeeded", { job_id: "j", worker: "worker-1" }),
      ev("task.queued", { task_id: "other", job_id: "j2" }),
      ev("job.started", { job_id: "j2", worker: "worker-1" }),
      ev("task.awaiting_approval", { goal_id: "other", task_id: "other" }));
    expect(s.ctl.getState().step).toBe("waiting_job");
    expect(s.api.killWorker).not.toHaveBeenCalled();
    s.push(ev("goal.succeeded", { goal_id: "g-demo" }));
    expect(s.ctl.getState().step).toBe("complete");
    expect(s.ctl.getState().reclaimedBy).toBeNull();
  });

  it("restores the current assignment from a snapshot and survives a StrictMode remount", async () => {
    const s = setup();
    s.ctl.dispose();
    await s.ctl.start(live);
    s.store.dispatch({ ...snap(), workers: [{ id: "a", job_id: "j" }, { id: "b", job_id: null }],
      tasks: [{ id: "t", goal_id: "g-demo", status: "queued", job_id: "j", job_status: "running", worker: "a" }] });
    await s.flush();
    expect(s.api.killWorker).toHaveBeenCalledWith("a", "j");
    s.store.dispatch({ ...snap(), tasks: [
      { id: "p", goal_id: "g-demo", status: "awaiting_approval", name: "Publish" },
    ] });
    expect(s.ctl.getState().approvalTaskId).toBe("p");
    expect(s.intervals.size).toBe(0);
    s.push(ev("task.rejected", { goal_id: "g-demo", task_id: "p" }), ev("goal.failed", { goal_id: "g-demo" }));
    expect(s.ctl.getState().error).toContain("rejected");
  });

  it("does not move a completed goal back into recovery when a stop response arrives late", async () => {
    const s = setup();
    await s.ctl.start(live);
    s.push(...running());
    s.push(ev("goal.succeeded", { goal_id: "g-demo" }));
    await s.flush();
    expect(s.ctl.getState().step).toBe("complete");
    expect(s.intervals.size).toBe(0);
  });

  it("waits for the goal, even after its approval task succeeds", async () => {
    const s = setup();
    await s.ctl.start(live);
    const approval = { goal_id: "g-demo", task_id: "p" };
    s.push(ev("task.created", approval), ev("task.awaiting_approval", approval));
    s.push(ev("task.approved", approval), ev("task.succeeded", approval));
    expect(s.ctl.getState().step).toBe("finishing");
    s.push(ev("goal.succeeded", { goal_id: "g-demo" }));
    expect(s.ctl.getState().step).toBe("complete");
  });

  it("runs the full guided sequence: submit -> kill mid-job -> XAUTOCLAIM countdown -> approval -> complete", async () => {
    const s = setup();
    await s.ctl.start({ mode: "live", health: "connected", socketOpen: true });

    expect(s.api.submitPresetGoal).toHaveBeenCalledWith(DEMO_PRESET);
    expect(s.ctl.getState().step).toBe("waiting_job");

    s.push(
      ev("goal.created", { goal_id: "g-demo" }),
      ev("task.created", { goal_id: "g-demo", task_id: "t1", name: "Collect requirements" }),
      ev("task.created", { goal_id: "g-demo", task_id: "t2", name: "Publish", needs_approval: true }),
      ev("task.queued", { goal_id: "g-demo", task_id: "t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "worker-1" }),
    );
    await s.flush();

    expect(s.api.startWorker).not.toHaveBeenCalled();
    expect(s.api.killWorker).toHaveBeenCalledWith("worker-1", "j1");
    expect(s.ctl.getState().step).toBe("recovering");
    expect(s.ctl.getState().killedWorker).toBe("worker-1");
    expect(s.ctl.getState().killedJobId).toBe("j1");

    s.advanceMs(3_500);
    expect(s.ctl.getState().elapsedRecoverySeconds).toBeCloseTo(3.5, 1);

    s.push(
      ev("worker.killed", { worker: "worker-1" }),
      ev("job.recovered", { job_id: "j1", previous_worker: "worker-1", new_worker: "worker-2" }),
      ev("job.started", { job_id: "j1", worker: "worker-2" }),
    );
    expect(s.ctl.getState().step).toBe("reclaimed");
    expect(s.ctl.getState().reclaimedBy).toBe("worker-2");
    expect(s.ctl.getState().recoverySeconds).toBeCloseTo(3.5, 1);
    expect(s.intervals.size).toBe(0);

    s.push(
      ev("job.succeeded", { job_id: "j1", worker: "worker-2" }),
      ev("task.succeeded", { goal_id: "g-demo", task_id: "t1" }),
      ev("task.awaiting_approval", { goal_id: "g-demo", task_id: "t2", name: "Publish" }),
    );
    expect(s.ctl.getState().step).toBe("approval");
    expect(s.ctl.getState().approvalTaskId).toBe("t2");
    expect(s.ctl.getState().approvalTaskName).toBe("Publish");

    s.push(ev("task.approved", { goal_id: "g-demo", task_id: "t2" }));
    expect(s.ctl.getState().step).toBe("finishing");

    s.push(
      ev("task.succeeded", { goal_id: "g-demo", task_id: "t2" }),
      ev("goal.succeeded", { goal_id: "g-demo" }),
    );
    expect(s.ctl.getState().step).toBe("complete");
    expect(isDemoActive(s.ctl.getState().step)).toBe(false);
  });

  it("starts a backup worker before killing when only 1 worker is running", async () => {
    const s = setup({ workers: ["worker-1"] });
    await s.ctl.start({ mode: "live", health: "connected", socketOpen: true });

    s.push(
      ev("task.created", { goal_id: "g-demo", task_id: "t1", name: "Collect" }),
      ev("task.queued", { goal_id: "g-demo", task_id: "t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "worker-1" }),
    );
    await s.flush();

    expect(s.api.startWorker).toHaveBeenCalledTimes(1);
    expect(s.api.killWorker).toHaveBeenCalledWith("worker-1", "j1");
    expect(s.ctl.getState().step).toBe("recovering");
  });

  it("prompts to switch to Live when started in recorded mode while backend is connected", async () => {
    const s = setup();
    await s.ctl.start({ mode: "recorded", health: "connected", socketOpen: false });
    expect(s.ctl.getState().step).toBe("prompt_live");
    expect(s.api.submitPresetGoal).not.toHaveBeenCalled();

    s.ctl.cancel();
    expect(s.ctl.getState().step).toBe("idle");
  });

  it("ignores start in recorded mode when backend is waking or offline", async () => {
    const s = setup();
    await s.ctl.start({ mode: "recorded", health: "waking", socketOpen: false });
    expect(s.ctl.getState().step).toBe("idle");
    await s.ctl.start({ mode: "recorded", health: "offline", socketOpen: false });
    expect(s.ctl.getState().step).toBe("idle");
  });

  it("surfaces errors (e.g. 429 cap reached) and lets the user reset", async () => {
    const s = setup({ submitOk: false });
    await s.ctl.start({ mode: "live", health: "connected", socketOpen: true });
    expect(s.ctl.getState().step).toBe("error");
    expect(s.ctl.getState().error).toContain("Daily live-goal cap reached.");
    expect(s.reportError).toHaveBeenCalled();

    s.ctl.reset();
    expect(s.ctl.getState().step).toBe("idle");
  });

  it("cleans up timers and resets on cancel or store epoch reset", async () => {
    const s = setup();
    await s.ctl.start({ mode: "live", health: "connected", socketOpen: true });
    s.push(
      ev("task.created", { goal_id: "g-demo", task_id: "t1", name: "Collect" }),
      ev("task.queued", { goal_id: "g-demo", task_id: "t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "worker-1" }),
    );
    await s.flush();
    expect(s.ctl.getState().step).toBe("recovering");
    expect(s.intervals.size).toBe(1);

    s.store.reset("replay");
    expect(s.ctl.getState().step).toBe("idle");
    expect(s.intervals.size).toBe(0);
  });
});
