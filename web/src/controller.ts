// Decides what feeds the one event store: a recorded trace or the live backend. Never both.
//
// Rules:
//  - First load: a recorded preset, playing at once (works with no backend at all).
//  - The backend is pinged in the background (health.ts). When it answers, and the visitor has
//    not picked anything yet, the page switches to live by itself.
//  - Every switch resets the store first, so recorded and live events never share a view.
//  - If the socket drops, play a recording while reconnecting. A manual replay choice wins.
import type { ApiResult, GoalApiResult } from "./api";
import type { Connection } from "./connection";
import type { HealthMonitor, HealthState } from "./health";
import type { Replayer, PlayState, ReplaySink } from "./replay";
import type { TownStore } from "./townStore";
import type { PresetInfo, Trace } from "./types";

export type Mode = "recorded" | "live";

export interface ControllerDeps {
  store: TownStore;
  health: HealthMonitor;
  loadIndex: () => Promise<PresetInfo[]>;
  loadTrace: (preset: string) => Promise<Trace>;
  makeReplayer: (trace: Trace, sink: ReplaySink, onChange: () => void) => Replayer;
  makeConnection: (store: TownStore) => Connection;
  submitGoal: (prompt: string, preset?: string) => Promise<GoalApiResult>;
}

export interface UiState {
  mode: Mode;
  goal?: { prompt: string; id: string | null };
  presets: PresetInfo[];
  preset: string | null;
  loading: boolean;
  error: string; // loading the presets or a trace failed
  notice: string; // a friendly message (429, fell back to a recording, ...)
  play: PlayState;
  speed: number;
  delivered: number;
  total: number;
  health: HealthState;
  healthReason: string;
  connecting?: boolean;
  wakeStartedAt: number; // health.startedAt, for the "waking (12s)" hint
  /** Empty when live controls work; otherwise the reason they are off (shown as a tooltip). */
  liveOffReason: string;
}

export const TOO_MANY = "The live demo has reached its limit for now. Pick a preset under Recorded presets to keep exploring.";

export class Controller {
  private mode: Mode = "recorded";
  private presets: PresetInfo[] = [];
  private preset: string | null = null;
  private loading = false;
  private error = "";
  private notice = "";
  private goal: UiState["goal"];
  private replayer: Replayer | null = null;
  private conn: Connection | null = null;
  private token = 0; // bumped on every switch: a slow trace load from before the switch is ignored
  private indexToken = 0;
  private speed = 1; // kept across presets
  private choseRecording = false;
  private pending: Connection | null = null;
  private listeners = new Set<() => void>();
  private cached: UiState;

