// Bright daylight isometric town board: crisp white base, soft pastel district pads, clean
// light grid streets, modern white Town Hall & fountain, stylized round trees, and Foreman.
import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useLayoutEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { Batch, slab } from "./kit";
import { C, FOREMAN_TAG_COLOR, ZONE_COLORS, ZONE_PADS } from "./palette3d";
import { LAYOUT, type PropSpec, zoneLabelAt } from "./town";

export type Quality = "high" | "low";
const LOW_TREES = 18;
const blend = (a: string, b: string, t: number) => `#${new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString()}`;

/** A clean studio worker robot built into a batch; the Foreman wears a yellow hard hat. */
export function robot(b: Batch, x: number, z: number, rotY: number, s: number, accent: string, hat = false): void {
  const c = Math.cos(rotY), sn = Math.sin(rotY);
  const at = (lx: number, ly: number, lz: number): [number, number, number] => [x + (lx * c + lz * sn) * s, ly * s, z + (-lx * sn + lz * c) * s];
  const box = (sx: number, sy: number, sz: number, lx: number, ly: number, lz: number, color: string) =>
    b.add(new THREE.BoxGeometry(sx * s, sy * s, sz * s), color, at(lx, ly, lz), [0, rotY, 0]);
  box(0.46, 0.42, 0.34, 0, 0.42, 0, "#ffffff");
  box(0.22, 0.16, 0.02, 0, 0.46, 0.175, accent);
  box(0.4, 0.32, 0.34, 0, 0.82, 0, "#ffffff");
  box(0.3, 0.14, 0.02, 0, 0.83, 0.175, accent);
  box(0.1, 0.34, 0.12, -0.3, 0.42, 0, "#e2e8f0");
  box(0.1, 0.34, 0.12, 0.3, 0.42, 0, "#e2e8f0");
  box(0.14, 0.2, 0.16, -0.12, 0.1, 0, "#94a3b8");
  box(0.14, 0.2, 0.16, 0.12, 0.1, 0, "#94a3b8");
  if (hat) {
    box(0.46, 0.1, 0.4, 0, 1.03, 0, C.hardhat);
    box(0.3, 0.1, 0.3, 0, 1.12, 0, C.hardhat);
  } else {
    box(0.04, 0.14, 0.04, 0, 1.06, 0, "#94a3b8");
    b.sphere(0.07 * s, accent, at(0, 1.17, 0));
  }
}

export type Plan = { stage: number; tasks: number }[];
export const GABLE = () => new THREE.CylinderGeometry(1, 1, 1, 3, 1).rotateZ(Math.PI / 2).rotateX(-Math.PI / 2);

/** Clean bright architectural grid-paver texture for streets and plaza. */
function gridRoadTexture(): THREE.Texture | null {
  const cv = document.createElement("canvas");
  cv.width = cv.height = 256;
  const g = cv.getContext("2d");
  if (!g) return null;
  g.fillStyle = C.cobble;
  g.fillRect(0, 0, 256, 256);
  g.strokeStyle = C.mortar;
  g.lineWidth = 2;
  const step = 64;
  for (let i = 0; i <= 256; i += step) {
    g.beginPath();
    g.moveTo(i, 0);
    g.lineTo(i, 256);
    g.stroke();
    g.beginPath();
    g.moveTo(0, i);
    g.lineTo(256, i);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function strip(a: [number, number], b: [number, number], w: number, y: number, tile: number, extend = 0): THREE.BufferGeometry {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) + extend;
  const g = new THREE.PlaneGeometry(len, w).rotateX(-Math.PI / 2);
  g.rotateY(-Math.atan2(b[1] - a[1], b[0] - a[0]));
  g.translate((a[0] + b[0]) / 2, y, (a[1] + b[1]) / 2);
  const pos = g.getAttribute("position"), uv = g.getAttribute("uv");
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / tile, pos.getZ(i) / tile);
  return g;
}

