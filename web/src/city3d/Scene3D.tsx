// Bright daylight studio 3D town rendered transparently over the #F7F7F9 dot-grid backdrop.
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { AZIMUTH, cameraPosition, FOV, fitFrame, zoomRange } from "./camera";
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
  useEffect(() => () => { delete window.__town3d; }, []);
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

const azimuth = -THREE.MathUtils.degToRad(AZIMUTH);

function Rig({ zoomCmd }: { zoomCmd?: ZoomCmd | null }) {
  const { camera, size, controls } = useThree();
  const last = useRef<number | null>(null);
  const applied = useRef<number | null>(null);

  useEffect(() => {
    if (!size.width || !size.height || !(camera instanceof THREE.PerspectiveCamera)) return;
    const { distance: fit, shiftY } = fitFrame(LAYOUT.board.w, LAYOUT.board.d, size.width / size.height);
    camera.setViewOffset(size.width, size.height, 0, shiftY * size.height, size.width, size.height);
    const c = controls as unknown as { minDistance: number; maxDistance: number; target: THREE.Vector3; update: () => void } | null;
    const target = c?.target ?? new THREE.Vector3();
    if (last.current) {
      camera.position.sub(target).multiplyScalar(fit / last.current).add(target);
    } else {
      camera.position.set(...cameraPosition(fit));
      camera.lookAt(target);
    }
    if (c) {
      const r = zoomRange(fit);
      c.minDistance = r.min;
      c.maxDistance = r.max;
      c.update();
    }
    last.current = fit;
  }, [camera, size.width, size.height, controls]);

  useEffect(() => {
    if (!zoomCmd || applied.current === zoomCmd.seq || !last.current) return;
    applied.current = zoomCmd.seq;
    const fit = last.current;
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
      dpr={[1, 1.5]}
      camera={{ fov: FOV, near: 0.5, far: 600, position: cameraPosition(38) }}
      flat
      gl={{ alpha: true, antialias: true, powerPreference: "high-performance" }}
      data-testid="canvas3d"
    >
      {/* Bright daylight studio lighting over the transparent dot-grid backdrop */}
      <hemisphereLight args={["#ffffff", "#dde3f0", 1.6]} />
      <directionalLight
        position={[16, 34, 20]}
        intensity={1.35}
        color="#fffcf5"
        castShadow={quality === "high"}
        shadow-mapSize={[1024, 1024]}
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
        minAzimuthAngle={azimuth - 0.5}
        maxAzimuthAngle={azimuth + 0.5}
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
