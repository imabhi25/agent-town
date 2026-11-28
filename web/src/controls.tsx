import { useEffect, useState } from "react";
import { wakeHint } from "./health";
import { SPEEDS } from "./replay";
import type { Mode, UiState } from "./controller";
import type { TownEvent } from "./types";

const RECOVERY_PRESET = "chaos-recovery";

interface Actions {
  selectPreset: (id: string) => void;
  goLive: () => void;
  goRecorded: () => void;
  play: () => void;
  pause: () => void;
  restart: () => void;
  setSpeed: (s: number) => void;
  submitPrompt: (text: string) => Promise<unknown>;
}

export function StatusPill({ mode, connected }: { mode: Mode; connected: boolean }) {
  const live = mode === "live" && connected;
  return (
    <span className={`pill${live ? " connected" : ""}`} role="status" data-testid="mode">
      {mode === "recorded" ? "Recorded replay" : live ? "Live" : "Connecting to live"}
    </span>
  );
}

/** While the backend is not connected, show why and for how long. */
export function WakeNote({ ui, now = Date.now }: { ui: UiState; now?: () => number }) {
  const [t, setT] = useState(now);
  useEffect(() => {
    if (ui.health !== "waking") return;
    const id = setInterval(() => setT(now()), 1000);
    return () => clearInterval(id);
  }, [ui.health, now]);
  const text = wakeHint(ui.health, t - ui.wakeStartedAt, ui.healthReason);
  if (!text) return null;
  return (
    <p className={`wake-note ${ui.health}`} data-testid="wake-note" aria-live="polite">
      {text}
    </p>
  );
}

export function ModeBar({ ui, a }: { ui: UiState; a: Actions }) {
  const live = ui.mode === "live";
  return (
    <div className="modebar" role="group" aria-label="What the map shows">
      <button aria-pressed={!live} onClick={a.goRecorded}>
        Recorded
      </button>
      <button
        aria-pressed={live}
        disabled={ui.health !== "connected"}
        title={ui.health === "connected" ? undefined : "The live backend is not connected yet."}
        onClick={a.goLive}
      >
        Live
      </button>
    </div>
  );
}

export function RecoveryIntro({ ui, a }: { ui: UiState; a: Actions }) {
  const available = ui.presets.some((p) => p.preset === RECOVERY_PRESET);
  if (!available) return null;
  const selected = ui.mode === "recorded" && ui.preset === RECOVERY_PRESET;
  return (
    <section className="recovery-intro" aria-labelledby="recovery-title">
      <h2 id="recovery-title">Worker recovery</h2>
      <p>See a second worker pick up the same job after the first one stops.</p>
      <button
        className={selected ? "recovery-action" : "primary recovery-action"}
        disabled={selected && ui.loading}
        onClick={() => selected && !ui.error ? a.restart() : a.selectPreset(RECOVERY_PRESET)}
      >
        {selected && !ui.error ? "Restart recovery" : "Watch worker recovery"}
        {selected && !ui.error ? <span aria-hidden="true">↻</span> : <span className="play-icon" aria-hidden="true" />}
      </button>
    </section>
  );
}

