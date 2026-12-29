// Full-viewport 100% light-mode Blueprint architectural workspace:
//   - Top floating frosted-white pill bar (Recorded | Live, 3D | 2D, Run Chaos Demo, status dot, GitHub)
//   - Slim top-center floating ChaosDemoBanner toast when active
//   - Left floating white panel (~285px) with Demo tab (presets, playback, Live Event Stream) & Chaos & DLQ tab
//   - Right floating white Blueprint card (~250px) with color-coded DAG & inline approvals
//   - Bottom single-line frosted stats pill + bottom-right zoom controls
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createApi, parseConfig, type PublicConfig } from "./api";
import { ChaosDemoController, isDemoActive } from "./chaosDemo";
import { ChaosDemoBanner } from "./ChaosDemoBanner";
import { CityMap } from "./CityMap";
import { deriveTown } from "./city3d/townModel";
import { defaultView, parseViewOverride, prefersReducedMotion, supportsWebGL2, type ViewMode } from "./city3d/webgl";
import { Connection } from "./connection";
import { Controller } from "./controller";
import { LivePresets, ModeBar, PresetPicker, PromptBox, StatusPill } from "./controls";
import { formatEventFeed } from "./eventFeed";
import { GoalResults, planSummary } from "./GoalResults";
import { HealthMonitor } from "./health";
import { Replayer } from "./replay";
import { TownStore } from "./townStore";
import type { PresetInfo, Trace } from "./types";
import "./styles.css";

const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) || "http://localhost:8000").replace(/\/+$/, "");
const GOAL_KEY = `agent-town.goal:${API_URL}`;
function savedGoalId() {
  try { return sessionStorage.getItem(GOAL_KEY); } catch { return null; }
}
const timers = {
  setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimer: (t: unknown) => clearTimeout(t as number),
};

async function getJson<T>(url: string, timeoutMs?: number): Promise<T> {
  const r = await fetch(url, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined);
  if (!r.ok) throw new Error(String(r.status));
  return r.json() as Promise<T>;
}

