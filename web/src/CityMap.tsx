// Full-bleed 3D/2D map stage + floating Blueprint right card, bottom single-line stats pill,
// and bottom-right zoom controls. Left panel receives live overlay state (workerIds, deadJobs, etc.).
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import type { Api, ApiResult } from "./api";
import type { ZoomCmd } from "./city3d/Scene3D";
import { PipelinePanel } from "./city3d/PipelinePanel";
import type { TownModel } from "./city3d/townModel";
import type { ViewMode } from "./city3d/webgl";
import { ApprovalCards, ChaosPanel, DeadLetters, Legend } from "./components";
import type { CityRenderer } from "./renderer";
import { Scene, type DeadJob, type PendingApproval, type SceneSummary } from "./scene";
import type { StoreState } from "./store";

const Scene3D = lazy(() => import("./city3d/Scene3D"));

class Boundary3D extends Component<{ onFail: (why: string) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(e: Error) {
    this.props.onFail(`The 3D view could not start (${e.message}). Showing the 2D map.`);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export interface MapOverlay {
  summary: SceneSummary;
  deadJobs: DeadJob[];
  approvals: PendingApproval[];
  workerIds: string[];
  failureRate: number | null;
}

interface Props {
  state: StoreState;
  model: TownModel;
  planning: boolean;
  failed: boolean;
  demoPlanner: boolean;
  view?: ViewMode;
  onViewFail?: (why: string) => void;
  api: Api;
  floodMax?: number;
  off?: string;
  chaosOff?: string;
  notify?: (r: ApiResult) => void;
  spotlightApproval?: string | null;
  renderLeftPanel?: (ctx: {
    overlay: MapOverlay;
    chaosControls: ReactNode;
    dlqControls: ReactNode;
  }) => ReactNode;
}

const EMPTY: MapOverlay = {
  summary: { workers: 0, busy: 0, queue: 0, done: 0, dead: 0, circuit: "ok", approvals: 0 },
  deadJobs: [],
  approvals: [],
  workerIds: [],
  failureRate: null,
};

declare global {
  interface Window {
    __town?: { fps: number; summary: () => SceneSummary };
  }
}

export function CityMap({
  state,
  model,
  planning,
  failed,
  demoPlanner,
  api,
  view = "2d",
  onViewFail,
  floodMax = 100,
  off = "",
  chaosOff = "",
  notify: report,
  spotlightApproval = null,
  renderLeftPanel,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<CityRenderer | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const apiRef = useRef(api);
  apiRef.current = api;
  const offRef = useRef(off || chaosOff);
  offRef.current = off || chaosOff;
  const [overlay, setOverlay] = useState<MapOverlay>(EMPTY);
  const [notice, setNotice] = useState("");
  const [mapError, setMapError] = useState(false);
  const [zoomCmd, setZoomCmd] = useState<ZoomCmd | null>(null);

  const notify = (r: ApiResult) => (report ? report(r) : setNotice(r.ok ? "" : r.message));

  const showOverlay = (sc: Scene) =>
    setOverlay({
      summary: sc.summary(),
      deadJobs: [...sc.deadJobs],
      approvals: [...sc.approvals],
      workerIds: sc.pool.filter((w) => w.active && w.dying === 0).map((w) => w.id).sort(),
      failureRate: sc.failureRate,
    });

  const onWorkerTap = (id: string) => {
    if (!offRef.current) void apiRef.current.killWorker(id).then(notify);
  };

  useEffect(() => {
    if (view !== "3d" && !mapError) return;
    const scene = new Scene();
    let last = -1;
    const tick = () => {
      scene.sync(stateRef.current.snapshot, stateRef.current.events, stateRef.current.epoch);
      scene.step(1);
      if (scene.version !== last) {
        last = scene.version;
        showOverlay(scene);
      }
    };
    tick();
    const id = setInterval(tick, 150);
    window.__town = { fps: 0, summary: () => scene.summary() };
    return () => {
      clearInterval(id);
      delete window.__town;
    };
  }, [view, mapError]);

  useEffect(() => {
    if (view !== "2d" || mapError || !host.current) return;
    const container = host.current;
    let disposed = false;
    // The default 3D view does not need Pixi. Load it only for the 2D map.
    void import("./renderer").then(async ({ CityRenderer }) => {
      if (disposed) return;
      const renderer = new CityRenderer(container, {
        getState: () => stateRef.current,
        onChange: () => showOverlay(renderer.scene),
        canStopWorker: () => !offRef.current,
        onWorkerTap,
      });
      rendererRef.current = renderer;
      await renderer.init();
      if (disposed) return;
      window.__town = {
        get fps() { return renderer.fps; },
        summary: () => renderer.scene.summary(),
      };
    }).catch(() => {
      if (!disposed) setMapError(true);
    });
    return () => {
      disposed = true;
      rendererRef.current?.destroy();
      rendererRef.current = null;
      delete window.__town;
    };
  }, [view, mapError]);

  useEffect(() => { setZoomCmd(null); }, [view]);

  const handleZoom = (action: ZoomCmd["action"]) => {
    if (view === "3d") {
      setZoomCmd((prev) => ({ seq: (prev?.seq ?? 0) + 1, action }));
      return;
    }
    const r = rendererRef.current;
    if (!r) return;
    if (action === "in") r.zoomBy(1.18);
    else if (action === "out") r.zoomBy(0.85);
    else r.resetZoom();
  };

  const chaosControls = (
    <ChaosPanel
      api={api}
      workerIds={overlay.workerIds}
      floodMax={floodMax}
      serverRate={overlay.failureRate}
      notify={notify}
      off={off || chaosOff}
    />
  );
  const dlqControls = (
    <DeadLetters jobs={overlay.deadJobs} api={api} notify={notify} off={off} />
  );

  // Approvals already rendered inside Blueprint task rows should not be duplicated below.
  const taskIds = new Set(model.tasks.map((t) => t.id));
  const extraApprovals = overlay.approvals.filter((a) => !taskIds.has(a.taskId));

  return (
    <div className="town-workspace">
      <div className="canvas-layer">
        {view === "2d" ? (
          <div className="map" ref={host} data-testid="map">
            {mapError && (
              <div className="loading3d" role="alert">
                <p>The map could not start. The Blueprint and event stream are still available.</p>
                <button type="button" onClick={() => setMapError(false)}>Retry map</button>
              </div>
            )}
          </div>
        ) : (
          <div className="map map3d" data-testid="map3d">
            <Boundary3D onFail={(why) => onViewFail?.(why)}>
              <Suspense fallback={<p className="muted loading3d">Loading the 3D city…</p>}>
                <Scene3D model={model} onWorkerTap={off || chaosOff ? undefined : onWorkerTap} zoomCmd={zoomCmd} />
              </Suspense>
            </Boundary3D>
          </div>
        )}
        <div className="zoom-controls" role="group" aria-label="Canvas zoom">
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => handleZoom("in")}>
            +
          </button>
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => handleZoom("out")}>
            −
          </button>
          <button type="button" aria-label="Reset view" title="Reset view" onClick={() => handleZoom("reset")}>
            Reset
          </button>
        </div>
      </div>

      {renderLeftPanel?.({ overlay, chaosControls, dlqControls })}

      <aside className="panel-right" aria-label="Blueprint">
        <PipelinePanel
          model={model}
          demoPlanner={demoPlanner}
          api={api}
          notify={notify}
          off={off}
          spotlightApproval={spotlightApproval}
        />
        {model.tasks.length === 0 && (
          <section className="panel blueprint empty-blueprint" aria-labelledby="pipe-empty-h">
            <div className="blueprint-head">
              <h2 id="pipe-empty-h">Blueprint</h2>
              <span className="blueprint-count">{planning ? "Planning" : failed ? "Failed" : "Idle"}</span>
            </div>
            <p className="muted" role="status">
              {planning ? "Breaking your goal into tasks…" : failed ? "Planning failed. Try another goal." :
                <>Click <strong>Run Chaos Demo</strong> or submit a goal to watch tasks plan and build.</>}
            </p>
          </section>
        )}
        <ApprovalCards
          approvals={extraApprovals}
          api={api}
          notify={notify}
          off={off}
          spotlight={spotlightApproval}
        />
        {notice && (
          <p className="notice" role="alert">
            {notice}
          </p>
        )}
      </aside>

      <div className="bottom-bar">
        <Legend summary={overlay.summary} />
      </div>
    </div>
  );
}
