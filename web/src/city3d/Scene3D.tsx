// Bright daylight studio 3D town rendered transparently over the #F7F7F9 dot-grid backdrop.
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { cameraPosition, FOV, fitDistance, zoomRange } from "./camera";
import { LAYOUT } from "./town";
import { TownStatic, type Plan, type Quality } from "./TownStatic";
import { TownLive } from "./TownLive";
import type { TownModel } from "./townModel";

export interface ZoomCmd {
  seq: number;
  action: "in" | "out" | "reset";
}

declare global {
  interface Window {
    __town3d?: {
      fps: number;
      frames: number;
      calls?: number;
      triangles?: number;
      summary?: () => unknown;
    };
  }
}

function Probe() {
  const acc = useRef({ t: 0, n: 0 });
  useFrame(({ gl }, dt) => {
    const a = acc.current;
    a.t += dt;
    a.n++;
    const w = (window.__town3d ??= { fps: 0, frames: 0 });
    w.frames++;
    if (a.t >= 1) {
      w.fps = Math.round(a.n / a.t);
      w.calls = gl.info.render.calls;
      w.triangles = gl.info.render.triangles;
      a.t = 0;
      a.n = 0;
    }
  });
  return null;
}

/** Balanced framing so the entire town + district labels sit clearly between the floating panels. */
const VIEW = 0.74;

function Rig({ zoomCmd }: { zoomCmd?: ZoomCmd | null }) {
  const { camera, size, controls } = useThree();
  const last = useRef<number | null>(null);

  useEffect(() => {
    const desktop = size.width > 960;
    // Account for left (285px) + right (250px) floating panels on desktop so side labels never clip.
    const effectiveW = desktop ? Math.max(360, size.width - 560) : size.width;
    const effectiveH = desktop ? Math.max(320, size.height - 135) : size.height;
    const fit = fitDistance(LAYOUT.board.w * VIEW, LAYOUT.board.d * VIEW, effectiveW / Math.max(1, effectiveH), desktop ? 0.84 : 0.7);
    const ratio = last.current ? camera.position.length() / last.current : 1;
    const [x, y, z] = cameraPosition(fit * ratio);
    camera.position.set(x, y, z);
    camera.lookAt(0, 0, 0);
    const c = controls as unknown as { minDistance: number; maxDistance: number; target: THREE.Vector3; update: () => void } | null;
    if (c) {
      const r = zoomRange(fit);
      c.minDistance = r.min;
      c.maxDistance = r.max;
      c.update();
    }
    last.current = fit;
  }, [camera, size.width, size.height, controls]);

  useEffect(() => {
    if (!zoomCmd) return;
    const fit = last.current ?? fitDistance(LAYOUT.board.w * VIEW, LAYOUT.board.d * VIEW, size.width / Math.max(1, size.height));
    const { min, max } = zoomRange(fit);
    const c = controls as unknown as { target: THREE.Vector3; update: () => void } | null;
    if (zoomCmd.action === "reset") {
      const [x, y, z] = cameraPosition(fit);
      camera.position.set(x, y, z);
      if (c) {
        c.target.set(0, 0, 0);
        c.update();
      }
      return;
    }
    const target = c ? c.target : new THREE.Vector3(0, 0, 0);
    const offset = camera.position.clone().sub(target);
    const factor = zoomCmd.action === "in" ? 0.82 : 1.22;
    const nextDist = THREE.MathUtils.clamp(offset.length() * factor, min, max);
    offset.setLength(nextDist);
    camera.position.copy(target).add(offset);
    c?.update();
  }, [zoomCmd, camera, controls, size.width, size.height]);

  return null;
}

const PAN = { x: 8, z: 6 };

function foremanLook(model?: TownModel): [number, number] | null {
  const t = model?.focusTaskId ? model.tasks.find((x) => x.id === model.focusTaskId) : undefined;
  const slot = t ? LAYOUT.zones[t.zone - 1]?.slots[t.slot] : undefined;
  return slot ? [slot.x, slot.z] : null;
}

export default function Scene3D({
  quality = "high",
  model,
  onWorkerTap,
  zoomCmd,
}: {
  quality?: Quality;
  model?: TownModel;
  onWorkerTap?: (id: string) => void;
  zoomCmd?: ZoomCmd | null;
}) {
  const plan = useMemo<Plan | undefined>(() => (model ? model.zones.map((z) => ({ stage: z.zone, tasks: z.tasks })) : undefined), [model?.zones]); // eslint-disable-line react-hooks/exhaustive-deps
  const taken = useMemo(() => (model ? new Set(model.tasks.map((t) => LAYOUT.zones[t.zone - 1]?.slots[t.slot]?.id ?? "")) : undefined), [model?.tasks]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Canvas
      shadows="soft"
      dpr={[1, 2]}
      camera={{ fov: FOV, near: 0.5, far: 220, position: cameraPosition(38) }}
      gl={{ alpha: true, antialias: true, powerPreference: "high-performance", toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.05 }}
      data-testid="canvas3d"
    >
      {/* Bright daylight studio lighting over the transparent dot-grid backdrop */}
      <hemisphereLight args={["#ffffff", "#dde3f0", 1.35]} />
      <directionalLight
        position={[16, 34, 20]}
        intensity={1.15}
        color="#fffcf5"
        castShadow={quality === "high"}
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-radius={4}
        shadow-camera-left={-22}
        shadow-camera-right={22}
        shadow-camera-top={20}
        shadow-camera-bottom={-20}
        shadow-camera-near={1}
        shadow-camera-far={80}
      />
      <directionalLight position={[-18, 16, -16]} intensity={0.42} color="#e6eeff" />
      <TownStatic quality={quality} plan={plan} taken={taken} circuitOpen={model?.circuitOpen} foremanLook={foremanLook(model)} built={model?.goalStatus === "succeeded"} />
      {model && <TownLive model={model} onWorkerTap={onWorkerTap} />}
      <OrbitControls
        makeDefault
        enableDamping
        dampingFactor={0.12}
        minPolarAngle={0.45}
        maxPolarAngle={1.1}
        minAzimuthAngle={-0.5}
        maxAzimuthAngle={0.5}
        screenSpacePanning={false}
        onChange={(e) => {
          const c = e?.target as { target: THREE.Vector3 } | undefined;
          if (!c) return;
          c.target.x = THREE.MathUtils.clamp(c.target.x, -PAN.x, PAN.x);
          c.target.z = THREE.MathUtils.clamp(c.target.z, -PAN.z, PAN.z);
          c.target.y = 0;
        }}
      />
      <Rig zoomCmd={zoomCmd} />
      <Probe />
    </Canvas>
  );
}
