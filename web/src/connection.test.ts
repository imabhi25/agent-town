import { describe, expect, it } from "vitest";
import { Connection, wsUrl, type SocketLike } from "./connection";
import type { Snapshot, TownEvent } from "./types";

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {}
  close() { this.closed = true; this.onclose?.(); }
  send(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

const ev = (id: number): TownEvent => ({ id, stream_id: `${id}-0`, type: "t", payload: {}, ts: `2026-01-01T00:00:0${id}.000+00:00` });
const snap = (events: TownEvent[]): Snapshot => ({ type: "snapshot", goals: [], tasks: [], workers: [], queue: {}, stats: {}, events, last_event_id: "0-0" });

function setup(
  fetchImpl: (url: string) => Promise<unknown> = async () => snap([ev(1), ev(2), ev(3)]),
  goalId?: () => string | null,
) {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const fetched: string[] = [];
  const conn = new Connection({
    apiUrl: "http://api.test",
    goalId,
    openSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
    fetchJson: (url) => { fetched.push(url); return fetchImpl(url); },
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: (t) => {
      const at = timers.findIndex((timer) => timer === t);
      if (at !== -1) timers.splice(at, 1);
    },
  });
  return { conn, sockets, timers, fetched };
}

describe("Connection", () => {
  it("derives the ws url", () => {
    expect(wsUrl("http://x:8000")).toBe("ws://x:8000/ws");
    expect(wsUrl("https://x.onrender.com")).toBe("wss://x.onrender.com/ws");
  });

  it("pins the tab's current goal on reconnect and refresh, ignoring corrupt storage", async () => {
    let id = "11111111-2222-4333-8444-555555555555";
    const { conn, sockets, fetched } = setup(undefined, () => id);
    conn.start();
    expect(sockets[0].url).toBe(`ws://api.test/ws?goal_id=${id}`);
    id = "7e7164c6-6434-458d-b51b-8ce75599074f";
    await conn.refreshSnapshot();
    expect(fetched[0]).toBe(`http://api.test/state?goal_id=${id}`);
    id = "invalid&goal_id=unexpected";
    await conn.refreshSnapshot();
    expect(fetched[1]).toBe("http://api.test/state");
  });

  it("fetches /state once when a batch reports dropped events", async () => {
    const { conn, sockets, fetched } = setup();
    conn.start();
    sockets[0].onopen?.();
    sockets[0].send({ type: "events", events: [ev(1)], dropped: 5 });
    sockets[0].send({ type: "events", events: [ev(2)], dropped: 2 }); // while the first is in flight
    await new Promise((r) => setTimeout(r, 0));
    expect(fetched).toEqual(["http://api.test/state"]);
    expect(conn.view.events.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(conn.view.snapshot).not.toBeNull();
  });

  it("can fetch again after the first refresh finished", async () => {
    const { conn, sockets, fetched } = setup();
    conn.start();
    sockets[0].send({ type: "events", events: [ev(1)], dropped: 1 });
    await new Promise((r) => setTimeout(r, 0));
    sockets[0].send({ type: "events", events: [ev(2)], dropped: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetched).toHaveLength(2);
  });

  it("survives a failed /state fetch", async () => {
    const { conn, sockets } = setup(async () => { throw new Error("down"); });
    conn.start();
    sockets[0].send({ type: "events", events: [ev(1)], dropped: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(conn.view.events.map((e) => e.id)).toEqual([1]);
  });

  it("reconnects with backoff and merges the new snapshot without duplicates", () => {
    const { conn, sockets, timers } = setup();
    conn.start();
    sockets[0].onopen?.();
    sockets[0].send(snap([ev(1), ev(2)]));
    sockets[0].close(); // connection drops
    expect(conn.view.status).toBe("closed");
    expect(timers[0].ms).toBe(1000);
    timers[0].fn(); // reconnect timer fires
    expect(sockets).toHaveLength(2);
    sockets[1].send(snap([ev(2), ev(3)])); // server pushes a snapshot on connect
    sockets[1].onopen?.();
    expect(conn.view.status).toBe("open");
    expect(conn.view.events.map((e) => e.id)).toEqual([1, 2, 3]);
  });

  it("backs off 1s, 2s, 4s while the server stays down, then resets after a snapshot", () => {
    const { conn, sockets, timers } = setup();
    conn.start();
    for (const [i, delay] of [1000, 2000, 4000].entries()) {
      sockets[i].close();
      expect(timers.map((t) => t.ms)).toEqual([delay]);
      timers.shift()!.fn();
    }
    sockets[3].onopen?.();
    sockets[3].send(snap([]));
    sockets[3].close();
    expect(timers.map((t) => t.ms)).toEqual([1000]);
  });

  it("does not reconnect after stop()", () => {
    const { conn, sockets, timers } = setup();
    conn.start();
    conn.stop();
    expect(sockets[0].closed).toBe(true);
    expect(timers).toHaveLength(0);
  });

  it("recovers when a proxy accepts the socket but no snapshot arrives", () => {
    const { conn, sockets, timers } = setup();
    conn.start();
    sockets[0].onopen?.();
    expect(conn.view.status).toBe("connecting");
    expect(timers[0].ms).toBe(15_000);
    timers[0].fn();
    expect(sockets[0].closed).toBe(true);
    expect(conn.view.status).toBe("closed");
    expect(timers.map((t) => t.ms)).toEqual([1_000]);
    sockets[0].send(snap([ev(9)]));
    expect(conn.view.snapshot).toBeNull();
  });

  it("falls back to reconnect if creating a socket throws synchronously", () => {
    const conn = new Connection({
      apiUrl: "invalid",
      openSocket: () => { throw new Error("invalid URL"); },
      fetchJson: async () => null, setTimer: () => 1, clearTimer: () => {},
    });
    conn.start();
    expect(conn.view.status).toBe("closed");
    conn.stop();
  });

  it.each(["<h1>502</h1>", "null", '{"type":"snapshot","events":[]}', '{"type":"events","events":[{}]}'])(
    "closes a malformed stream once for %s", (data) => {
      const { conn, sockets, timers } = setup();
      conn.start();
      sockets[0].onmessage?.({ data });
      sockets[0].onerror?.();
      expect(sockets[0].closed).toBe(true);
      expect(timers.map((t) => t.ms)).toEqual([1_000]);
    },
  );

  it("repairs a second gap newer than an in-flight snapshot without polling during idle", async () => {
    const { conn, sockets, timers, fetched } = setup(async () => snap([ev(1)]));
    conn.start();
    sockets[0].send(snap([]));
    sockets[0].send({ type: "events", events: [ev(1)], dropped: 1 });
    sockets[0].send({ type: "events", events: [ev(4)], dropped: 2 });
    await Promise.resolve();
    expect(timers.map((t) => t.ms)).toEqual([2_000]);
    timers.shift()!.fn();
    await Promise.resolve();
    expect(fetched).toHaveLength(2);
    expect(timers).toHaveLength(0);
  });

  it("throttles failed refreshes and cancels queued work on a mode change", async () => {
    const { conn, sockets, timers, fetched } = setup(async () => { throw new Error("down"); });
    conn.start();
    sockets[0].send(snap([]));
    for (let i = 0; i < 12; i++) {
      sockets[0].send({ type: "events", events: [ev(i)], dropped: 1 });
      await Promise.resolve();
    }
    expect(fetched).toHaveLength(1);
    expect(timers.map((t) => t.ms)).toEqual([2_000]);
    conn.stop();
    expect(timers).toHaveLength(0);
  });

  it("gives up on a stale stream after three unavailable snapshots", async () => {
    const { conn, sockets, timers } = setup(async () => ({ status: "unavailable" }));
    conn.start();
    sockets[0].send(snap([]));
    sockets[0].send({ type: "events", events: [ev(1)], dropped: 1 });
    for (let i = 0; i < 2; i++) {
      await Promise.resolve();
      timers.shift()!.fn();
    }
    await Promise.resolve();
    expect(conn.view.status).toBe("closed");
    expect(sockets[0].closed).toBe(true);
    expect(timers.map((t) => t.ms)).toEqual([1_000]);
  });

  it("ignores a late open from a stopped source", () => {
    const { conn, sockets } = setup();
    conn.start();
    conn.stop();
    conn.store.reset("replay");
    sockets[0].onopen?.();
    expect(conn.store.status).toBe("replay");
  });

  it("refreshes the graph before a long flood pushes it out of the log", () => {
    const { conn, sockets, fetched } = setup();
    conn.start();
    const events = Array.from({ length: 400 }, (_, i) => ({ ...ev(1), id: i + 1 }));
    sockets[0].send({ type: "events", events });
    expect(fetched).toEqual(["http://api.test/state"]);
  });
});
