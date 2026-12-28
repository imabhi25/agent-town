import { describe, expect, it } from "vitest";
import { HealthMonitor, OFFLINE_POLL_MS, PILL, WAKE_POLL_MS, WAKE_TIMEOUT_MS, compactStatus, wakeHint, type HealthResult } from "./health";

function setup(answer: () => HealthResult | "throw" = () => ({ ok: false })) {
  let t = 0;
  let id = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let pings = 0;
  const m = new HealthMonitor({
    ping: async () => {
      pings++;
      const a = answer();
      if (a === "throw") throw new Error("network");
      return a;
    },
    now: () => t,
    setTimer: (fn, ms) => (timers.set(id, { at: t + ms, fn }), id++),
    clearTimer: (x) => void timers.delete(x as number),
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    m,
    pings: () => pings,
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
        await flush();
      }
      t = end;
    },
    flush,
  };
}

describe("HealthMonitor", () => {
  it("ignores a response from a previous lifecycle", async () => {
    let up = true;
    const s = setup(() => ({ ok: up }));
    s.m.start();
    s.m.stop();
    up = false;
    s.m.start();
    await s.flush();
    expect(s.m.state).toBe("waking");
  });

  it("has the three pill texts", () => {
    expect(PILL).toEqual({
      waking: "Recorded Trace (Waking Live Backend...)",
      connected: "Live Backend Connected",
      offline: "Recorded Trace (Live Backend Offline)",
    });
  });

  it("starts waking and pings at once", async () => {
    const { m, pings, flush } = setup();
    m.start();
    expect(m.state).toBe("waking");
    await flush();
    expect(pings()).toBe(1);
    expect(m.state).toBe("waking");
  });

  it("becomes connected as soon as the backend answers, and stops polling", async () => {
    let up = false;
    const { m, pings, advance, flush } = setup(() => ({ ok: up }));
    m.start();
    await flush();
    up = true;
    await advance(WAKE_POLL_MS);
    expect(m.state).toBe("connected");
    const n = pings();
    await advance(120_000);
    expect(pings()).toBe(n);
  });

  it("polls every 5s while waking, then goes offline after 3 minutes", async () => {
    const { m, pings, advance, flush } = setup();
    m.start();
    await flush();
    await advance(WAKE_TIMEOUT_MS - 1);
    expect(m.state).toBe("waking");
    expect(WAKE_TIMEOUT_MS).toBe(180_000); // Render free cold starts can take ~2 minutes
    expect(pings()).toBe(WAKE_TIMEOUT_MS / WAKE_POLL_MS); // t=0,5,...,175
    await advance(WAKE_POLL_MS); // the ping at t=180 fails: time is up
    expect(m.state).toBe("offline");
  });

  it("keeps retrying every 15s when offline and connects when it comes back", async () => {
    let up = false;
    const { m, pings, advance, flush } = setup(() => ({ ok: up }));
    m.start();
    await flush();
    await advance(WAKE_TIMEOUT_MS);
    expect(m.state).toBe("offline");
    const before = pings();
    await advance(OFFLINE_POLL_MS);
    expect(pings()).toBe(before + 1);
    expect(m.state).toBe("offline");
    up = true;
    await advance(OFFLINE_POLL_MS);
    expect(m.state).toBe("connected");
  });

  it("treats a thrown error like no answer", async () => {
    const { m, flush } = setup(() => "throw");
    m.start();
    await flush();
    expect(m.state).toBe("waking");
  });

  it("an answer with live=false is offline, with a reason, and keeps polling", async () => {
    const { m, advance, flush } = setup(() => ({ ok: true, live: false }));
    m.start();
    await flush();
    expect(m.state).toBe("offline");
    expect(m.reason).toMatch(/free-tier/);
    await advance(OFFLINE_POLL_MS);
    expect(m.state).toBe("offline");
  });

  it("markLost sends a connected monitor back to looking for the backend", async () => {
    let up = true;
    const { m, advance, flush } = setup(() => ({ ok: up }));
    m.start();
    await flush();
    expect(m.state).toBe("connected");
    up = false;
    m.markLost();
    expect(m.state).toBe("offline");
    await advance(OFFLINE_POLL_MS);
    expect(m.state).toBe("offline");
    up = true;
    await advance(OFFLINE_POLL_MS);
    expect(m.state).toBe("connected");
  });

  it("notifies subscribers on every state change", async () => {
    const { m, flush } = setup(() => ({ ok: true }));
    const seen: string[] = [];
    m.subscribe(() => seen.push(m.state));
    m.start();
    await flush();
    expect(seen).toEqual(["waking", "connected"]); // start() always announces the (re)start
  });

  it("stop ends all polling", async () => {
    const { m, pings, advance, flush } = setup();
    m.start();
    await flush();
    m.stop();
    const n = pings();
    await advance(200_000);
    expect(pings()).toBe(n);
  });
});

describe("wake-up start and hint", () => {
  it("start() notifies listeners even when already waking, so the elapsed timer resets", async () => {
    const { m, advance } = setup();
    let calls = 0;
    m.subscribe(() => calls++);
    await advance(30_000);
    m.start();
    expect(calls).toBeGreaterThan(0);
    expect(m.startedAt).toBe(30_000);
    m.stop();
  });

  it("says how long it has been waking and uses calm copy after 120s", () => {
    expect(wakeHint("waking", 12_400)).toBe(
      "Waking the free server (12s). This usually takes under 2 minutes; the recorded trace plays meanwhile.",
    );
    expect(wakeHint("waking", -5)).toContain("(0s)");
    const calm = wakeHint("waking", 135_000);
    expect(calm).toContain("Still waking the free server (135s)");
    expect(calm).not.toContain("under 2 minutes");
  });

  it("explains offline, prefers the backend's reason, and gives concise status when connected", () => {
    expect(wakeHint("offline", 0)).toBe(
      "The free server has not answered yet. Still trying every 15 seconds; Live turns on by itself.",
    );
    expect(wakeHint("offline", 0, "Live mode is paused.")).toBe("Live mode is paused.");
    expect(wakeHint("connected", 99_000)).toBe("Live backend connected");
    expect(compactStatus("waking", 14_000)).toBe("Waking (14s)");
    expect(compactStatus("connected", 0)).toBe("Live");
    expect(compactStatus("offline", 0)).toBe("Offline");
  });
});
