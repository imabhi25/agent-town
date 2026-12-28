// Right floating Blueprint card: color-coded DAG stages matching the district colors, task status,
// assigned worker role pill, and inline Approve / Reject buttons when an approval gate is active.
import { agentLabel, districtTitle } from "../agentPersonas";
import type { Api, ApiResult } from "../api";
import { ZONE_COLORS } from "./palette3d";
import type { BuildingStatus, TaskView, TownModel } from "./townModel";

const LABEL: Record<BuildingStatus, string> = {
  planned: "planned",
  queued: "queued",
  running: "building",
  retrying: "retrying",
  awaiting_approval: "needs approval",
  succeeded: "built",
  dead: "gave up",
};

export function formatElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const seconds = Math.round(s);
  return s < 59.95 ? `${s.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function taskStatusText(t: TaskView): string {
  if (t.stoppedReason) return t.stoppedReason;
  if (t.status === "running" && t.recovering) return "recovering (XAUTOCLAIM)";
  if (t.status === "retrying") return `retrying (attempt ${t.attempt})`;
  return LABEL[t.status];
}

export function PipelinePanel({
  model,
  demoPlanner = false,
  api,
  notify,
  off = "",
  spotlightApproval = null,
}: {
  model: TownModel;
  demoPlanner?: boolean;
  api?: Api;
  notify?: (r: ApiResult) => void;
  off?: string;
  spotlightApproval?: string | null;
}) {
  if (model.tasks.length === 0) return null;
  const built = model.tasks.filter((t) => t.status === "succeeded").length;
  const done = model.goalStatus === "succeeded";
  const elapsed =
    model.startedMs !== null && model.finishedMs !== null ? formatElapsed(model.finishedMs - model.startedMs) : null;

  const act = (fn: () => Promise<ApiResult>) => {
    if (!api) return;
    void fn().then((r) => notify?.(r));
  };

  return (
    <section className="panel blueprint" aria-labelledby="pipe-h" data-testid="pipeline">
      <div className="blueprint-head">
        <h2 id="pipe-h">Blueprint</h2>
        {demoPlanner && <span className="demo-planner">Demo planner</span>}
        <span className={done ? "blueprint-count done" : "blueprint-count"}>
          {done ? "Complete" : model.goalStatus === "failed" ? "Failed" : "Building"}
        </span>
      </div>
      {done && (
        <p className="banner" role="status">
          Town built{elapsed ? ` in ${elapsed}` : ""}: {built} {built === 1 ? "task" : "tasks"}
          {model.retries > 0 ? `, ${model.retries} ${model.retries === 1 ? "retry" : "retries"}` : ""}
        </p>
      )}
      <ol className="stages">
        {model.zones.map((z) => {
          const color = ZONE_COLORS[(z.zone - 1) % ZONE_COLORS.length];
          const groupDone = z.tasks > 0 && z.built === z.tasks;
          const stageName = z.label || districtTitle(z.zone);
          return (
            <li key={z.zone} className="stage-group">
              <span className="stage-head">
                <span className="zone-dot" style={{ background: color }} aria-hidden="true" />
                <span className="stage-name">{stageName}</span>
                {groupDone && <span className="count3d done">Done</span>}
              </span>
              <ul>
                {model.tasks
                  .filter((t) => t.zone === z.zone)
                  .map((t) => {
                    const cls = t.recovering ? "recovering" : t.status;
                    const needsApproval = t.status === "awaiting_approval";
                    const roleText = t.worker
                      ? agentLabel(t.worker, t.role)
                      : t.role || null;
                    return (
                      <li key={t.id} className={`task ${cls}`}>
                        <div className="task-row">
                          <span className="task-dot" style={{ borderColor: color }} aria-hidden="true" />
                          <span className="task-name">{t.name}</span>
                          {roleText && (
                            <span className={t.worker ? "worker-pill" : "worker-pill planned"}>
                              {roleText}
                            </span>
                          )}
                        </div>
                        <em className="task-status">{taskStatusText(t)}</em>
                        {needsApproval && api && (
                          <div
                            className={spotlightApproval === t.id ? "inline-approval spotlight" : "inline-approval"}
                            role="region"
                            aria-label="Approvals needed"
                          >
                            {spotlightApproval === t.id && (
                              <span className="spotlight-tag">Guided Demo · Click Approve</span>
                            )}
                            <div className="row compact">
                              <button
                                type="button"
                                className="primary"
                                disabled={!!off}
                                title={off || undefined}
                                onClick={() => act(() => api.approve(t.id))}
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                disabled={!!off}
                                title={off || undefined}
                                onClick={() => act(() => api.reject(t.id))}
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
