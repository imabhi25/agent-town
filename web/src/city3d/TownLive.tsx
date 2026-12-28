// Bright daylight live town driven by real engine events:
//   planned / queued   flat dashed blueprint footprint outline
//   running            rising white walls + metallic scaffolding + yellow crane + worker with Figma cursor tag
//   retrying/recover   paused scaffolding + amber XAUTOCLAIM recovery badge
//   awaiting_approval  crisp tall walls + violet approval badge
//   succeeded          finished white building with pastel dome matching its district
//   dead               light rubble + red DLQ beacon
import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { agentLabel, districtTitle } from "../agentPersonas";
import { C, WORKER_TAG_COLORS, ZONE_COLORS } from "./palette3d";
import { LAYOUT, type SlotSpec, zoneLabelAt } from "./town";
import type { BuildingStatus, TaskView, TownModel, WorkerView } from "./townModel";
import { Walker, targetNode } from "./walker";

const GEO = {
  box: new THREE.BoxGeometry(1, 1, 1),
  dome: new THREE.SphereGeometry(1, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2),
  spark: new THREE.OctahedronGeometry(0.08, 0),
};

const STATE_COLOR: Record<BuildingStatus, string> = {
  planned: "#94a3b8",
  queued: "#64748b",
  running: "#3b82f6",
  retrying: "#f59e0b",
  awaiting_approval: "#7c3aed",
  succeeded: "#16a34a",
  dead: "#ef4444",
};

const blend = (a: string, b: string, t: number) => `#${new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString()}`;

function RetryLabel({ task }: { task: TaskView }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const left = task.retryAtMs === null ? null : (task.retryAtMs - now) / 1000;
  return <span>retry {task.attempt}{left !== null && left > 0 && left < 120 ? ` in ${left.toFixed(1)}s` : ""}</span>;
}

const ease = (cur: number, want: number, dt: number, rate: number) =>
  Math.abs(want - cur) < 1e-3 ? want : cur + (want - cur) * Math.min(1, dt * rate);

/** How tall the walls should be (0..1) for a task. */
export function wallTarget(t: Pick<TaskView, "status" | "progress">): number {
  if (t.status === "succeeded") return 1;
  if (t.status === "running") return Math.max(0.12, Math.min(0.9, t.progress));
  return 0;
}

const DASH_OFFSETS = [-0.36, 0, 0.36];