export function App() {
  const api = useMemo(() => createApi(API_URL), []);
  const ctl = useMemo(() => {
    const store = new TownStore();
    const health = new HealthMonitor({
      ping: async () => {
        // Allow a normal cold start to finish before aborting and starting over.
        const body = await getJson<{ status?: string; live?: boolean }>(`${API_URL}/healthz`, 45_000);
        return { ok: body.status === "ok", live: body.live };
      },
      now: () => Date.now(),
      ...timers,
    });
    return new Controller({
      store,
      health,
      loadIndex: () => getJson<PresetInfo[]>("/traces/index.json"),
      loadTrace: (id) => getJson<Trace>(`/traces/${encodeURIComponent(id)}.json`),
      makeReplayer: (trace, sink, onChange) =>
        new Replayer(trace, sink, { now: () => performance.now(), ...timers }, onChange),
      makeConnection: (s) =>
        new Connection(
          {
            apiUrl: API_URL,
            goalId: savedGoalId,
            openSocket: (url) => new WebSocket(url) as never,
            fetchJson: (url) => getJson(url, 15_000),
            ...timers,
          },
          s,
        ),
      submitGoal: (prompt, preset) => preset ? api.submitPresetGoal(preset) : api.submitGoal(prompt),
    });
  }, [api]);

  useEffect(() => {
    ctl.deps.health.start();
    void ctl.init();
    return () => ctl.dispose();
  }, [ctl]);

  const chaosDemo = useMemo(
    () =>
      new ChaosDemoController({
        api,
        store: ctl.deps.store,
        now: () => Date.now(),
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (id) => window.clearInterval(id as number),
        reportError: (r) => ctl.report(r),
      }),
    [api, ctl],
  );
  useEffect(() => () => chaosDemo.dispose(), [chaosDemo]);
  const demo = useSyncExternalStore(chaosDemo.subscribe, chaosDemo.getState);
  const pendingLiveDemo = useRef(false);

  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  const webgl2 = useMemo(() => supportsWebGL2(), []);
  const [view, setView] = useState<ViewMode>(() =>
    defaultView({ webgl2, reducedMotion: prefersReducedMotion(), override: parseViewOverride(location.search) }),
  );
  const [viewNotice, setViewNotice] = useState("");
  const [leftTab, setLeftTab] = useState<"demo" | "chaos">("demo");
  const ui = useSyncExternalStore(ctl.subscribe, ctl.getUi);

  useEffect(() => {
    if (ui.health !== "connected") return;
    let live = true;
    let retry: number | undefined;
    const load = async () => {
      try {
        const body = await getJson<unknown>(`${API_URL}/config`, 10_000);
        if (!live) return;
        setConfig(parseConfig(body));
        setConfigError(false);
      } catch {
        if (!live) return;
        setConfigError(true);
        retry = window.setTimeout(load, 5_000);
      }
    };
    void load();
    return () => {
      live = false;
      window.clearTimeout(retry);
    };
  }, [ui.health]);

  const store = useSyncExternalStore(ctl.deps.store.subscribe, ctl.deps.store.getView);
  const feed = useMemo(() => formatEventFeed(store.events), [store.events]);
  const ready = ui.mode === "live" && store.status === "open" && !!store.snapshot;
  const off = ui.liveOffReason || (ready ? "" : "Connecting to the live event stream…");
  const chaosOff = config?.embeddedWorkers === false ? "Chaos controls need workers running inside the API." : "";

  useEffect(() => {
    if (!pendingLiveDemo.current) return;
    if (ready && !chaosOff) {
      pendingLiveDemo.current = false;
      void chaosDemo.start({ mode: ui.mode, health: ui.health, socketOpen: true });
    } else if (ui.mode === "recorded" || chaosOff) {
      pendingLiveDemo.current = false;
    }
  }, [chaosDemo, ready, chaosOff, ui.health, ui.mode]);

  const demoRunning = isDemoActive(demo.step);
  const inputUi = { ...ui, liveOffReason: off || (demoRunning ? "Finish or cancel the guided demo first." : "") };
  const submitted = ui.mode !== "live" ? undefined
    : demoRunning || demo.goalId
      ? { id: demo.goalId, prompt: "Chaos recovery — pause mid-job, XAUTOCLAIM, approve" }
      : ui.goal;
  // The event stream is shared. Remember only this tab's last accepted ID, never the prompt.
  const [lastGoalId, setLastGoalId] = useState(savedGoalId);
  useEffect(() => {
    if (!submitted?.id) return;
    setLastGoalId(submitted.id);
    try { sessionStorage.setItem(GOAL_KEY, submitted.id); } catch { /* storage can be disabled */ }
  }, [submitted?.id]);
  const remembered = ui.mode === "live" && lastGoalId
    ? store.snapshot?.goals.find((g) => g.id === lastGoalId) : null;
  const goal = submitted ?? (remembered && typeof remembered.prompt === "string"
    ? { id: lastGoalId, prompt: remembered.prompt } : undefined);
  const model = useMemo(() => deriveTown(store, goal?.id), [store.events, store.snapshot, goal?.id]);
  const snapshotGoal = store.snapshot?.goals.find((g) => g.id === model.goalId);
  const plan = store.events.find((e) =>
    e.type === "goal.planned" && e.payload.goal_id === model.goalId
  )?.payload;
  const source = plan?.source ?? snapshotGoal?.plan_source;
  const planNote = ui.mode === "live"
    ? planSummary(source, plan?.fallback_reason ?? snapshotGoal?.fallback_reason,
      plan?.used_backup ?? snapshotGoal?.used_backup) : "";
  const failed = model.goalStatus === "failed";
  const planning = (!!goal || !!model.goalId) && !failed && !model.tasks.length && !source;
  const demoDisabled =
    demoRunning || !!chaosOff || ui.goal?.id === null ||
    (ui.mode === "live" && !ready) ||
    (ui.mode === "recorded" && ui.health !== "connected");
  const demoTitle = chaosOff || (demoRunning
    ? "Guided chaos demo is currently running."
    : ui.mode === "recorded"
      ? ui.health === "connected"
        ? "Currently in recorded-replay mode. Click to switch to Live mode and run the guided chaos demo."
        : ui.health === "waking"
          ? "Currently in recorded-replay mode while the live backend wakes up. Switch to Live once connected."
          : "Currently in recorded-replay mode because the live backend is offline. Switch to Live when connected."
      : !ready
        ? "Connecting to the live event stream…"
        : "Submit a goal, kill a worker mid-job, watch XAUTOCLAIM recovery, and approve to finish.");

  const actions = {
    selectPreset: (id: string) => { pendingLiveDemo.current = false; chaosDemo.reset(); void ctl.selectPreset(id); },
    goLive: () => { if (ui.mode !== "live") chaosDemo.reset(); ctl.goLive(); },
    goRecorded: () => { pendingLiveDemo.current = false; chaosDemo.reset(); void ctl.goRecorded(); },
    play: () => ctl.play(),
    pause: () => ctl.pause(),
    restart: () => ctl.restart(),
    setSpeed: (s: number) => ctl.setSpeed(s),
    submitPrompt: (t: string, preset?: string) => {
      if (inputUi.liveOffReason) return Promise.resolve(null);
      chaosDemo.reset();
      return ctl.submitPrompt(t, preset);
    },
  };

  const startDemo = () => {
    if (demoDisabled) return;
    ctl.clearNotice();
    void chaosDemo.start({ mode: ui.mode, health: ui.health, socketOpen: ready });
  };

  const currentPreset = ui.presets.find((p) => p.preset === ui.preset);

  return (
    <main className="workspace">
      <header className="top-pill">
        <ModeBar ui={ui} a={actions} />
        <div className="modebar" role="group" aria-label="View">
          <button
            type="button"
            aria-pressed={view === "3d"}
            disabled={!webgl2}
            title={webgl2 ? undefined : "This device has no WebGL2, so only the 2D map is available."}
            onClick={() => setView("3d")}
          >
            3D
          </button>
          <button type="button" aria-pressed={view === "2d"} onClick={() => setView("2d")}>
            2D
          </button>
        </div>
        <button
          type="button"
          className="chaos-demo-btn"
          data-testid="run-chaos-demo"
          disabled={demoDisabled}
          title={demoTitle}
          onClick={startDemo}
        >
          {demoRunning ? "Demo Running…" : "Run Chaos Demo"}
        </button>
        <StatusPill ui={ui} />
        <a
          className="gh-icon"
          href="https://github.com/imabhi25/agent-town"
          target="_blank"
          rel="noreferrer"
          aria-label="View on GitHub"
          title="View on GitHub"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
          </svg>
        </a>
      </header>

      <div className="toast-stack">
        <ChaosDemoBanner
          demo={demo}
          leaseSeconds={config?.leaseSeconds}
          onCancel={() => {
            pendingLiveDemo.current = false;
            chaosDemo.cancel();
          }}
          onReset={() => {
            pendingLiveDemo.current = false;
            chaosDemo.reset();
          }}
          onRunAgain={startDemo}
          onSwitchToLive={() => {
            pendingLiveDemo.current = true;
            chaosDemo.reset();
            ctl.goLive();
          }}
        />
        {ui.notice && (
          <p className="notice toast-notice" role="alert" data-testid="notice">
            {ui.notice}
            <button type="button" aria-label="Dismiss notice" onClick={() => ctl.clearNotice()}>×</button>
          </p>
        )}
        {viewNotice && (
          <p className="notice toast-notice" role="status" data-testid="view-notice">
            {viewNotice}
            <button type="button" aria-label="Dismiss view notice" onClick={() => setViewNotice("")}>×</button>
          </p>
        )}
      </div>

      <CityMap
        model={model}
        planning={planning}
        failed={failed}
        demoPlanner={ui.mode === "live" && (source === "mock" || source === "fallback")}
        view={view}
        onViewFail={(why) => {
          setViewNotice(why);
          setView("2d");
        }}
        state={store}
        api={api}
        off={off}
        chaosOff={chaosOff}
        floodMax={config?.floodMax}
        notify={(r) => ctl.report(r)}
        spotlightApproval={demo.step === "approval" ? demo.approvalTaskId : null}
        renderLeftPanel={({ overlay, chaosControls, dlqControls }) => (
          <aside className="panel panel-left" aria-label="Controls and event log">
            <header className="brand">
              <div className="brand-head">
                <div>
                  <h1>Agent Town</h1>
                  <p className="brand-sub">Distributed Job Engine</p>
                </div>
                <span className="mode-chip" data-testid="mode">
                  {ui.mode === "live" ? store.status === "open" ? "Live stream" : "Connecting…" : "Trace replay"}
                </span>
              </div>
              <a className="proof" href="https://github.com/imabhi25/agent-town#checked-under-crashes"
                target="_blank" rel="noreferrer">
                <span><b>10,000</b> jobs</span>
                <span><b>759</b> crashes</span>
                <span><b>0</b> lost</span>
                <span className="proof-link">TLA+ model checked <strong>GitHub{" "}
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path d="M2 8 8 2M2 2h6v6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </strong></span>
              </a>
            </header>

            <div className="tabs" role="tablist" aria-label="Workspace panels">
              <button
                type="button"
                role="tab"
                aria-selected={leftTab === "demo"}
                onClick={() => setLeftTab("demo")}
              >
                Demo
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={leftTab === "chaos"}
                onClick={() => setLeftTab("chaos")}
              >
                Chaos &amp; DLQ
                {overlay.deadJobs.length > 0 && (
                  <span className="count-badge bad" data-testid="dlq-badge">
                    {overlay.deadJobs.length}
                  </span>
                )}
              </button>
            </div>

            <div className="tab-body" role="tabpanel" aria-label="Demo" hidden={leftTab !== "demo"}>
              {configError && ui.mode === "live" && <p role="status" className="muted">Retrying live settings…</p>}
              {config?.planner === "gemini" && <PromptBox ui={inputUi} a={actions} />}
              {ui.mode === "live" && config?.planner === "fixed" && (
                <LivePresets ui={inputUi} a={actions} presets={config.presets.length ? config.presets : ui.presets} />
              )}

              <div className="goal-card" aria-live="polite">
                <span className="goal-kicker">
                  {ui.mode !== "live" ? "Trace Scenario" : !goal && model.goalId ? "Shared Goal" : "Active Goal"}
                  {planning && " · Planning"}
                  {failed && " · Failed"}
                  {model.goalStatus === "succeeded" && " · Complete"}
                </span>
                <p className="goal-text">
                  {ui.mode === "live"
                    ? goal?.prompt ?? (typeof snapshotGoal?.prompt === "string" ? snapshotGoal.prompt
                      : model.goalId ? `Goal ${model.goalId.slice(0, 8)}`
                      : config?.planner === "gemini"
                        ? "Type any goal above or try an example chip"
                        : "Ready for a live preset or 1-click Chaos Demo")
                    : currentPreset?.name ?? "Chaos recovery"}
                </p>
                {planNote && <p className="plan-note">{planNote}</p>}
                {goal?.id && model.goalStatus === "succeeded" && (
                  <GoalResults key={goal.id} id={goal.id}
                    load={(id) => getJson(`${API_URL}/goals/${encodeURIComponent(id)}`, 15_000)} />
                )}
              </div>

              <PresetPicker ui={ui} a={actions} />

              <section className="event-stream-wrap" aria-labelledby="stream-h">
                <div className="subhead">
                  <h3 id="stream-h">{ui.mode === "live" ? "Live" : "Recorded"} Event Stream</h3>
                  <span className="muted mono">{feed.length}</span>
                </div>
                {feed.length === 0 ? (
                  <p className="muted">Waiting for engine events…</p>
                ) : (
                  <ul className="event-stream" data-testid="event-stream">
                    {feed.map((item) => (
                      <li key={item.id} className={`ev ${item.tone}`}>
                        <span className={`ev-tag ${item.tone}`}>{item.tag}</span>
                        <span className="ev-text">{item.text}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
            {leftTab === "chaos" && (
              <div className="tab-body" role="tabpanel" aria-label="Chaos & DLQ">
                {chaosControls}
                {dlqControls}
              </div>
            )}
          </aside>
        )}
      />
    </main>
  );
}
