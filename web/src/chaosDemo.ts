// Orchestrates the 1-click "Guided Chaos Demo" using ONLY existing backend endpoints and the
// shared TownStore event stream: submit preset goal -> wait for active worker -> kill mid-job ->
// count down XAUTOCLAIM lease recovery -> spotlight approval gate -> completion.
import type { Api, ApiResult } from "./api";
import { deriveTown } from "./city3d/townModel";
import type { Mode } from "./controller";
import type { HealthState } from "./health";
import type { TownStore } from "./townStore";

export const DEMO_PRESET = "chaos-recovery";
export const LOCAL_LEASE_S = 15;

export type DemoStep =
  | "idle"
  | "prompt_live"
  | "submitting"
  | "waiting_job"
  | "recovering"
  | "reclaimed"
  | "approval"
  | "finishing"
  | "complete"
  | "error";

export function isDemoActive(step: DemoStep): boolean {
  return (
    step === "submitting" ||
    step === "waiting_job" ||
    step === "recovering" ||
    step === "reclaimed" ||
    step === "approval" ||
    step === "finishing"
  );
}

export interface DemoState {
  step: DemoStep;
  goalId: string | null;
  killedWorker: string | null;
  killedJobId: string | null;
  reclaimedBy: string | null;
  recoverySeconds: number | null;
  elapsedRecoverySeconds: number;
  approvalTaskId: string | null;
  approvalTaskName: string | null;
  statusNote: string;
  error: string;
}

const INITIAL_STATE: DemoState = {
  step: "idle",
  goalId: null,
  killedWorker: null,
  killedJobId: null,
  reclaimedBy: null,
  recoverySeconds: null,
  elapsedRecoverySeconds: 0,
  approvalTaskId: null,
  approvalTaskName: null,
  statusNote: "",
  error: "",
};