function Building({ task, slot, color }: { task: TaskView; slot: SlotSpec; color: string }) {
  const rot = (slot.rot * Math.PI) / 180;
  const walls = useRef<THREE.Group>(null);
  const roof = useRef<THREE.Group>(null);
  const scaffold = useRef<THREE.Group>(null);
  const craneBoom = useRef<THREE.Group>(null);
  const glass = useMemo(
    () => new THREE.MeshStandardMaterial({ color: C.windowOff, emissive: C.window, emissiveIntensity: 0, roughness: 0.35, toneMapped: false }),
    [],
  );
  useEffect(() => () => glass.dispose(), [glass]);

  const built0 = task.status === "succeeded";
  const anim = useRef({ wall: built0 ? 1 : 0, roof: built0 ? 1 : 0, glow: built0 ? 1 : 0 });
  const s = slot.size;
  const w = s * 0.88;
  const h = s * 0.74;
  const wantWall = wallTarget(task);
  const done = task.status === "succeeded";
  const recovering = task.status === "running" && task.recovering;
  const activelyBuilding = task.status === "running" && !task.recovering;

  useFrame((state, dt) => {
    const a = anim.current;
    a.wall = ease(a.wall, wantWall, dt, 3);
    a.roof = ease(a.roof, done && a.wall > 0.97 ? 1 : 0, dt, 5);
    a.glow = ease(a.glow, done && a.roof > 0.95 ? 1 : 0, dt, 3);
    if (walls.current) {
      walls.current.scale.y = Math.max(0.001, a.wall);
      walls.current.visible = a.wall > 0.01;
    }
    if (roof.current) {
      roof.current.visible = a.roof > 0.01;
      roof.current.position.y = h + 0.1 + (1 - a.roof) * 1.4;
      roof.current.scale.setScalar(0.65 + 0.35 * a.roof);
    }
    glass.emissiveIntensity = a.glow * 0.7;
    if (scaffold.current) {
      scaffold.current.visible = task.status === "running" || task.status === "retrying" || task.status === "awaiting_approval";
    }
    if (craneBoom.current && activelyBuilding) {
      craneBoom.current.rotation.y = Math.sin(state.clock.elapsedTime * 1.1 + slot.x) * 0.25;
    }
  });

  const e = s / 2 - 0.06;
  const dashColor = task.status === "planned" || task.status === "queued" ? color : STATE_COLOR[task.status];
  const scaffoldColor = recovering || task.status === "retrying" ? C.recovery : C.timber;
  const domeColor = color;
  const post = h + 0.35;

  return (
    <group position={[slot.x, 0, slot.z]} rotation={[0, rot, 0]}>
      {/* Crisp white lot pad */}
      <mesh position={[0, 0.06, 0]} receiveShadow>
        <boxGeometry args={[s, 0.05, s]} />
        <meshStandardMaterial color={task.status === "dead" ? "#f1f5f9" : "#ffffff"} roughness={0.88} />
      </mesh>

      {/* Dashed blueprint footprint outline */}
      {DASH_OFFSETS.flatMap((d, idx) => [
        <mesh key={`t${idx}`} position={[d * s, 0.09, -e]}>
          <boxGeometry args={[s * 0.22, 0.025, 0.06]} />
          <meshStandardMaterial color={dashColor} roughness={0.6} />
        </mesh>,
        <mesh key={`b${idx}`} position={[d * s, 0.09, e]}>
          <boxGeometry args={[s * 0.22, 0.025, 0.06]} />
          <meshStandardMaterial color={dashColor} roughness={0.6} />
        </mesh>,
        <mesh key={`l${idx}`} position={[-e, 0.09, d * s]}>
          <boxGeometry args={[0.06, 0.025, s * 0.22]} />
          <meshStandardMaterial color={dashColor} roughness={0.6} />
        </mesh>,
        <mesh key={`r${idx}`} position={[e, 0.09, d * s]}>
          <boxGeometry args={[0.06, 0.025, s * 0.22]} />
          <meshStandardMaterial color={dashColor} roughness={0.6} />
        </mesh>,
      ])}

      {/* Concrete plinth once work begins */}
      {task.status !== "planned" && task.status !== "queued" && task.status !== "dead" && (
        <mesh geometry={GEO.box} position={[0, 0.14, 0]} scale={[w + 0.08, 0.12, w + 0.08]} receiveShadow>
          <meshStandardMaterial color="#e2e8f0" roughness={0.85} />
        </mesh>
      )}

      {/* Rising crisp white architectural walls */}
      <group ref={walls} position={[0, 0.12, 0]} scale={[1, 0.001, 1]} visible={false}>
        <mesh geometry={GEO.box} position={[0, h / 2, 0]} scale={[w, h, w]} castShadow receiveShadow>
          <meshStandardMaterial color="#ffffff" roughness={0.75} />
        </mesh>
        <mesh geometry={GEO.box} position={[0, h * 0.3, w / 2 + 0.01]} scale={[w * 0.22, h * 0.56, 0.03]}>
          <meshStandardMaterial color="#64748b" roughness={0.7} />
        </mesh>
        {/* Subtle horizontal cornice */}
        <mesh geometry={GEO.box} position={[0, h - 0.04, 0]} scale={[w + 0.05, 0.07, w + 0.05]}>
          <meshStandardMaterial color={blend(color, "#ffffff", 0.5)} roughness={0.7} />
        </mesh>
        {[[-1, 1], [1, 1], [-1, -1], [1, -1], [0, -1]].map(([sx, sz], i) => (
          <mesh key={i} geometry={GEO.box} material={glass} position={[sx * w * 0.27, h * 0.58, sz * (w / 2 + 0.01)]} scale={[w * 0.2, h * 0.28, 0.03]} />
        ))}
      </group>

      {/* Finished pastel dome cap on white building (Groundwork 3D style) */}
      <group ref={roof} position={[0, h + 1.5, 0]} visible={false}>
        <mesh geometry={GEO.box} position={[0, 0.06, 0]} scale={[w + 0.1, 0.12, w + 0.1]} castShadow>
          <meshStandardMaterial color="#f1f5f9" roughness={0.7} />
        </mesh>
        <mesh geometry={GEO.dome} position={[0, 0.12, 0]} scale={[w * 0.4, h * 0.42, w * 0.4]} castShadow>
          <meshStandardMaterial color={domeColor} roughness={0.55} />
        </mesh>
      </group>

      {/* Thin scaffolding & yellow crane while running / recovering / retrying */}
      <group ref={scaffold} visible={false}>
        {[[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([cx, cz], i) => (
          <mesh key={i} geometry={GEO.box} position={[cx * s * 0.44, post / 2 + 0.1, cz * s * 0.44]} scale={[0.055, post, 0.055]} castShadow>
            <meshStandardMaterial color={scaffoldColor} roughness={0.7} />
          </mesh>
        ))}
        {[0.45, 0.9].flatMap((lv) =>
          [[0, -1, 1], [0, 1, 1], [-1, 0, 0], [1, 0, 0]].map(([cx, cz, alongX], i) => (
            <mesh
              key={`${lv}-${i}`}
              geometry={GEO.box}
              position={[cx * s * 0.44, post * lv + 0.1, cz * s * 0.44]}
              scale={alongX ? [s * 0.9, 0.04, 0.08] : [0.08, 0.04, s * 0.9]}
            >
              <meshStandardMaterial color={scaffoldColor} roughness={0.7} />
            </mesh>
          )),
        )}
        {/* Yellow construction crane on active running jobs */}
        {activelyBuilding && (
          <group position={[s * 0.36, 0.1, -s * 0.32]}>
            <mesh position={[0, (h + 0.95) / 2, 0]} castShadow>
              <boxGeometry args={[0.08, h + 0.95, 0.08]} />
              <meshStandardMaterial color={C.crane} roughness={0.55} />
            </mesh>
            <group ref={craneBoom} position={[0, h + 0.95, 0]}>
              <mesh position={[-0.3, 0, 0.15]} rotation={[0, 0.45, 0]} castShadow>
                <boxGeometry args={[1.15, 0.08, 0.08]} />
                <meshStandardMaterial color={C.crane} roughness={0.55} />
              </mesh>
              <mesh position={[0.22, 0.02, -0.1]} rotation={[0, 0.45, 0]}>
                <boxGeometry args={[0.24, 0.16, 0.16]} />
                <meshStandardMaterial color={C.craneDark} roughness={0.6} />
              </mesh>
              <mesh position={[-0.7, -0.25, 0.34]}>
                <boxGeometry args={[0.025, 0.5, 0.025]} />
                <meshStandardMaterial color="#64748b" />
              </mesh>
            </group>
          </group>
        )}
      </group>

      {/* Dead job rubble + beacon */}
      {task.status === "dead" && (
        <group>
          {[[-0.45, 0.22, 0.35], [0.35, 0.18, -0.2], [0.1, 0.2, 0.4]].map(([x, y, r], i) => (
            <mesh key={i} position={[x * s * 0.45, y, -r * s * 0.3]} rotation={[r, r * 2, r]} castShadow>
              <boxGeometry args={[s * 0.26, 0.24, s * 0.24]} />
              <meshStandardMaterial color="#cbd5e1" roughness={0.85} />
            </mesh>
          ))}
          <mesh position={[0, 1.35, 0]}>
            <sphereGeometry args={[0.18, 10, 8]} />
            <meshStandardMaterial color="#ef4444" emissive="#ef4444" emissiveIntensity={0.8} />
          </mesh>
          <mesh position={[0, 0.75, 0]}>
            <cylinderGeometry args={[0.04, 0.04, 1.2, 6]} />
            <meshStandardMaterial color="#94a3b8" />
          </mesh>
        </group>
      )}

      {/* Compact status chip anchored low in front of the lot so worker cursor tags above never overlap */}
      {(task.status === "running" || task.status === "retrying" || task.status === "awaiting_approval" || task.status === "dead") && (
        <Html position={[0, 0.34, s * 0.52]} center zIndexRange={[10, 0]} className={`label3d small ${recovering ? "recovering" : task.status}`}>
          {recovering ? (
            <span>XAUTOCLAIM · recovering</span>
          ) : task.status === "running" ? (
            <span className="lot-title3d">{task.name}</span>
          ) : task.status === "retrying" ? (
            <RetryLabel task={task} />
          ) : task.status === "dead" ? (
            <span>{task.stoppedReason || "DLQ · paused"}</span>
          ) : (
            <span>Approval needed</span>
          )}
        </Html>
      )}
    </group>
  );
}

export function workSpot(zone: number, slot: SlotSpec): { x: number; z: number; face: number } {
  const hub = LAYOUT.zones[zone - 1];
  const dx = hub.x - slot.x, dz = hub.z - slot.z;
  const l = Math.hypot(dx, dz) || 1;
  const r = slot.size / 2 + 0.38;
  const x = slot.x + (dx / l) * r, z = slot.z + (dz / l) * r;
  return { x, z, face: Math.atan2(slot.x - x, slot.z - z) };
}

function Worker({ view, model, order, onTap }: { view: WorkerView; model: TownModel; order: number; onTap?: (id: string) => void }) {
  const group = useRef<THREE.Group>(null);
  const [hover, setHover] = useState(false);
  const tag = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!hover || !onTap) return;
    document.body.style.cursor = "pointer";
    return () => { document.body.style.cursor = ""; };
  }, [hover, onTap]);
  const arm = useRef<THREE.Group>(null);
  const spark = useRef<THREE.Mesh>(null);
  const walker = useRef<Walker | null>(null);
  const offset = useRef(0);
  walker.current ??= new Walker(`pad${(order % LAYOUT.plaza.pads.length) + 1}`);
  const node = targetNode(model, view, order);
  const task = view.taskId ? model.tasks.find((t) => t.id === view.taskId) : undefined;
  const slot = task ? LAYOUT.zones[task.zone - 1]?.slots[task.slot] : undefined;
  const spot = useMemo(() => (task && slot ? workSpot(task.zone, slot) : null), [task?.zone, slot]); // eslint-disable-line react-hooks/exhaustive-deps
  const tagColor = WORKER_TAG_COLORS[order % WORKER_TAG_COLORS.length];
  const accent = task ? STATE_COLOR[task.status] : tagColor;
  const building = task?.status === "running" && !task.recovering;
  const phase = useMemo(() => (order * 0.37) % 1, [order]);

  useFrame((_, dt) => {
    const w = walker.current!;
    w.go(node);
    w.step(dt);
    const g = group.current;
    if (!g) return;
    const arrived = !w.moving && spot !== null && w.target === node;
    tag.current?.classList.toggle("marker", !hover && !arrived);
    offset.current = ease(offset.current, arrived ? 1 : 0, dt, 6);
    const o = offset.current;
    const x = spot ? w.x + (spot.x - w.x) * o : w.x;
    const z = spot ? w.z + (spot.z - w.z) * o : w.z;
    g.position.set(x, w.moving ? Math.abs(Math.sin(performance.now() / 90)) * 0.06 : 0, z);
    if (w.moving) g.rotation.y = w.heading;
    else if (spot && o > 0.5) g.rotation.y = spot.face;
    const working = building && arrived && o > 0.9;
    const t = (performance.now() / 520 + phase) % 1;
    const swing = working ? (t < 0.25 ? t / 0.25 : 1 - (t - 0.25) / 0.75) : 0;
    if (arm.current) arm.current.rotation.x = -1.9 + swing * 1.9;
    if (spark.current) {
      const hit = working && t < 0.3 && t > 0.2;
      spark.current.visible = hit;
      if (hit) spark.current.rotation.y += dt * 20;
    }
  });

  return (
    <group
      ref={group}
      onClick={(e) => {
        e.stopPropagation();
        onTap?.(view.id);
      }}
      onPointerOver={() => setHover(true)}
      onPointerOut={() => setHover(false)}
    >
      <mesh position={[0, 0.5, 0]} castShadow>
        <boxGeometry args={[0.54, 0.5, 0.4]} />
        <meshStandardMaterial color="#f1f5f9" roughness={0.7} />
      </mesh>
      <mesh position={[0, 0.98, 0]} castShadow>
        <boxGeometry args={[0.46, 0.38, 0.4]} />
        <meshStandardMaterial color="#ffffff" roughness={0.7} />
      </mesh>
      <mesh position={[0, 0.99, 0.21]}>
        <boxGeometry args={[0.34, 0.16, 0.02]} />
        <meshStandardMaterial color={accent} emissive={accent} emissiveIntensity={0.45} />
      </mesh>
      <mesh position={[0, 1.22, 0]} castShadow>
        <boxGeometry args={[0.5, 0.09, 0.44]} />
        <meshStandardMaterial color={C.hardhat} roughness={0.6} />
      </mesh>
      <group ref={arm} position={[0.33, 0.68, 0]} rotation={[-1.9, 0, 0]}>
        <mesh position={[0, -0.18, 0]}>
          <boxGeometry args={[0.1, 0.36, 0.1]} />
          <meshStandardMaterial color="#cbd5e1" roughness={0.7} />
        </mesh>
        <mesh position={[0, -0.36, 0.14]}>
          <boxGeometry args={[0.05, 0.05, 0.3]} />
          <meshStandardMaterial color="#94a3b8" roughness={0.7} />
        </mesh>
        <mesh position={[0, -0.36, 0.3]}>
          <boxGeometry args={[0.16, 0.1, 0.1]} />
          <meshStandardMaterial color="#64748b" roughness={0.5} metalness={0.3} />
        </mesh>
      </group>
      <mesh ref={spark} geometry={GEO.spark} position={[0.33, 0.3, 0.45]} visible={false}>
        <meshStandardMaterial color="#fbbf24" emissive="#f59e0b" emissiveIntensity={2} toneMapped={false} />
      </mesh>
      {/* The pads are close together. Expand the marker into a name at the
          assigned building or when inspecting a worker in the plaza. */}
      <Html
        position={[0, view.taskId ? 2.1 + ((task?.slot ?? order) % 3) * 0.55 : 1.48 + (order % 4) * 0.38, 0]}
        center
        zIndexRange={[12, 0]}
      >
        <span
          ref={tag}
          className="worker-tag"
          style={{ background: tagColor }}
          title={agentLabel(view.id, task?.role) + (onTap ? " (click to stop)" : "")}
        >
          <svg width="9" height="9" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M1 1l4 10 1.8-4.2L11 5 1 1z" fill="currentColor" />
          </svg>
          <span>{agentLabel(view.id, task?.role)}</span>
        </span>
      </Html>
    </group>
  );
}