function LightRoads() {
  const tex = useMemo(gridRoadTexture, []);
  const geo = useMemo(() => {
    const parts: THREE.BufferGeometry[] = [];
    const { plaza } = LAYOUT;
    parts.push(strip([-plaza.w / 2, 0], [plaza.w / 2, 0], plaza.d, 0.045, 2.2));
    for (const r of LAYOUT.roads) {
      if (r.type === "street") parts.push(strip(r.points[0], r.points[1], r.width, 0.05, 1.8, r.width));
      if (r.type === "lane") parts.push(strip(r.points[0], r.points[1], r.width, 0.05, 1.8, 0.4));
      if (r.id.startsWith("in")) parts.push(strip(r.points[0], r.points[1], 0.72, 0.055, 1.8));
    }
    return mergeGeometries(parts, false)!;
  }, []);
  return (
    <mesh geometry={geo} receiveShadow>
      <meshStandardMaterial map={tex} color={tex ? "#ffffff" : C.cobble} roughness={0.92} />
    </mesh>
  );
}

function useStaticGeometry(plan: Plan, preview: boolean) {
  return useMemo(() => {
    const b = new Batch();
    const glow = new Batch();
    const { zones, plaza } = LAYOUT;

    // Soft pastel district pads + crisp trim frame on each zone
    zones.forEach((z, idx) => {
      const pad = ZONE_PADS[idx % ZONE_PADS.length];
      const accent = blend(ZONE_COLORS[idx % ZONE_COLORS.length], "#ffffff", 0.35);
      b.box([z.w + 0.14, 0.02, z.d + 0.14], accent, [z.x, 0.01, z.z]);
      b.box([z.w, 0.045, z.d], pad, [z.x, 0.022, z.z]);
    });

    // Subtle crisp edge around plaza and streets
    b.box([plaza.w + 0.32, 0.035, plaza.d + 0.32], C.curb, [0, 0.02, 0]);
    for (const r of LAYOUT.roads) {
      if (r.type !== "street" && r.type !== "lane") continue;
      const [a, c] = r.points;
      const len = Math.hypot(c[0] - a[0], c[1] - a[1]) + r.width;
      b.add(
        new THREE.BoxGeometry(len, 0.035, r.width + 0.24),
        C.curb,
        [(a[0] + c[0]) / 2, 0.025, (a[1] + c[1]) / 2],
        [0, -Math.atan2(c[1] - a[1], c[0] - a[0]), 0],
      );
    }

    // Modern daylight fountain
    const [fx, fz] = plaza.fountain;
    b.cyl(1.3, 1.4, 0.38, 12, "#f1f5f9", [fx, 0.24, fz]);
    b.cyl(0.16, 0.22, 1.05, 10, "#e2e8f0", [fx, 0.8, fz]);
    b.cyl(0.55, 0.3, 0.16, 12, "#f1f5f9", [fx, 1.32, fz]);
    glow.cyl(1.08, 1.08, 0.06, 12, C.waterLight, [fx, 0.42, fz]);
    glow.cyl(0.42, 0.42, 0.03, 12, C.water, [fx, 1.41, fz]);

    // Modern bright Town Hall with soft lavender dome cap
    const h = plaza.hall;
    const wallH = 1.95;
    const front = h.z + h.d / 2;
    b.box([h.w + 0.3, 0.24, h.d + 0.3], "#e2e8f0", [h.x, 0.15, h.z]);
    b.box([h.w, wallH, h.d], "#ffffff", [h.x, 0.27 + wallH / 2, h.z]);
    b.box([h.w + 0.22, 0.14, h.d + 0.22], "#cbd5e1", [h.x, 0.27 + wallH + 0.07, h.z]);
    b.add(
      new THREE.SphereGeometry(Math.min(h.w, h.d) * 0.42, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2),
      ZONE_COLORS[2],
      [h.x, 0.27 + wallH + 0.12, h.z],
    );
    b.box([0.85, 1.15, 0.08], "#64748b", [h.x, 0.27 + 0.57, front + 0.01]);
    for (const [dx, y] of [[-1.65, 0.85], [-0.95, 0.85], [0.95, 0.85], [1.65, 0.85], [-1.65, 1.55], [-0.95, 1.55], [0.95, 1.55], [1.65, 1.55]]) {
      glow.box([0.4, 0.44, 0.04], C.window, [h.x + dx, 0.27 + y, front + 0.02]);
    }

    // Foreman's podium
    b.cyl(plaza.podium_r, plaza.podium_r + 0.08, 0.14, 16, "#e2e8f0", [plaza.foreman[0], 0.09, plaza.foreman[1]]);

    // Preview ghost blueprint pads
    zones.forEach((z, idx) => {
      const used = preview ? plan.find((p) => p.stage === z.stage) : undefined;
      const accent = ZONE_COLORS[idx % ZONE_COLORS.length];
      z.slots.slice(0, used?.tasks ?? 0).forEach((s) => {
        b.box([s.size, 0.04, s.size], "#ffffff", [s.x, 0.065, s.z], (s.rot * Math.PI) / 180);
        b.box([s.size * 0.94, 0.045, 0.08], accent, [s.x, 0.07, s.z - s.size / 2 + 0.06], (s.rot * Math.PI) / 180);
      });
    });

    return { geo: b.build(), glowGeo: glow.build() };
  }, [plan, preview]);
}

