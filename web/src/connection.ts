// Glue between the network and the pure store. Everything that touches the outside world is
// injected, so tests can drive it with a fake socket and a fake fetch.
import { TownStore } from "./townStore";
import { MAX_EVENTS, snapshotIncludes } from "./store";
import type { ServerMessage, TownEvent } from "./types";

export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

export interface ConnectionDeps {
  apiUrl: string; // e.g. http://localhost:8000
  goalId?: () => string | null;
  openSocket: (url: string) => SocketLike;
  fetchJson: (url: string) => Promise<unknown>;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
}

export const wsUrl = (apiUrl: string) => apiUrl.replace(/^http/, "ws") + "/ws";

function isMessage(value: unknown): value is ServerMessage {
  const msg = value as Partial<ServerMessage> | null;
  if (!Array.isArray(msg?.events) || !msg.events.every((e) =>
    e && typeof e.id === "number" && typeof e.type === "string" &&
    typeof e.stream_id === "string" && typeof e.ts === "string" && e.payload && typeof e.payload === "object"
  )) return false;
  return msg.type === "events" || (msg.type === "snapshot" &&
    Array.isArray(msg.goals) && Array.isArray(msg.tasks) && Array.isArray(msg.workers) &&
    !!msg.queue && !!msg.stats && typeof msg.last_event_id === "string");
}

export class Connection {
  private socket: SocketLike | null = null;
  private retryTimer: unknown = null;
  private handshakeTimer: unknown = null;
  private refreshTimer: unknown = null;
  private attempt = 0;
  private refreshFailures = 0;
  private refreshing = false;
  private gapDuringRefresh: TownEvent | null = null;
  private sinceSnapshot = 0;
  private stopped = false;
  private handshake?: (ready: boolean) => void;

  /** The store is shared with the replay engine: the map reads it, whoever fills it. */
  constructor(
    private deps: ConnectionDeps,
    readonly store: TownStore = new TownStore(),
  ) {}

  get view() {
    return this.store.view;
  }

  /** For an automatic switch, leave the shared store with its current replay until we
   * have a valid snapshot. The controller switches sources synchronously before dispatch. */
  start(handshake?: (ready: boolean) => void) {
    if (this.socket || this.retryTimer !== null) return;
    this.handshake = handshake;
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.handshake = undefined;
    if (this.retryTimer !== null) this.deps.clearTimer(this.retryTimer);
    this.retryTimer = null;
    this.detach();
  }

  private detach() {
    if (this.handshakeTimer !== null) this.deps.clearTimer(this.handshakeTimer);
    if (this.refreshTimer !== null) this.deps.clearTimer(this.refreshTimer);
    this.handshakeTimer = this.refreshTimer = null;
    this.refreshing = false;
    this.refreshFailures = 0;
    this.gapDuringRefresh = null;
    const socket = this.socket;
    this.socket = null; // so its late onclose is ignored (it must not flip the status or retry)
    socket?.close();
  }

  private disconnected() {
    this.detach();
    if (this.handshake) {
      const notify = this.handshake;
      this.handshake = undefined;
      notify(false);
      return; // HealthMonitor owns the next attempt. Don't drop the replay.
    }
    this.store.setStatus("closed"); // the controller can switch to replay and stop us here
    if (!this.stopped) this.scheduleReconnect();
  }

  // The shared feed is bounded. A busy demo must not evict the visitor's own goal.
  private withGoal(url: string) {
    const id = this.deps.goalId?.();
    return id && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)
      ? `${url}?goal_id=${id}` : url;
  }

  private open() {
    if (!this.handshake) this.store.setStatus("connecting");
    let socket: SocketLike;
    try {
      socket = this.deps.openSocket(this.withGoal(wsUrl(this.deps.apiUrl)));
    } catch {
      this.disconnected();
      return;
    }
    this.socket = socket;
    // An open TCP connection alone cannot draw the town. A stalled proxy or a server
    // stuck building /ws's initial snapshot must still let the visitor see a recording.
    this.handshakeTimer = this.deps.setTimer(() => {
      if (this.socket === socket) this.disconnected();
    }, 15_000);
    socket.onmessage = (e) => {
      if (this.socket !== socket) return; // stopped (e.g. the page switched to a recording)
      let msg: unknown;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return this.disconnected();
      }
      if (!isMessage(msg)) return this.disconnected();
      if (this.handshake) {
        if (msg.type !== "snapshot") return this.disconnected();
        const notify = this.handshake;
        this.handshake = undefined;
        notify(true);
        if (this.socket !== socket) return;
      }
      this.handle(msg);
      if (msg.type === "snapshot" && this.socket === socket) {
        if (this.handshakeTimer !== null) this.deps.clearTimer(this.handshakeTimer);
        this.handshakeTimer = null;
        this.attempt = 0;
        this.store.setStatus("open");
      }
    };
    socket.onclose = socket.onerror = () => {
      if (this.socket === socket) this.disconnected();
    };
  }

  private scheduleReconnect() {
    // Exponential backoff 1s, 2s, 4s ... capped at 10s, so a down server is not hammered.
    const delay = Math.min(10_000, 1000 * 2 ** this.attempt++);
    this.retryTimer = this.deps.setTimer(() => {
      this.retryTimer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private handle(msg: ServerMessage) {
    // Keep a fresh graph before a flood pushes task creation out of the bounded log.
    // Idle sockets make no requests.
    this.sinceSnapshot = msg.type === "snapshot" ? 0 : this.sinceSnapshot + msg.events.length;
    const gap = this.store.dispatch(msg);
    if (gap || this.sinceSnapshot >= MAX_EVENTS * 0.7) {
      if (this.refreshing && msg.events.length) this.gapDuringRefresh = msg.events.at(-1)!;
      void this.refreshSnapshot();
    }
  }

  /** A gap during the request can be newer than the returned snapshot's stream cursor.
   * Coalesce these into a single follow-up and rate-limit retries if /state is down. */
  async refreshSnapshot() {
    const source = this.socket;
    if (!source || this.refreshing || this.refreshTimer !== null) return;
    this.refreshing = true;
    this.gapDuringRefresh = null;
    let retry = false;
    try {
      const snap = await this.deps.fetchJson(this.withGoal(`${this.deps.apiUrl}/state`));
      if (this.socket !== source) return;
      if (!isMessage(snap) || snap.type !== "snapshot") throw new Error("Missing snapshot");
      this.handle(snap);
      this.refreshFailures = 0;
      retry = !!this.gapDuringRefresh && !snapshotIncludes(snap)(this.gapDuringRefresh);
    } catch {
      if (this.socket !== source) return;
      if (++this.refreshFailures >= 3) return this.disconnected();
      retry = true;
    }
    if (this.socket !== source) return;
    this.refreshing = false;
    if (retry) {
      this.refreshTimer = this.deps.setTimer(() => {
        this.refreshTimer = null;
        if (this.socket === source) void this.refreshSnapshot();
      }, 2_000);
    }
  }
}