  constructor(readonly deps: ControllerDeps) {
    this.cached = this.build();
    deps.health.subscribe(() => this.onHealth());
    deps.store.subscribe(() => this.onStore());
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getUi = () => this.cached;

  /** Load the preset list and start the first one. */
  async init() {
    const mine = ++this.indexToken;
    try {
      const presets = await this.deps.loadIndex();
      if (mine !== this.indexToken) return;
      this.presets = presets;
    } catch {
      if (mine !== this.indexToken) return;
      this.error = "Could not load the recorded traces.";
      return this.emit();
    }
    this.emit();
    if (this.mode === "recorded" && !this.preset && this.presets.length) {
      const initial = this.presets.find((p) => p.preset === "chaos-recovery")?.preset ?? this.presets[0].preset;
      await this.showPreset(initial);
    }
  }

  /** The visitor picked a recorded preset. */
  async selectPreset(id: string) {
    this.chooseRecording();
    await this.showPreset(id);
  }

  async goRecorded() {
    this.chooseRecording();
    if (this.mode === "live") await this.showPreset(this.preset ?? this.presets[0]?.preset ?? "chaos-recovery");
    else this.emit();
  }

  goLive() {
    if (this.mode === "live" || this.deps.health.state !== "connected") return;
    this.cancelPending();
    const conn = this.deps.makeConnection(this.deps.store);
    this.useLive(conn);
    conn.start();
  }

  private useLive(conn: Connection) {
    this.stopSources();
    this.choseRecording = false;
    this.token++;
    this.mode = "live";
    this.notice = "";
    this.error = "";
    this.loading = false;
    this.deps.store.reset(); // nothing recorded may remain in the view
    this.conn = conn;
    this.emit();
  }

  async submitPrompt(prompt: string, preset?: string): Promise<ApiResult | null> {
    if (this.mode !== "live" || !prompt.trim() || this.goal?.id === null) return null;
    const previous = this.goal;
    const pending = { prompt: prompt.trim(), id: null };
    this.goal = pending;
    this.notice = "";
    this.emit();
    const r = await this.deps.submitGoal(pending.prompt, preset);
    if (this.goal !== pending) return r; // switched modes during the request
    this.goal = r.ok && r.goalId ? { ...pending, id: r.goalId } : previous;
    if (!r.ok || this.mode === "live") this.report(r);
    return r;
  }

  // ---- playback (recorded mode) ----
  play() { this.chooseRecording(); this.replayer?.play(); }
  pause() { this.chooseRecording(); this.replayer?.pause(); }
  restart() { this.chooseRecording(); this.replayer?.restart(); }
  setSpeed(speed: number) {
    this.chooseRecording();
    this.speed = speed;
    this.replayer?.setSpeed(speed);
    this.emit();
  }

  /** Report a failed API call (kill, approve, ...) so a 429 gets the same friendly message. */
  report(r: ApiResult) {
    this.notice = r.ok ? "" : r.status === 429 ? `${r.message} ${TOO_MANY}`.trim() : r.message;
    this.emit();
  }

  clearNotice() {
    this.notice = "";
    this.emit();
  }

  dispose() {
    this.token++;
    this.indexToken++;
    this.goal = undefined;
    this.cancelPending();
    this.stopSources();
    this.deps.health.stop();
    this.mode = "recorded";
    this.preset = null;
  }

  // ---- internals ----
  private async showPreset(id: string) {
    if (!id) return;
    this.stopSources();
    const mine = ++this.token;
    this.mode = "recorded";
    this.preset = id;
    this.loading = true;
    this.error = "";
    this.deps.store.reset("replay");
    this.emit();
    let trace: Trace;
    try {
      trace = await this.deps.loadTrace(id);
      if (!Array.isArray(trace?.events)) throw new Error("not a trace");
    } catch {
      if (mine !== this.token) return;
      this.loading = false;
      this.error = "Could not load this recorded trace. Try another preset.";
      return this.emit();
    }
    if (mine !== this.token) return; // the visitor switched while it loaded
    this.loading = false;
    const sink: ReplaySink = {
      reset: () => this.deps.store.reset("replay"),
      push: (msg) => void this.deps.store.dispatch(msg),
    };
    this.replayer = this.deps.makeReplayer(trace, sink, () => this.emit());
    this.replayer.speed = this.speed;
    this.replayer.play();
  }

  private cancelPending() {
    this.pending?.stop();
    this.pending = null;
  }

  private chooseRecording() {
    this.cancelPending();
    this.choseRecording = true;
    this.notice = "";
    this.goal = undefined;
  }

  private stopSources() {
    this.replayer?.dispose();
    this.replayer = null;
    this.conn?.stop();
    this.conn = null;
  }

  private onHealth() {
    if (this.deps.health.state !== "connected") this.cancelPending();
    else if (this.mode === "recorded" && !this.choseRecording && !this.pending) {
      const conn = this.deps.makeConnection(this.deps.store);
      this.pending = conn;
      conn.start((ready) => {
        if (this.pending !== conn) return;
        this.pending = null;
        if (ready) this.useLive(conn);
        else this.deps.health.markLost();
      });
    }
    this.emit();
  }

  private onStore() {
    // The live socket closed (the backend went away): fall back to a recording.
    if (this.mode === "live" && this.deps.store.status === "closed") {
      this.notice = "The live backend disconnected. Playing a recording while we reconnect.";
      this.deps.health.markLost();
      void this.showPreset(this.preset ?? this.presets[0]?.preset ?? "chaos-recovery");
    }
  }

  private liveOffReason(): string {
    if (this.mode === "live") return "";
    switch (this.deps.health.state) {
      case "connected": return "You are watching a recorded trace. Switch to Live to use this.";
      case "waking": return "The live backend is waking up. This works once it is connected.";
      case "offline": return this.deps.health.reason || "The live backend is offline. Presets still work.";
    }
  }

  private build(): UiState {
    const r = this.replayer;
    return {
      mode: this.mode,
      goal: this.mode === "live" ? this.goal : undefined,
      presets: this.presets,
      preset: this.preset,
      loading: this.loading,
      error: this.error,
      notice: this.notice,
      play: r?.state ?? "idle",
      speed: this.speed,
      delivered: r?.next ?? 0,
      total: r?.events.length ?? 0,
      health: this.deps.health.state,
      healthReason: this.deps.health.reason,
      connecting: !!this.pending,
      wakeStartedAt: this.deps.health.startedAt,
      liveOffReason: this.liveOffReason(),
    };
  }

  private emit() {
    this.cached = this.build();
    this.listeners.forEach((fn) => fn());
  }
}
