// Top bar pills, compact preset/playback controls, and prompt box.
import { useEffect, useState } from "react";
import type { ApiResult, PublicConfig } from "./api";
import { compactStatus, wakeHint } from "./health";
import { SPEEDS } from "./replay";
import type { UiState } from "./controller";

interface Actions {
  selectPreset: (id: string) => void;
  goLive: () => void;
  goRecorded: () => void;
  play: () => void;
  pause: () => void;
  restart: () => void;
  setSpeed: (s: number) => void;
  submitPrompt: (text: string, preset?: string) => Promise<ApiResult | null>;
}

/** Subtle status dot + compact label in the top floating pill bar. */
export function StatusPill({ ui, now = Date.now }: { ui: UiState; now?: () => number }) {
  const [t, setT] = useState(now);
  useEffect(() => {
    if (ui.health !== "waking") return;
    const id = setInterval(() => setT(now()), 1000);
    return () => clearInterval(id);
  }, [ui.health, now]);
  const elapsed = t - ui.wakeStartedAt;
  const label = ui.connecting ? "Connecting…" : compactStatus(ui.health, elapsed);
  const title = ui.connecting ? "Waiting for the live town snapshot" : wakeHint(ui.health, elapsed, ui.healthReason);
  return (
    <span className={`pill ${ui.health}`} role="status" data-testid="pill" title={title}>
      {label}
    </span>
  );
}

/** Optional calm wake hint shown cleanly when the backend is waking or offline. */
export function WakeNote({ ui, now = Date.now }: { ui: UiState; now?: () => number }) {
  const [t, setT] = useState(now);
  useEffect(() => {
    if (ui.health !== "waking") return;
    const id = setInterval(() => setT(now()), 1000);
    return () => clearInterval(id);
  }, [ui.health, now]);
  const text = ui.health === "connected" ? "" : wakeHint(ui.health, t - ui.wakeStartedAt, ui.healthReason);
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
      <button type="button" aria-pressed={!live} onClick={a.goRecorded}>
        Recorded
      </button>
      <button
        type="button"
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

export function PresetPicker({ ui, a }: { ui: UiState; a: Actions }) {
  const current = ui.presets.find((p) => p.preset === ui.preset);
  return (
    <section className="presets" aria-labelledby="presets-h">
      <div className="subhead">
        <h3 id="presets-h">Recorded presets</h3>
      </div>
      {ui.presets.length === 0 && !ui.error && <p className="muted">No recorded presets found.</p>}
      <div className="chip-row" role="group" aria-label="Preset traces">
        {ui.presets.map((p) => (
          <button
            type="button"
            key={p.preset}
            className={p.preset === "chaos-recovery" ? "chip featured" : "chip"}
            aria-pressed={ui.mode === "recorded" && ui.preset === p.preset}
            onClick={() => a.selectPreset(p.preset)}
          >
            {p.name}
          </button>
        ))}
      </div>
      {ui.mode === "recorded" && current && <p className="muted preset-desc">{current.description}</p>}
      {ui.mode === "recorded" && <Playback ui={ui} a={a} />}
      {ui.loading && <p className="muted" role="status">Loading the trace…</p>}
      {ui.error && <p className="notice" role="alert">{ui.error}</p>}
    </section>
  );
}

function Playback({ ui, a }: { ui: UiState; a: Actions }) {
  const playing = ui.play === "playing";
  return (
    <div className="playback" role="group" aria-label="Playback">
      <div className="playback-row">
        <button type="button" onClick={playing ? a.pause : a.play} disabled={ui.loading || ui.total === 0}>
          {playing ? "Pause" : ui.play === "ended" ? "Replay" : "Play"}
        </button>
        <button type="button" onClick={a.restart} disabled={ui.loading || ui.total === 0}>
          Restart
        </button>
        <div role="group" aria-label="Speed" className="speeds">
          {SPEEDS.map((s) => (
            <button type="button" key={s} aria-pressed={ui.speed === s} onClick={() => a.setSpeed(s)}>
              {s}x
            </button>
          ))}
        </div>
      </div>
      <div className="playback-meta">
        <progress max={ui.total || 1} value={ui.delivered} aria-label="Trace progress" />
        <span className="muted mono">
          {ui.delivered}/{ui.total}
        </span>
      </div>
    </div>
  );
}

export const EXAMPLE_PROMPTS = [
  "Launch a coffee brand",
  "Build a realtime chat app",
  "Plan a hackathon",
] as const;

export function LivePresets({ ui, a, presets }: { ui: UiState; a: Actions; presets: PublicConfig["presets"] }) {
  const [id, setId] = useState("");
  const selected = presets.find((p) => p.preset === id) ?? presets[0];
  const off = ui.liveOffReason || (ui.goal?.id === null ? "Submitting goal…" : "");
  if (!selected) return null;
  return (
    <form className="prompt" aria-label="Run a live preset" title={off || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        if (!off) void a.submitPrompt(selected.name, selected.preset);
      }}>
      <label htmlFor="live-preset">Live preset</label>
      <div className="prompt-row">
        <select id="live-preset" disabled={!!off} value={selected.preset} onChange={(e) => setId(e.target.value)}>
          {presets.map((p) => <option key={p.preset} value={p.preset}>{p.name}</option>)}
        </select>
        <button className="primary" type="submit" disabled={!!off}>Run preset</button>
      </div>
      {off && <p className="muted off">{off}</p>}
    </form>
  );
}

export function PromptBox({ ui, a }: { ui: UiState; a: Actions }) {
  const [text, setText] = useState("");
  const off = ui.liveOffReason || (ui.goal?.id === null ? "Submitting goal…" : "");
  const send = (goal: string, typed = false) => {
    const trimmed = goal.trim();
    if (!trimmed || off) return;
    void a.submitPrompt(trimmed).then((result) => {
      if (typed && result?.ok) setText((current) => current === goal ? "" : current);
    });
  };
  return (
    <form
      className="prompt"
      aria-label="Send a goal"
      title={off || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        send(text, true);
      }}
    >
      <label htmlFor="custom-goal">Custom goal</label>
      <div className="prompt-row">
        <input
          id="custom-goal"
          aria-describedby="shared-goals"
          value={text}
          maxLength={500}
          disabled={!!off}
          placeholder="Describe a goal…"
          onChange={(e) => setText(e.target.value)}
        />
        <button className="primary" type="submit" disabled={!!off || !text.trim()}>
          Plan it
        </button>
      </div>
      <p className="muted" id="shared-goals">Goals are shared. Use sample data.</p>
      <div className="prompt-chips" role="group" aria-label="Example prompts">
        {EXAMPLE_PROMPTS.map((example) => (
          <button
            key={example}
            type="button"
            className="chip example-chip"
            disabled={!!off}
            title={off || `Try: ${example}`}
            onClick={() => send(example)}
          >
            {example}
          </button>
        ))}
      </div>
      {off && <p className="muted off">{off}</p>}
    </form>
  );
}