function Clock() {
  const h = LAYOUT.plaza.hall;
  return (
    <mesh position={[h.x, 0.27 + 1.55, h.z + h.d / 2 + 0.03]}>
      <circleGeometry args={[0.32, 20]} />
      <meshBasicMaterial color="#ede9fe" toneMapped={false} />
    </mesh>
  );
}

/** Foreman standing in the central square with a Figma-style violet cursor tag. */
export function Foreman({ look }: { look?: [number, number] | null }) {
  const [fx, fz] = LAYOUT.plaza.foreman;
  const geo = useMemo(() => {
    const b = new Batch();
    robot(b, 0, 0, 0, 1.45, FOREMAN_TAG_COLOR, true);
    return b.build();
  }, []);
  const ref = useRef<THREE.Group>(null);
  const want = useRef(0);
  if (look) want.current = Math.atan2(look[0] - fx, look[1] - fz);
  useFrame((_, dt) => {
    const g = ref.current;
    if (!g) return;
    const d = Math.atan2(Math.sin(want.current - g.rotation.y), Math.cos(want.current - g.rotation.y));
    if (Math.abs(d) > 1e-3) g.rotation.y += d * Math.min(1, dt * 4);
  });
  return (
    <group ref={ref} position={[fx, 0.16, fz]}>
      <mesh geometry={geo} castShadow>
        <meshStandardMaterial vertexColors roughness={0.65} flatShading />
      </mesh>
    </group>
  );
}

function Instances({ props, geometry, color, colors, y, quality, limit }: {
  props: PropSpec[];
  geometry: THREE.BufferGeometry;
  color?: string;
  colors?: string[];
  y: (p: PropSpec) => number;
  quality: Quality;
  limit?: number;
}) {
  const ref = useRef<THREE.InstancedMesh>(null);
  const list = quality === "low" && limit !== undefined ? props.slice(0, limit) : props;
  useLayoutEffect(() => {
    const m = ref.current!;
    const mat = new THREE.Matrix4(), col = new THREE.Color();
    list.forEach((p, i) => {
      const turn = p.rot !== undefined ? (p.rot * Math.PI) / 180 : (p.x * 37) % (Math.PI * 2);
      mat.compose(new THREE.Vector3(p.x, y(p), p.z), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, turn, 0)), new THREE.Vector3(p.s, p.s, p.s));
      m.setMatrixAt(i, mat);
      if (colors) m.setColorAt(i, col.set(colors[(p.c ?? 0) % colors.length]));
    });
    m.count = list.length;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }, [list, colors, y]);
  return (
    <instancedMesh ref={ref} args={[geometry, undefined, Math.max(1, props.length)]} castShadow receiveShadow>
      <meshStandardMaterial color={color ?? "#ffffff"} roughness={0.78} />
    </instancedMesh>
  );
}

const TREE_COLORS = ["#65C49B", "#80D4A8", "#53B59A", "#9ADBB7"];
const BUSH_COLORS = ["#86D9B2", "#9CE2C0"];
const crownY = (p: PropSpec) => 1.05 * p.s;
const trunkY = (p: PropSpec) => 0.34 * p.s;
const bushY = (p: PropSpec) => 0.22 * p.s;
const rockY = (p: PropSpec) => 0.14 * p.s;

