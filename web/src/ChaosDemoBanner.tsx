// Slim floating top-center toast over the canvas when the Guided Chaos Demo is active.
import { HOSTED_LEASE_S, LOCAL_LEASE_S, isDemoActive, type DemoState, type DemoStep } from "./chaosDemo";
import { formatWorkerName } from "./eventFeed";

interface Props {
  demo: DemoState;
  onCancel: () => void;
  onReset: () => void;
  onRunAgain: () => void;
  onSwitchToLive: () => void;
}

const STEPS: { id: string; label: string }[] = [
  { id: "submit", label: "1. Submit goal" },
  { id: "kill", label: "2. Kill worker" },
  { id: "reclaim", label: "3. XAUTOCLAIM" },
  { id: "approve", label: "4. Approve" },
];

function stepStatus(current: DemoStep, index: number): "done" | "active" | "pending" {
  const rank: Record<DemoStep, number> = {
    idle: -1,
    prompt_live: -1,
    submitting: 0,
    waiting_job: 1,
    recovering: 2,
    reclaimed: 2,
    approval: 3,
    finishing: 3,
    complete: 4,
    error: -1,
  };
  const r = rank[current];
  if (r < 0) return "pending";
  if (r > index) return "done";
  if (r === index) return "active";
  return "pending";
}

function recoveryCallout(elapsed: number): string {
  if (elapsed <= LOCAL_LEASE_S) {
    const left = Math.max(0, Math.ceil(LOCAL_LEASE_S - elapsed));
    return `XAUTOCLAIM lease: ~${left}s left (${elapsed.toFixed(1)}s)`;
  }
  if (elapsed <= HOSTED_LEASE_S) {
    const left = Math.max(0, Math.ceil(HOSTED_LEASE_S - elapsed));
    return `Hosted 45s lease: ~${left}s left (${elapsed.toFixed(1)}s)`;
  }
  return `Waiting for XAUTOCLAIM sweep (${elapsed.toFixed(1)}s elapsed)`;
}

export function ChaosDemoBanner({ demo, onCancel, onReset, onRunAgain, onSwitchToLive }: Props) {
  if (demo.step === "idle") return null;

  if (demo.step === "prompt_live") {
    return (
      <section className="demo-toast prompt_live" role="region" aria-label="Guided Chaos Demo" data-testid="chaos-demo-banner">
        <div className="demo-head">
          <strong>Guided Chaos Demo</strong>
          <div className="demo-actions">
            <button type="button" className="primary" onClick={onSwitchToLive}>
              Switch to Live &amp; Run
            </button>
            <button type="button" onClick={onCancel}>
              Dismiss
            </button>
          </div>
        </div>
        <p className="demo-body" aria-live="polite">
          Guided Chaos Demo runs against real live workers. You are currently viewing a recorded replay.
        </p>
      </section>
    );
  }

  const active = isDemoActive(demo.step);

  return (
    <section
      className={`demo-toast ${demo.step}`}
      role="region"
      aria-label="Guided Chaos Demo"
      data-testid="chaos-demo-banner"
    >
      <div className="demo-head">
        <ol className="demo-steps" aria-label="Demo steps">
          {STEPS.map((s, idx) => (
            <li key={s.id} className={stepStatus(demo.step, idx)}>
              {s.label}
            </li>
          ))}
        </ol>
        <div className="demo-actions">
          {active ? (
            <button type="button" onClick={onCancel}>
              Cancel
            </button>
          ) : (
            <>
              <button type="button" className="primary" onClick={onRunAgain}>
                Run Again
              </button>
              <button type="button" onClick={onReset}>
                Reset
              </button>
            </>
          )}
        </div>
      </div>

      <div className="demo-body" aria-live="polite">
        {demo.step === "submitting" && (
          <p>Submitting sample goal (<code>chaos-recovery</code> preset, mock planner)…</p>
        )}
        {demo.step === "waiting_job" && (
          <p>Goal planned — waiting for a worker to pick up a task so we can kill it mid-job…</p>
        )}
        {demo.step === "recovering" && (
          <div className="demo-recovering">
            <span className="recovery-timer" data-testid="recovery-timer">
              {recoveryCallout(demo.elapsedRecoverySeconds)}
            </span>
            <p>
              Killed <strong>{formatWorkerName(demo.killedWorker ?? "")}</strong> mid-job. Pending until heartbeat expires, then another agent reclaims via <code>XAUTOCLAIM</code>.
            </p>
          </div>
        )}
        {demo.step === "reclaimed" && (
          <p>
            Recovered! <strong>{formatWorkerName(demo.reclaimedBy ?? "")}</strong> reclaimed the job via <code>XAUTOCLAIM</code>{" "}
            in {demo.recoverySeconds?.toFixed(1)}s. Finishing tasks until the approval gate…
          </p>
        )}
        {demo.step === "approval" && (
          <p>
            Human approval gate reached for <strong>{demo.approvalTaskName ?? "final task"}</strong>.
            Click <strong>Approve</strong> in the Blueprint card to finish.
            {demo.statusNote ? ` (${demo.statusNote})` : ""}
          </p>
        )}
        {demo.step === "finishing" && <p>Approved! Running the final task to completion…</p>}
        {demo.step === "complete" && (
          <p>
            {demo.statusNote
              ? demo.statusNote
              : `Demo complete — ${demo.killedWorker ? formatWorkerName(demo.killedWorker) : "agent"} paused mid-job, reclaimed by ${demo.reclaimedBy ? formatWorkerName(demo.reclaimedBy) : "another agent"} in ${demo.recoverySeconds?.toFixed(1) ?? "?"}s, and approved. 0 lost jobs, 1 stored result per task.`}
          </p>
        )}
        {demo.step === "error" && <p role="alert">{demo.error}</p>}
      </div>
    </section>
  );
}
