import { describe, expect, it } from "vitest";
import { headline, narrate, stamp } from "./feed";
import type { Trace, TownEvent } from "./types";
import chaosRecovery from "../public/traces/chaos-recovery.json";
import dlq from "../public/traces/dlq-replay-approval.json";
import happyPath from "../public/traces/happy-path.json";
import retries from "../public/traces/retries.json";

let nextId = 1;
const ev = (type: string, payload: Record<string, unknown> = {}): TownEvent => ({
  id: nextId++, stream_id: `${nextId}-0`, type, payload, ts: new Date(1_000_000 + nextId * 500).toISOString(),
});
const TRACES: Record<string, unknown> = { "chaos-recovery": chaosRecovery, "dlq-replay-approval": dlq, "happy-path": happyPath, retries };
const trace = (name: string) => TRACES[name] as Trace;

describe("narrate", () => {
  it("names the task a job belongs to, through task.created and task.queued", () => {
    const lines = narrate([
      ev("task.created", { task_id: "t1", name: "Research" }),
      ev("task.queued", { task_id: "t1", job_id: "j1" }),
      ev("job.started", { worker: "worker-1", job_id: "j1" }),
      ev("job.succeeded", { worker: "worker-1", job_id: "j1" }),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      "Research is queued on the Redis stream.",
      "worker-1 picked up Research.",
      "worker-1 finished Research.",
    ]);
    expect(lines[2].tone).toBe("good");
  });

  it("tells a crash and its recovery: which job the dead worker held, and who reclaimed it", () => {
    const lines = narrate([
      ev("task.created", { task_id: "t2", name: "Outline" }),
      ev("task.queued", { task_id: "t2", job_id: "j2" }),
      ev("job.started", { worker: "worker-2", job_id: "j2" }),
      ev("worker.killed", { worker: "worker-2" }),
      ev("job.recovered", { job_id: "j2", previous_worker: "worker-2", new_worker: "worker-4" }),
    ]);
    const [, , crash, recover] = lines;
    expect(crash).toMatchObject({ tone: "crash", text: expect.stringContaining("killed in the middle of Outline") });
    expect(recover).toMatchObject({
      tone: "recover",
      text: "Lease expired: worker-4 reclaimed Outline from worker-2 (XAUTOCLAIM).",
    });
  });

  it("an idle worker that is killed is just killed", () => {
    expect(narrate([ev("worker.killed", { worker: "worker-3" })])[0].text).toBe("worker-3 was killed.");
  });

  it("retries, the DLQ and replay", () => {
    const lines = narrate([
      ev("job.retry_scheduled", { job_id: "j9", attempt: 2, delay: 0.283, error: "mock provider error 500" }),
      ev("job.dead", { job_id: "j9", attempts: 3 }),
      ev("job.replayed", { job_id: "j9" }),
    ]);
    expect(lines.map((l) => [l.tone, l.text])).toEqual([
      ["warn", "A mock job failed (mock provider error 500). Retry 2 in 0.3s with backoff."],
      ["bad", "A mock job gave up after 3 attempts and moved to the dead-letter queue."],
      ["recover", "A mock job was replayed from the dead-letter queue."],
    ]);
  });

  it("skips noise and the default 0% failure rate, but reports a change back to 0%", () => {
    const lines = narrate([
      ev("chaos.config", { failure_rate: 0 }),
      ev("job.progress", { job_id: "j1", percent: 50 }),
      ev("goal.started"),
      ev("task.succeeded", { task_id: "t1" }),
      ev("chaos.config", { failure_rate: 0.5 }),
      ev("chaos.config", { failure_rate: 0 }),
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      "The mock provider now fails 50% of calls.",
      "The mock provider now fails 0% of calls.",
    ]);
  });

  it("stamps each line with the time since the first event", () => {
    const lines = narrate([ev("chaos.config", { failure_rate: 0 }), ev("worker.started", { worker: "w" })]);
    expect(lines[0].atMs).toBe(500);
    expect(stamp(lines[0].atMs)).toBe("+0.5s");
    expect(stamp(75_000)).toBe("+1m15s");
  });

  it("the chaos-recovery trace reads as a story: crash, then recovery, then done", () => {
    const lines = narrate(trace("chaos-recovery").events);
    const tones = lines.map((l) => l.tone);
    const crash = tones.indexOf("crash");
    const recover = tones.indexOf("recover");
    expect(crash).toBeGreaterThan(-1);
    expect(recover).toBeGreaterThan(crash);
    expect(lines[recover].text).toContain("from worker-2 (XAUTOCLAIM)");
    expect(lines.at(-1)?.text).toBe("Goal complete: every task is built.");
    expect(lines.some((l) => l.tone === "ask")).toBe(true);
  });

  it("every recorded trace narrates without an empty or undefined line", () => {
    for (const name of ["happy-path", "retries", "chaos-recovery", "dlq-replay-approval"]) {
      for (const l of narrate(trace(name).events)) expect(l.text).not.toMatch(/undefined|null|^$/);
    }
  });
});

describe("headline", () => {
  it("keeps a recent crash as the caption over routine lines, then lets it go", () => {
    const routine = (n: number) => Array.from({ length: n }, (_, i) => ev("worker.started", { worker: `w${i}` }));
    const crash = ev("worker.killed", { worker: "worker-2" });
    expect(headline(narrate([crash, ...routine(3)]))?.tone).toBe("crash");
    expect(headline(narrate([crash, ...routine(4)]))?.text).toBe("w3 came online.");
    expect(headline([])).toBeNull();
  });
});