/** Simple stylized round trees & light bushes matching the Groundwork 3D aesthetic. */
function Decoration({ quality }: { quality: Quality }) {
  const g = useMemo(() => ({
    crown: new THREE.SphereGeometry(0.62, 14, 12),
    trunk: new THREE.CylinderGeometry(0.07, 0.1, 0.68, 8),
    bush: new THREE.SphereGeometry(0.32, 10, 8),
    rock: new THREE.DodecahedronGeometry(0.32, 0).scale(1, 0.55, 0.8),
  }), []);
  const p = useMemo(() => {
    const by = (k: string) => LAYOUT.props.filter((x) => x.kind === k);
    return {
      trees: by("tree"),
      bush: by("bush"),
      rock: by("rock"),
    };
  }, []);
  return (
    <>
      <Instances props={p.trees} geometry={g.crown} colors={TREE_COLORS} y={crownY} quality={quality} limit={LOW_TREES} />
      <Instances props={p.trees} geometry={g.trunk} color="#cbb399" y={trunkY} quality={quality} limit={LOW_TREES} />
      {quality === "high" && (
        <>
          <Instances props={p.bush} geometry={g.bush} colors={BUSH_COLORS} y={bushY} quality={quality} />
          <Instances props={p.rock} geometry={g.rock} color="#cbd5e1" y={rockY} quality={quality} />
        </>
      )}
    </>
  );
}

/** Light round trees on unused lots so empty districts still feel park-like. */
function Gardens({ taken }: { taken: Set<string> }) {
  const free = useMemo(() => LAYOUT.zones.flatMap((z) => z.slots).filter((s) => !taken.has(s.id)), [taken]);
  const crown = useMemo(() => new THREE.SphereGeometry(0.45, 12, 10).translate(0, 0.82, 0), []);
  const trunk = useMemo(() => new THREE.CylinderGeometry(0.06, 0.08, 0.5, 8).translate(0, 0.25, 0), []);
  const crowns = useRef<THREE.InstancedMesh>(null);
  const trunks = useRef<THREE.InstancedMesh>(null);
  useLayoutEffect(() => {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
    const col = new THREE.Color();
    free.forEach((s, i) => {
      const k = Number(s.id.split("_s")[1]);
      const sc = 0.8 + (k % 3) * 0.12;
      const mat = m.compose(new THREE.Vector3(s.x + (k % 2 ? -0.25 : 0.25), 0, s.z), q, one.clone().setScalar(sc));
      crowns.current!.setMatrixAt(i, mat);
      crowns.current!.setColorAt(i, col.set(TREE_COLORS[k % TREE_COLORS.length]));
      trunks.current!.setMatrixAt(i, mat);
    });
    crowns.current!.count = free.length;
    trunks.current!.count = free.length;
    crowns.current!.instanceMatrix.needsUpdate = true;
    if (crowns.current!.instanceColor) crowns.current!.instanceColor.needsUpdate = true;
    trunks.current!.instanceMatrix.needsUpdate = true;
  }, [free]);
  const all = LAYOUT.zones.length * 8;
  return (
    <>
      <instancedMesh ref={crowns} args={[crown, undefined, all]} castShadow>
        <meshStandardMaterial roughness={0.78} />
      </instancedMesh>
      <instancedMesh ref={trunks} args={[trunk, undefined, all]} castShadow>
        <meshStandardMaterial color="#cbb399" roughness={0.85} />
      </instancedMesh>
    </>
  );
}

