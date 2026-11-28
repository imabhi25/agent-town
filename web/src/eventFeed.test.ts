import { describe, expect, it } from "vitest";
import { formatEventFeed, formatWorkerName } from "./eventFeed";
import type { TownEvent } from "./types";

let seq = 1;
const ev = (type: string, payload: Record<string, unknown> = {}, ts = "2026-01-01T12:34:56Z"): TownEvent => ({
  id: seq++,
  stream_id: `${seq}-0`,
  type,
  payload,
  ts,
});

describe("formatWorkerName", () => {
  it("formats worker-N nicely and leaves custom ids intact", () => {
    expect(formatWorkerName("worker-2")).toBe("Worker 2");
    expect(formatWorkerName("live-1")).toBe("live-1");
  });
});

describe("formatEventFeed", () => {
  it("formats real engine events newest-first and resolves task names for jobs", () => {
    const events = [
      ev("task.created", { goal_id: "g1", task_id: "t1", name: "Draft checklist" }),
      ev("task.queued", { goal_id: "g1", task_id: "t1", job_id: "j1" }),
      ev("job.started", { job_id: "j1", worker: "worker-1" }),
      ev("worker.killed", { worker: "worker-1" }),
      ev("job.recovered", { job_id: "j1", previous_worker: "worker-1", new_worker: "worker-2" }),
      ev("job.succeeded", { job_id: "j1", worker: "worker-2" }),
      ev("task.awaiting_approval", { goal_id: "g1", task_id: "t2", name: "Publish" }),
      ev("task.approved", { goal_id: "g1", task_id: "t2" }),
    ];

    const feed = formatEventFeed(events);
    expect(feed.map((x) => x.tag)).toEqual(["APPROVAL", "APPROVAL", "COMMIT", "XAUTOCLAIM", "KILL", "CLAIM"]);
    expect(feed[0].tone).toBe("green");
    expect(feed[1].text).toContain("Publish");
    expect(feed[2].text).toContain("Worker 2 committed Draft checklist");
    expect(feed[3].text).toContain("Worker 2 reclaimed Draft checklist from Worker 1");
    expect(feed[4].text).toBe("Worker 1 killed mid-job");
    expect(feed[5].text).toBe("Worker 1 claimed Draft checklist");
  });
});
