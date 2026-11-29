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
  it("maps internal worker ids to number-free personas and prefers task role", () => {
    expect(formatWorkerName("worker-1")).toBe("Researcher");
    expect(formatWorkerName("worker-2")).toBe("Architect");
    expect(formatWorkerName("worker-2", "Designer")).toBe("Designer");
    expect(formatWorkerName("live-1")).toBe("Researcher");
    expect(formatWorkerName("worker-1")).not.toMatch(/\d/);
  });
});

describe("formatEventFeed", () => {
  it("formats real engine events newest-first and resolves task names and roles for jobs", () => {
    const events = [
      ev("task.created", { goal_id: "g1", task_id: "t1", name: "Draft checklist", role: "Designer" }),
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
    expect(feed[2].text).toContain("Designer committed Draft checklist");
    expect(feed[3].text).toContain("Designer reclaimed Draft checklist from Researcher");
    expect(feed[4].text).toBe("Researcher paused mid-job");
    expect(feed[5].text).toBe("Designer claimed Draft checklist");
  });
});