/** Boom barrier across a block entrance. `closed` 0 = raised (open), 1 = lowered. */
export function Barrier({ x, z, rot, closed = 0, scale = 0.5 }: { x: number; z: number; rot: number; closed?: number; scale?: number }) {
  const ang = -(rot * Math.PI) / 180;
  const arm = useRef<THREE.Group>(null);
  const lamp = useRef<THREE.MeshStandardMaterial>(null);
  const eased = useRef(closed);
  useFrame((_, dt) => {
    const d = closed - eased.current;
    if (Math.abs(d) < 1e-3 && eased.current === closed) return;
    eased.current = Math.abs(d) < 1e-3 ? closed : eased.current + d * Math.min(1, dt * 5);
    if (arm.current) arm.current.rotation.x = -(Math.PI * 0.42) * (1 - eased.current);
    if (lamp.current) {
      const c = eased.current > 0.5 ? "#ef4444" : "#22c55e";
      lamp.current.color.set(c);
      lamp.current.emissive.set(c);
    }
  });
  return (
    <group position={[x, 0.05, z]} rotation={[0, ang, 0]} scale={scale}>
      <mesh position={[0, 0.6, -1.5]} castShadow>
        <boxGeometry args={[0.45, 1.2, 0.45]} />
        <meshStandardMaterial color="#64748b" roughness={0.7} />
      </mesh>
      <mesh position={[0, 1.3, -1.5]}>
        <sphereGeometry args={[0.2, 10, 8]} />
        <meshStandardMaterial ref={lamp} color="#22c55e" emissive="#22c55e" emissiveIntensity={0.65} />
      </mesh>
      <group ref={arm} position={[0, 1.05, -1.5]} rotation={[-(Math.PI * 0.42) * (1 - closed), 0, 0]}>
        {[0, 1, 2, 3].map((i) => (
          <mesh key={i} position={[0, 0, 0.35 + i * 0.7]} castShadow>
            <boxGeometry args={[0.18, 0.18, 0.7]} />
            <meshStandardMaterial color={i % 2 ? "#ef4444" : "#ffffff"} roughness={0.6} />
          </mesh>
        ))}
      </group>
    </group>
  );
}

export function TownStatic({ quality = "high", plan, taken, circuitOpen = false, foremanLook = null }: {
  quality?: Quality;
  plan?: Plan;
  taken?: Set<string>;
  circuitOpen?: boolean;
  foremanLook?: [number, number] | null;
  built?: boolean;
}) {
  const preview = plan === undefined;
  const used = plan ?? LAYOUT.preview.zones;
  const { geo, glowGeo } = useStaticGeometry(used, preview);
  const lots = useMemo(
    () => taken ?? new Set(used.flatMap((p) => LAYOUT.zones[p.stage - 1].slots.slice(0, p.tasks).map((s) => s.id))),
    [taken, used],
  );
  const { board, zones, plaza } = LAYOUT;
  const boardGeo = useMemo(() => slab(board.w, board.d, board.corner || 1.2, 0.55), [board]);
  const rimGeo = useMemo(() => slab(board.w + 0.3, board.d + 0.3, (board.corner || 1.2) + 0.15, 0.45).translate(0, -0.1, 0), [board]);

  return (
    <>
      <mesh geometry={rimGeo} receiveShadow>
        <meshStandardMaterial color={C.boardSide} roughness={0.85} />
      </mesh>
      <mesh geometry={boardGeo} receiveShadow>
        <meshStandardMaterial color={C.ground} roughness={0.9} />
      </mesh>
      <mesh geometry={geo} receiveShadow castShadow>
        <meshStandardMaterial vertexColors roughness={0.82} flatShading />
      </mesh>
      <mesh geometry={glowGeo}>
        <meshBasicMaterial vertexColors toneMapped={false} />
      </mesh>
      <LightRoads />
      <Clock />
      <Foreman look={foremanLook} />
      <Decoration quality={quality} />
      <Gardens taken={lots} />
      {LAYOUT.gates.map((g) => (
        <Barrier key={g.id} x={g.x} z={g.z} rot={g.rot} closed={circuitOpen ? 1 : 0} />
      ))}
      {preview && LAYOUT.preview.zones.map((p) => {
        const z = zones[p.stage - 1];
        return (
          <Html key={z.id} position={zoneLabelAt(z)} center zIndexRange={[10, 0]} className="label3d zone">
            <b className="badge" style={{ background: ZONE_COLORS[p.stage - 1] }}>{p.stage}</b>
            <strong>{p.name}</strong>
            <span className="count3d">0/{p.tasks}</span>
          </Html>
        );
      })}
      <Html position={[plaza.foreman[0], 2.95, plaza.foreman[1]]} center zIndexRange={[10, 0]}>
        <span className="worker-tag" style={{ background: FOREMAN_TAG_COLOR }}>
          <svg width="9" height="9" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M1 1l4 10 1.8-4.2L11 5 1 1z" fill="currentColor" />
          </svg>
          Foreman
        </span>
      </Html>
    </>
  );
}
