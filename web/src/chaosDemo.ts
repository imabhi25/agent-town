// Orchestrates the 1-click "Guided Chaos Demo" using ONLY existing backend endpoints and the
// shared TownStore event stream: submit preset goal -> wait for active worker -> kill mid-job ->
// count down XAUTOCLAIM lease recovery -> spotlight approval gate -> completion.
import type { Api, ApiResult } from "./api";
import type { Mode } from "./controller";
import type { HealthState } from "./health";
import type { TownStore } from "./townStore";

export const DEMO_PRESET = "chaos-recovery";
export const LOCAL_LEASE_S = 15;
export const HOSTED_LEASE_S = 45;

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
  private unsubStore: () => void;
  private token = 0;
  private baselineEpoch = 0;
  private baselineEventId = 0;
  private killTriggered = false;
  private killedAtMs = 0;
  private recoveryTimer: unknown = null;

  constructor(private deps: ChaosDemoDeps) {
    this.unsubStore = deps.store.subscribe(() => this.onStoreChange());
  }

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
    this.baselineEventId = storeState.events.reduce((max, e) => Math.max(max, e.id), 0);
    this.killTriggered = false;
    this.killedAtMs = 0;
    this.stopTimer();

    this.setState({ ...INITIAL_STATE, step: "submitting" });

    const res = await this.deps.api.submitPresetGoal(DEMO_PRESET);
    if (runToken !== this.token) return;
    if (!res.ok) {
      this.deps.reportError?.(res);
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
      goalId: res.goalId ?? null,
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
    this.token++;
    this.stopTimer();
    this.unsubStore();
  }

  private onStoreChange() {
    if (!isDemoActive(this.state.step)) return;
    if (this.deps.store.state.epoch !== this.baselineEpoch) {
      this.reset();
      return;
    }
    this.scanStore();
  }

  private scanStore() {
    if (!isDemoActive(this.state.step) || this.state.step === "submitting") return;

    const { snapshot, events } = this.deps.store.state;
    const activeWorkers = new Set<string>(snapshot?.workers.map((w) => w.id) ?? []);
    for (const e of events) {
      if (e.type === "worker.started") {
        const w = str(e.payload.worker);
        if (w) activeWorkers.add(w);
      } else if (e.type === "worker.killed") {
        activeWorkers.delete(str(e.payload.worker));
      } else if (e.type === "job.started" || e.type === "job.progress") {
        const w = str(e.payload.worker);
        if (w) activeWorkers.add(w);
      }
    }

    let next = { ...this.state };
    const taskIds = new Set<string>();
    const jobIds = new Set<string>();
    const runningJobs = new Map<string, string>();
    const pendingApprovals = new Map<string, string>();
    let killCandidate: { workerId: string; jobId: string } | null = null;

    for (const e of events) {
      if (e.id <= this.baselineEventId) continue;
      const p = e.payload;

      if (!next.goalId && (e.type === "goal.created" || e.type === "task.created")) {
        const gid = str(p.goal_id);
        if (gid) next.goalId = gid;
      }

      const eventGoalId = str(p.goal_id);
      const matchesGoal = !next.goalId || !eventGoalId || eventGoalId === next.goalId;

      if (e.type === "task.created" && matchesGoal) {
        const tid = str(p.task_id);
        if (tid) taskIds.add(tid);
      } else if (e.type === "task.queued") {
        const tid = str(p.task_id);
        const jid = str(p.job_id);
        if (jid && (matchesGoal || taskIds.has(tid))) {
          jobIds.add(jid);
        }
      } else if (e.type === "goal.failed" && next.goalId && eventGoalId === next.goalId) {
        this.stopTimer();
        this.setState({
          ...next,
          step: "error",
          error: str(p.reason) || "The guided chaos demo goal failed.",
        });
        return;
      } else if (e.type === "job.started" || e.type === "job.progress") {
        const jid = str(p.job_id);
        const worker = str(p.worker);
        if (jid && worker && jobIds.has(jid)) {
          runningJobs.set(jid, worker);
          if (next.step === "waiting_job" && activeWorkers.has(worker) && !killCandidate) {
            killCandidate = { workerId: worker, jobId: jid };
          }
        }
        if (
          next.step === "recovering" &&
          e.type === "job.started" &&
          jid &&
          jid === next.killedJobId &&
          worker &&
          worker !== next.killedWorker
        ) {
          this.stopTimer();
          next = {
            ...next,
            step: "reclaimed",
            reclaimedBy: worker,
            recoverySeconds: this.elapsedRecovery(),
          };
        }
      } else if (e.type === "job.recovered") {
        const jid = str(p.job_id);
        const newWorker = str(p.new_worker);
        if (
          next.step === "recovering" &&
          (!next.killedJobId || jid === next.killedJobId) &&
          newWorker
        ) {
          this.stopTimer();
          next = {
            ...next,
            step: "reclaimed",
            reclaimedBy: newWorker,
            recoverySeconds: this.elapsedRecovery(),
          };
        }
      } else if (e.type === "job.succeeded") {
        const jid = str(p.job_id);
        const worker = str(p.worker);
        runningJobs.delete(jid);
        if (
          next.step === "recovering" &&
          jid &&
          jid === next.killedJobId &&
          worker &&
          worker !== next.killedWorker
        ) {
          this.stopTimer();
          next = {
            ...next,
            step: "reclaimed",
            reclaimedBy: worker,
            recoverySeconds: this.elapsedRecovery(),
          };
        }
      } else if (e.type === "job.dead" || e.type === "job.retry_scheduled") {
        runningJobs.delete(str(p.job_id));
      } else if (e.type === "task.awaiting_approval") {
        const tid = str(p.task_id);
        if (tid && (matchesGoal || taskIds.has(tid))) {
          pendingApprovals.set(tid, str(p.name) || "Approval required");
        }
      } else if (e.type === "task.approved") {
        const tid = str(p.task_id);
        pendingApprovals.delete(tid);
        if (next.step === "approval" && (!next.approvalTaskId || tid === next.approvalTaskId)) {
          next = { ...next, step: "finishing" };
        }
      } else if (e.type === "task.rejected") {
        const tid = str(p.task_id);
        pendingApprovals.delete(tid);
        if (next.step === "approval" && (!next.approvalTaskId || tid === next.approvalTaskId)) {
          next = {
            ...next,
            step: "complete",
            statusNote: "Approval rejected — goal halted cleanly.",
          };
        }
      } else if (e.type === "task.cancelled" || e.type === "task.failed") {
        pendingApprovals.delete(str(p.task_id));
      } else if (e.type === "task.succeeded") {
        const tid = str(p.task_id);
        pendingApprovals.delete(tid);
        if (next.step === "finishing" && next.approvalTaskId && tid === next.approvalTaskId) {
          next = { ...next, step: "complete" };
        }
      } else if (e.type === "goal.succeeded") {
        if (next.step === "finishing" && (!next.goalId || eventGoalId === next.goalId)) {
          next = { ...next, step: "complete" };
        }
      }
    }

    // Prefer an active currently-running job if the first candidate already finished in the same batch.
    if (next.step === "waiting_job" && !this.killTriggered) {
      let chosen: { workerId: string; jobId: string } | null = null;
      for (const [jobId, workerId] of runningJobs.entries()) {
        if (activeWorkers.has(workerId)) {
          chosen = { workerId, jobId };
          break;
        }
      }
      if (!chosen && killCandidate && activeWorkers.has(killCandidate.workerId)) {
        chosen = killCandidate;
      }
      if (chosen) {
        this.killTriggered = true;
        this.setState(next);
        void this.killMidJob(this.token, chosen.workerId, chosen.jobId, activeWorkers.size);
        return;
      }
    }

    // Surface the human approval gate once reached (also acts as a fallback if all tasks finished
    // before a worker could be killed).
    if (
      (next.step === "reclaimed" || next.step === "waiting_job" || next.step === "recovering") &&
      pendingApprovals.size > 0
    ) {
      const [taskId, taskName] = pendingApprovals.entries().next().value as [string, string];
      this.stopTimer();
      next = {
        ...next,
        step: "approval",
        approvalTaskId: taskId,
        approvalTaskName: taskName,
        statusNote:
          next.step === "waiting_job"
            ? "Tasks finished before a worker could be killed — click Approve to complete."
            : next.statusNote,
      };
    }

    if (this.changed(this.state, next)) {
      this.setState(next);
    }
  }

  private async killMidJob(runToken: number, workerId: string, jobId: string, activeCount: number) {
    // Make sure at least one surviving worker exists to perform XAUTOCLAIM recovery.
    if (activeCount < 2) {
      await this.deps.api.startWorker();
      if (runToken !== this.token) return;
    }

    const res = await this.deps.api.killWorker(workerId);
    if (runToken !== this.token) return;
    if (!res.ok) {
      this.deps.reportError?.(res);
      this.setState({
        ...this.state,
        step: "error",
        error: res.message || "Could not kill worker mid-job.",
      });
      return;
    }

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
