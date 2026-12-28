// Accessible DOM controls for the Chaos & DLQ drawer, fallback approval cards, and bottom stats bar.
import { useEffect, useState } from "react";
import type { Api, ApiResult } from "./api";
import { workerPersona } from "./agentPersonas";
import type { DeadJob, PendingApproval, SceneSummary } from "./scene";

type Notify = (r: ApiResult) => void;

async function run(call: () => Promise<ApiResult>, notify: Notify) {
  notify(await call());
}

export function ChaosPanel(props: {
  api: Api;
  workerIds: string[];
  floodMax: number;
  serverRate?: number | null;
  notify: Notify;
  off?: string;
}) {
  const { api, workerIds, floodMax, serverRate, notify } = props;
  const off = props.off ?? "";
  const [target, setTarget] = useState("");
  const [rate, setRate] = useState(0);
  const [count, setCount] = useState<number | "">(Math.min(50, floodMax));
  const [savingRate, setSavingRate] = useState(false);
  const selected = target && workerIds.includes(target) ? target : "";
  useEffect(() => {
    if (selected !== target) setTarget(selected);
  }, [selected, target]);
  useEffect(() => {
    setCount((n) => n === "" ? n : Math.min(n, floodMax));
  }, [floodMax]);
  useEffect(() => {
    if (typeof serverRate === "number") setRate(serverRate);
  }, [serverRate]);
  const saveRate = async () => {
    if (savingRate || rate === (serverRate ?? 0)) return;
    setSavingRate(true);
    const r = await api.setFailureRate(rate);
    setSavingRate(false);
    if (!r.ok) setRate(serverRate ?? 0);
    notify(r);
  };
  const personas = workerIds.map(workerPersona);

  return (
    <section className="subpanel" aria-labelledby="chaos-h" title={off || undefined}>
      <div className="subhead">
        <h2 id="chaos-h">Chaos injection</h2>
        {off && <span className="tag">Live only</span>}
      </div>
      {off && <p className="muted off">{off}</p>}
      <div className="control-block">
        <label>
          <span>Worker</span>
          <select disabled={!!off} value={selected} onChange={(e) => setTarget(e.target.value)}>
            <option value="">random</option>
            {workerIds.map((id, i) => (
              <option key={id} value={id}>
                {personas[i]}{personas.indexOf(personas[i]) !== personas.lastIndexOf(personas[i]) && ` (${id})`}
              </option>
            ))}
          </select>
        </label>
        <div className="row compact">
          <button type="button" disabled={!!off || !workerIds.length} onClick={() => run(() => api.killWorker(selected || undefined), notify)}>
            Kill worker
          </button>
          <button type="button" disabled={!!off} onClick={() => run(() => api.startWorker(), notify)}>
            Start worker
          </button>
        </div>
      </div>
      <div className="control-block">
        <label>
          <span>Failure rate: <output>{Math.round(rate * 100)}%</output></span>
          <input
            type="range"
            disabled={!!off || savingRate}
            min={0}
            max={1}
            step={0.05}
            value={rate}
            onChange={(e) => setRate(Number(e.target.value))}
            onPointerUp={saveRate}
            onKeyUp={(e) => {
              if (/^(Arrow(Up|Right|Down|Left)|Home|End|Page(Up|Down))$/.test(e.key)) void saveRate();
            }}
          />
        </label>
      </div>
      <div className="control-block">
        <label>
          <span>Flood queue</span>
          <div className="row compact">
            <input
              type="number"
              disabled={!!off}
              min={1}
              max={floodMax}
              value={count}
              onChange={(e) => setCount(e.target.value === "" ? "" : Math.max(1, Math.min(floodMax, Math.trunc(Number(e.target.value)))))}
            />
            <button type="button" disabled={!!off || !count} onClick={() => count && run(() => api.flood(count), notify)}>
              Flood {count} mock jobs
            </button>
          </div>
        </label>
      </div>
    </section>
  );
}

export function DeadLetters(props: { jobs: DeadJob[]; api: Api; notify: Notify; off?: string }) {
  const { jobs, api, notify } = props;
  const off = props.off ?? "";
  return (
    <section className="subpanel" aria-labelledby="dlq-h">
      <div className="subhead">
        <h2 id="dlq-h">Dead-letter queue</h2>
        {jobs.length > 0 && <span className="count-badge bad">{jobs.length}</span>}
      </div>
      {jobs.length === 0 ? (
        <p className="muted">Nothing dead. Raise the failure rate to see jobs land here.</p>
      ) : (
        <ul className="list">
          {jobs.map((j) => (
            <li key={j.jobId}>
              <span title={j.error || j.type}>
                {j.type ?? "job"} <code>{j.jobId.slice(0, 8)}</code>
              </span>
              <button type="button" disabled={!!off} title={off || undefined} onClick={() => run(() => api.replay(j.jobId), notify)}>
                Replay
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Fallback approval cards when an approval task is not already shown inside the Blueprint DAG. */
export function ApprovalCards(props: {
  approvals: PendingApproval[];
  api: Api;
  notify: Notify;
  off?: string;
  spotlight?: string | null;
}) {
  const { approvals, api, notify, spotlight } = props;
  const off = props.off ?? "";
  if (approvals.length === 0) return null;
  return (
    <div className="approvals" role="region" aria-label="Approvals needed">
      {approvals.map((a) => (
        <article className={spotlight === a.taskId ? "card spotlight" : "card"} key={a.taskId}>
          {spotlight === a.taskId && <span className="spotlight-tag">Guided Demo · Click Approve</span>}
          <h3>Approval needed</h3>
          {a.goalId && <span className="muted mono">Goal {a.goalId.slice(0, 8)}</span>}
          <p>{a.name}</p>
          <div className="row compact">
            <button type="button" className="primary" disabled={!!off} title={off || undefined} onClick={() => run(() => api.approve(a.taskId), notify)}>
              Approve
            </button>
            <button type="button" disabled={!!off} title={off || undefined} onClick={() => run(() => api.reject(a.taskId), notify)}>
              Reject
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}

export function Legend(props: { summary: SceneSummary }) {
  const s = props.summary;
  const tripped = s.circuit === "tripped";
  return (
    <p className="stats-pill" role="status" aria-live="polite" data-testid="summary">
      <span className="stat-seg">
        <span className={`dot ${s.busy > 0 ? "busy" : "ok"}`} aria-hidden="true">●</span>{" "}
        <b>{s.workers}</b> workers ({s.busy} busy)
      </span>
      <span className="sep"> | </span>
      <span className={`stat-seg ${s.queue > 0 ? "warn-txt" : ""}`}>
        <b>{s.queue}</b> queued
      </span>
      <span className="sep"> | </span>
      <span className={`stat-seg ${s.done > 0 ? "good-txt" : ""}`}>
        <b>{s.done}</b> done
      </span>
      <span className="sep"> | </span>
      <span className={`stat-seg ${s.dead > 0 ? "bad-txt" : ""}`}>
        <b>{s.dead}</b> dead
      </span>
      <span className="sep"> | </span>
      <span className={`stat-seg ${tripped ? "bad-txt" : "good-txt"}`}>
        Circuit: <b>{tripped ? "TRIPPED" : "OK"}</b>
      </span>
      {s.approvals > 0 && (
        <>
          <span className="sep"> | </span>
          <span className="stat-seg ask-txt">
            <b>{s.approvals}</b> awaiting approval
          </span>
        </>
      )}
    </p>
  );
}