export function TownLive({ model, onWorkerTap }: { model: TownModel; onWorkerTap?: (id: string) => void }) {
  const workers = useMemo(() => model.workers.filter((w) => !w.gone).sort((a, b) => a.id.localeCompare(b.id)), [model.workers]);
  return (
    <>
      {model.tasks.map((t) => {
        const slot = LAYOUT.zones[t.zone - 1].slots[t.slot];
        return slot ? <Building key={t.id} task={t} slot={slot} color={ZONE_COLORS[t.zone - 1]} /> : null;
      })}
      {workers.map((w, i) => (
        <Worker key={w.id} view={w} model={model} order={i} onTap={onWorkerTap} />
      ))}
      {(() => {
        const seen = new Set<string>();
        return model.zones.map((z) => {
          const spec = LAYOUT.zones[z.zone - 1];
          const names = model.tasks.filter((t) => t.zone === z.zone).map((t) => t.name);
          const done = z.tasks > 0 && z.built === z.tasks;
          const dupGroup = Boolean(z.label && seen.has(z.label));
          if (z.label) seen.add(z.label);
          const title = dupGroup && names.length === 1
            ? names[0]
            : z.label || (names.length === 1 ? names[0] : districtTitle(z.zone));
          return (
            <Html key={spec.id} position={zoneLabelAt(spec)} center zIndexRange={[10, 0]} className="label3d zone">
              <span className="zone-dot" style={{ background: ZONE_COLORS[z.zone - 1] }} aria-hidden="true" />
              <strong>{title}</strong>
              {done && <span className="done-check" aria-label="Completed">✓</span>}
            </Html>
          );
        });
      })()}
    </>
  );
}