export interface ChaosDemoDeps {
  api: Pick<Api, "submitPresetGoal" | "killWorker" | "startWorker">;
  store: TownStore;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
  reportError?: (r: ApiResult) => void;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export class ChaosDemoController {
  private state: DemoState = { ...INITIAL_STATE };
  private listeners = new Set<() => void>();
  private unsubStore?: () => void;
  private token = 0;
  private baselineEpoch = 0;
  private killTriggered = false;
  private killedAtMs = 0;
  private recoveryTimer: unknown = null;

  constructor(private deps: ChaosDemoDeps) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = () => this.state;

  /** Start the guided demo, or prompt the user to switch to Live mode when on a recording. */
  async start(ctx: { mode: Mode; health: HealthState; socketOpen: boolean }): Promise<void> {
    if (isDemoActive(this.state.step)) return;
    if (ctx.mode !== "live") {
      if (ctx.health === "connected") {
        this.setState({ ...INITIAL_STATE, step: "prompt_live" });
      }
      return;
    }
    if (!ctx.socketOpen) return;

    const runToken = ++this.token;
    const storeState = this.deps.store.state;
    this.baselineEpoch = storeState.epoch;
    this.unsubStore ??= this.deps.store.subscribe(() => this.onStoreChange());
    this.killTriggered = false;
    this.killedAtMs = 0;
    this.stopTimer();

    if (!deriveTown(storeState).workers.some((w) => !w.gone)) {
      this.setState({ ...INITIAL_STATE, step: "error", error: "Start a worker in Chaos & DLQ before running the demo." });
      return;
    }
    this.setState({ ...INITIAL_STATE, step: "submitting" });

    const res = await this.deps.api.submitPresetGoal(DEMO_PRESET);
    if (runToken !== this.token) return;
    if (!res.ok || !res.goalId) {
      if (!res.ok) this.deps.reportError?.(res);
      this.setState({
        ...INITIAL_STATE,
        step: "error",
        error: res.message || "Could not start the guided chaos demo.",
      });
      return;
    }

    this.setState({
      ...this.state,
      step: "waiting_job",
      goalId: res.goalId,
    });
    this.scanStore();
  }

  /** Cancel a running demo or dismiss the banner back to idle. */
  cancel() {
    this.reset();
  }

  reset() {
    this.token++;
    this.killTriggered = false;
    this.killedAtMs = 0;
    this.stopTimer();
    if (this.state.step === "idle") return;
    this.setState({ ...INITIAL_STATE });
  }

  dispose() {
    this.reset();
    this.unsubStore?.();
    this.unsubStore = undefined;
  }

  private onStoreChange() {
    if (this.deps.store.state.epoch !== this.baselineEpoch) {
      this.reset();
      return;
    }
    this.scanStore();
  }

  private scanStore() {
    if (!isDemoActive(this.state.step) || this.state.step === "submitting") return;

    // Use the same snapshot + event fold as the map. Job IDs can arrive before
    // the POST returns, and unrelated visitors share the stream.
    const store = this.deps.store.state;
    const next = { ...this.state };
    const model = deriveTown(store, next.goalId);
    const workers = model.workers.filter((w) => !w.gone);

    if (next.step === "recovering" && next.killedJobId) {
      const job = model.tasks.find((t) => t.jobId === next.killedJobId);
      const recovery = store.events.find((e) => e.type === "job.recovered" &&
        e.payload.job_id === next.killedJobId && e.payload.previous_worker === next.killedWorker);
      const worker = str(recovery?.payload.new_worker) || job?.worker;
      if (worker && worker !== next.killedWorker) {
        this.stopTimer();
        next.step = "reclaimed";
        next.reclaimedBy = worker;
        next.recoverySeconds = this.elapsedRecovery();
      }
    }

    if (model.goalStatus === "failed" || model.tasks.some((t) => t.stoppedReason === "rejected")) {
      this.stopTimer();
      const reason = store.events.find((e) => e.type === "goal.failed" && e.payload.goal_id === next.goalId);
      const rejected = model.tasks.some((t) => t.stoppedReason === "rejected");
      this.setState({ ...next, step: "error", error: rejected
        ? "Approval rejected. The goal has stopped."
        : str(reason?.payload.reason) || "The guided chaos demo goal failed." });
      return;
    }
    if (model.goalStatus === "succeeded") {
      this.stopTimer();
      this.setState({ ...next, step: "complete", statusNote: "" });
      return;
    }

    const pending = model.tasks.find((t) => t.status === "awaiting_approval");
    if (pending) {
      this.stopTimer();
      next.step = "approval";
      next.approvalTaskId = pending.id;
      next.approvalTaskName = pending.name;
      if (!next.killedWorker) next.statusNote = "The tasks finished before a worker could be stopped.";
    } else if (next.step === "approval" && model.tasks.some((t) => t.id === next.approvalTaskId)) {
      next.step = "finishing";
      next.statusNote = "";
    } else if (next.step === "waiting_job" && !this.killTriggered) {
      const running = model.tasks.find((task) => task.status === "running" && task.jobId &&
        workers.some((worker) => worker.id === task.worker && worker.jobId === task.jobId));
      if (running?.worker && running.jobId) {
        this.killTriggered = true;
        void this.killMidJob(this.token, running.worker, running.jobId, workers.length);
      }
    }
    if (this.changed(this.state, next)) this.setState(next);
  }

  private async killMidJob(runToken: number, workerId: string, jobId: string, activeCount: number) {
    const waiting = () => runToken === this.token && this.state.step === "waiting_job";
    const fail = (res: ApiResult) => {
      this.deps.reportError?.(res);
      this.setState({ ...this.state, step: "error", error: res.message || "Could not stop the worker safely." });
    };
    if (activeCount < 2) {
      const backup = await this.deps.api.startWorker();
      if (!waiting()) return;
      if (!backup.ok) return fail(backup);
    }

    // The server checks the running job and worker token together under a lock.
    const res = await this.deps.api.killWorker(workerId, jobId);
    if (!waiting()) return;
    if (!res.ok) return fail(res);

    this.killedAtMs = this.deps.now();
    this.setState({
      ...this.state,
      step: "recovering",
      killedWorker: workerId,
      killedJobId: jobId,
      elapsedRecoverySeconds: 0,
    });
    this.startTimer(runToken);
    this.scanStore();
  }

  private elapsedRecovery(): number {
    if (!this.killedAtMs) return 0.1;
    return Math.max(0.1, (this.deps.now() - this.killedAtMs) / 1000);
  }

  private startTimer(runToken: number) {
    this.stopTimer();
    this.recoveryTimer = this.deps.setInterval(() => {
      if (runToken !== this.token || this.state.step !== "recovering") {
        this.stopTimer();
        return;
      }
      const elapsed = Math.max(0, (this.deps.now() - this.killedAtMs) / 1000);
      this.setState({ ...this.state, elapsedRecoverySeconds: elapsed });
    }, 250);
  }

  private stopTimer() {
    if (this.recoveryTimer !== null) {
      this.deps.clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private changed(a: DemoState, b: DemoState): boolean {
    return (
      a.step !== b.step ||
      a.goalId !== b.goalId ||
      a.killedWorker !== b.killedWorker ||
      a.killedJobId !== b.killedJobId ||
      a.reclaimedBy !== b.reclaimedBy ||
      a.recoverySeconds !== b.recoverySeconds ||
      a.elapsedRecoverySeconds !== b.elapsedRecoverySeconds ||
      a.approvalTaskId !== b.approvalTaskId ||
      a.approvalTaskName !== b.approvalTaskName ||
      a.statusNote !== b.statusNote ||
      a.error !== b.error
    );
  }

  private setState(next: DemoState) {
    this.state = next;
    this.listeners.forEach((fn) => fn());
  }
}