export function PresetPicker({ ui, a, events = [] }: { ui: UiState; a: Actions; events?: TownEvent[] }) {
  const current = ui.presets.find((p) => p.preset === ui.preset);
  const recorded = ui.mode === "recorded";
  const recovery = recorded && ui.preset === RECOVERY_PRESET;
  const alternatives = ui.presets.filter((p) => p.preset !== RECOVERY_PRESET);
  return (
    <section className="panel presets" aria-label="Recorded scenarios">
      {ui.presets.length === 0 && !ui.error && <p className="muted">No recorded presets found.</p>}
      {recorded && current && !recovery && (
        <>
          <h2>{current.name}</h2>
          <p className="muted">{current.description}</p>
        </>
      )}
      {recovery && <RecoveryTimeline events={events} />}
      {recorded && ui.total > 0 && <Playback ui={ui} a={a} showRestart={!recovery} />}
      {ui.loading && <p className="muted" role="status">Loading the trace…</p>}
      {ui.error && <p className="notice" role="alert">{ui.error}</p>}
      {alternatives.length > 0 && (
        <details className="more-scenarios">
          <summary>More scenarios</summary>
          <div className="scenario-options" role="group" aria-label="Preset traces">
            {alternatives.map((p) => (
              <button
                key={p.preset}
                aria-pressed={recorded && ui.preset === p.preset}
                onClick={() => a.selectPreset(p.preset)}
              >
                {p.name}
              </button>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

function RecoveryTimeline({ events }: { events: TownEvent[] }) {
  const running = new Map<string, string>();
  let stopped = "";
  let job = "";
  let replacement = "";
  let saved = false;
  for (const { type, payload } of events) {
    const { worker, job_id: id, previous_worker: previous, new_worker: next } = payload;
    if (typeof worker === "string" && typeof id === "string") {
      if (type === "job.started") running.set(worker, id);
      if (["job.succeeded", "job.retry_scheduled", "job.dead"].includes(type) && running.get(worker) === id) {
        running.delete(worker);
      }
    }
    if (type === "worker.killed" && !job && typeof worker === "string") {
      const interrupted = running.get(worker);
      if (interrupted) {
        stopped = worker;
        job = interrupted;
      }
      running.delete(worker);
    }
    if (job && id === job && type === "job.recovered" && previous === stopped && typeof next === "string") {
      replacement = next;
    }
    if (replacement && id === job && type === "job.succeeded") saved = true;
  }

  const steps = [
    { label: "Worker stopped", detail: stopped },
    { label: "Job reclaimed", detail: replacement },
    { label: "Result saved", detail: saved ? "Stored in PostgreSQL" : "" },
  ];
  const current = saved ? 2 : replacement ? 1 : stopped ? 0 : -1;
  return (
    <div className="recovery-timeline">
      <h2>Recovery timeline</h2>
      {job && <p className="job-reference">Job <code title={job}>{job.slice(0, 8)}</code></p>}
      <ol aria-label="Recovery milestones">
        {steps.map(({ label, detail }, index) => (
          <li key={label} aria-current={index === current ? "step" : undefined} data-reached={Boolean(detail)}>
            <span className="milestone-dot" aria-hidden="true" />
            <span>{label}{detail && <small>{detail}</small>}</span>
            <span className="sr-only">{detail ? "Reached" : "Waiting"}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Playback({ ui, a, showRestart }: { ui: UiState; a: Actions; showRestart: boolean }) {
  const playing = ui.play === "playing";
  return (
    <div className="row playback" role="group" aria-label="Playback">
      <button onClick={playing ? a.pause : a.play} disabled={ui.loading || ui.total === 0}>
        {playing ? "Pause" : ui.play === "ended" ? "Replay" : "Play"}
      </button>
      {showRestart && (
        <button onClick={a.restart} disabled={ui.loading || ui.total === 0}>Restart</button>
      )}
      <div role="group" aria-label="Speed" className="speeds">
        {SPEEDS.map((s) => (
          <button key={s} aria-pressed={ui.speed === s} onClick={() => a.setSpeed(s)}>
            {s}x
          </button>
        ))}
      </div>
      <div className="playback-progress">
        <progress max={ui.total || 1} value={ui.delivered} aria-label="Trace progress" />
        <span className="muted">{ui.delivered}/{ui.total} events</span>
      </div>
    </div>
  );
}

export function PromptBox({ ui, a }: { ui: UiState; a: Actions }) {
  const [text, setText] = useState("");
  const off = ui.liveOffReason;
  return (
    <form
      className="panel prompt"
      aria-label="Send a goal"
      title={off || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) void a.submitPrompt(text).then(() => setText(""));
      }}
    >
      <label>
        Your own goal
        <input
          value={text}
          maxLength={500}
          disabled={!!off}
          placeholder="e.g. Plan a weekend in Lisbon"
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <button className="primary" type="submit" disabled={!!off || !text.trim()}>
        Plan it
      </button>
      {off && <p className="muted off">{off}</p>}
    </form>
  );
}
