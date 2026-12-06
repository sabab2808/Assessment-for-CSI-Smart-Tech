import { useId, type ReactElement } from "react";
import type { Direction, Junction, PresentVehicle, Signal, VehicleType } from "../api/types";
import { PHASE_OF } from "../api/types";

/**
 * Plan view of one cross junction (right-hand traffic). Each approach shows its
 * signal head: the lit lamp is what the controller CONFIRMED (actual); the caret
 * beside the head marks what we COMMANDED (desired). When they differ the head is
 * drawn with a dashed frame.
 */

const C = 180; // centre
const R = 55; // half road width
const BOX = { a: C - R, b: C + R };

interface ArmGeometry {
  /** incoming lane rectangle */
  lane: { x: number; y: number; w: number; h: number };
  /** position of the n-th queued vehicle (0 = at the stop line) */
  slot: (offset: number, length: number) => { x: number; y: number; w: number; h: number };
  stop: { x1: number; y1: number; x2: number; y2: number };
  head: { x: number; y: number; vertical: boolean };
  label: { x: number; y: number; anchor: "start" | "middle" | "end" };
  /** arm rectangle (both lanes) for absent approaches */
  arm: { x: number; y: number; w: number; h: number };
}

const W = 18; // vehicle width across the lane
const GEOM: Record<Direction, ArmGeometry> = {
  NORTH: {
    lane: { x: BOX.a, y: 0, w: R, h: BOX.a },
    slot: (o, l) => ({ x: BOX.a + (R - W) / 2, y: BOX.a - 8 - o - l, w: W, h: l }),
    stop: { x1: BOX.a, y1: BOX.a - 4, x2: C, y2: BOX.a - 4 },
    head: { x: BOX.a - 30, y: BOX.a - 66, vertical: true },
    label: { x: C, y: 16, anchor: "middle" },
    arm: { x: BOX.a, y: 0, w: 2 * R, h: BOX.a },
  },
  SOUTH: {
    lane: { x: C, y: BOX.b, w: R, h: 360 - BOX.b },
    slot: (o, l) => ({ x: C + (R - W) / 2, y: BOX.b + 8 + o, w: W, h: l }),
    stop: { x1: C, y1: BOX.b + 4, x2: BOX.b, y2: BOX.b + 4 },
    head: { x: BOX.b + 8, y: BOX.b + 8, vertical: true },
    label: { x: C, y: 352, anchor: "middle" },
    arm: { x: BOX.a, y: BOX.b, w: 2 * R, h: 360 - BOX.b },
  },
  EAST: {
    lane: { x: BOX.b, y: BOX.a, w: 360 - BOX.b, h: R },
    slot: (o, l) => ({ x: BOX.b + 8 + o, y: BOX.a + (R - W) / 2, w: l, h: W }),
    stop: { x1: BOX.b + 4, y1: BOX.a, x2: BOX.b + 4, y2: C },
    head: { x: BOX.b + 8, y: BOX.a - 30, vertical: false },
    label: { x: 352, y: BOX.a - 40, anchor: "end" },
    arm: { x: BOX.b, y: BOX.a, w: 360 - BOX.b, h: 2 * R },
  },
  WEST: {
    lane: { x: 0, y: C, w: BOX.a, h: R },
    slot: (o, l) => ({ x: BOX.a - 8 - o - l, y: C + (R - W) / 2, w: l, h: W }),
    stop: { x1: BOX.a - 4, y1: C, x2: BOX.a - 4, y2: BOX.b },
    head: { x: BOX.a - 66, y: BOX.b + 8, vertical: false },
    label: { x: 8, y: BOX.b + 52, anchor: "start" },
    arm: { x: 0, y: BOX.a, w: BOX.a, h: 2 * R },
  },
};

const LENGTH: Record<VehicleType, number> = { TRUCK: 34, EMPLOYEE_VEHICLE: 22, FORKLIFT: 16, EMERGENCY: 26 };
const ORDER: Signal[] = ["RED", "YELLOW", "GREEN"];

function SignalHead({ dir, actual, desired }: { dir: Direction; actual: Signal; desired: Signal }) {
  const g = GEOM[dir].head;
  const pending = actual !== desired;
  const lampAt = (i: number) => (g.vertical ? { cx: g.x + 11, cy: g.y + 11 + i * 18 } : { cx: g.x + 11 + i * 18, cy: g.y + 11 });
  const body = g.vertical ? { w: 22, h: 58 } : { w: 58, h: 22 };
  const caret = (() => {
    const i = ORDER.indexOf(desired);
    const p = lampAt(i);
    return g.vertical
      ? `M ${g.x - 9} ${p.cy - 5} L ${g.x - 3} ${p.cy} L ${g.x - 9} ${p.cy + 5} Z`
      : `M ${p.cx - 5} ${g.y - 9} L ${p.cx} ${g.y - 3} L ${p.cx + 5} ${g.y - 9} Z`;
  })();
  return (
    <g className={`head ${pending ? "head-pending" : ""}`}>
      <title>{`${dir}: confirmed ${actual}, commanded ${desired}`}</title>
      <rect x={g.x} y={g.y} width={body.w} height={body.h} rx={2} className="head-body" />
      {pending && <rect x={g.x - 3} y={g.y - 3} width={body.w + 6} height={body.h + 6} className="head-frame" />}
      {ORDER.map((sig, i) => (
        <circle key={sig} {...lampAt(i)} r={6.5} className={actual === sig ? `lit lit-${sig.toLowerCase()}` : "unlit"} />
      ))}
      <path d={caret} className="caret" />
    </g>
  );
}

function Vehicles({ dir, vehicles, ghosts }: { dir: Direction; vehicles: PresentVehicle[]; ghosts: VehicleType[] }) {
  const g = GEOM[dir];
  const all = [...vehicles.map((v) => ({ type: v.vehicle_type, ghost: false, id: v.vehicle_id })), ...ghosts.map((t, i) => ({ type: t, ghost: true, id: `ghost-${i}` }))];
  // NORTH and SOUTH have their arm label at the far end of the lane, so their queue (and its "+n" count) stops short of it.
  const room = (dir === "NORTH" || dir === "WEST" ? BOX.a : 360 - BOX.b) - 30 - (dir === "NORTH" || dir === "SOUTH" ? 12 : 0);
  let offset = 0;
  const shown: ReactElement[] = [];
  let hidden = 0;
  for (const v of all) {
    const len = LENGTH[v.type];
    if (offset + len > room) {
      hidden++;
      continue;
    }
    const r = g.slot(offset, len);
    shown.push(
      <g key={v.id} className={`veh veh-${v.type.toLowerCase()} ${v.ghost ? "veh-ghost" : ""}`}>
        <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={1.5} />
        {v.type === "EMERGENCY" && (
          <text x={r.x + r.w / 2} y={r.y + r.h / 2 + 3.5} textAnchor="middle" className="veh-tag">
            E
          </text>
        )}
      </g>,
    );
    offset += len + 4;
  }
  // The "+n" count goes just past the last vehicle shown (4 px gap), never on top of it.
  const end = g.slot(offset, 0);
  const placements: Record<Direction, { x: number; y: number; anchor: "start" | "middle" | "end" }> = {
    NORTH: { x: end.x + W / 2, y: end.y, anchor: "middle" },
    SOUTH: { x: end.x + W / 2, y: end.y + 9, anchor: "middle" },
    EAST: { x: end.x, y: end.y + W / 2 + 4, anchor: "start" },
    WEST: { x: end.x, y: end.y + W / 2 + 4, anchor: "end" },
  };
  const count = placements[dir];
  return (
    <g>
      {shown}
      {hidden > 0 && (
        <text x={count.x} y={count.y} className="overflow" textAnchor={count.anchor}>
          +{hidden}
        </text>
      )}
    </g>
  );
}

export function JunctionPlan({ j, ghosts }: { j: Junction; ghosts: Array<{ direction: Direction; type: VehicleType }> }) {
  // The console can show the plan in more than one view, so SVG ids must be unique per instance.
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const hatchId = `hatch-${uid}`;
  const arrowId = `arrowhead-${uid}`;
  const present = new Set(j.config.approaches);
  const arrow = (dir: Direction) => {
    // straight-through movement for the approach, across the box
    const a = {
      NORTH: `M ${C - R / 2} ${BOX.a + 6} L ${C - R / 2} ${BOX.b - 10}`,
      SOUTH: `M ${C + R / 2} ${BOX.b - 6} L ${C + R / 2} ${BOX.a + 10}`,
      EAST: `M ${BOX.b - 6} ${C - R / 2} L ${BOX.a + 10} ${C - R / 2}`,
      WEST: `M ${BOX.a + 6} ${C + R / 2} L ${BOX.b - 10} ${C + R / 2}`,
    };
    return a[dir];
  };
  const movers = (["NORTH", "SOUTH", "EAST", "WEST"] as const).filter((d) => present.has(d) && j.desired_signals[d] === "GREEN");
  const next = j.next_phase;

  return (
    <svg viewBox="0 0 360 360" className="plan" role="img" aria-label={`Plan of ${j.name}`}>
      <defs>
        <pattern id={hatchId} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="8" height="8" fill="#d2d3ce" />
          <line x1="4" y1="0" x2="4" y2="8" stroke="#a3a49e" strokeWidth="2" />
        </pattern>
        <marker id={arrowId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" className="arrowhead" />
        </marker>
      </defs>

      <rect x={0} y={0} width={360} height={360} className="ground" />
      {(["NORTH", "SOUTH", "EAST", "WEST"] as const).map((d) => (
        <rect key={d} x={GEOM[d].arm.x} y={GEOM[d].arm.y} width={GEOM[d].arm.w} height={GEOM[d].arm.h} className={present.has(d) ? "road" : "arm-absent"} fill={present.has(d) ? undefined : `url(#${hatchId})`} />
      ))}
      <rect x={BOX.a} y={BOX.a} width={2 * R} height={2 * R} className={`box ${j.stage === "ALL_RED" ? "box-clear" : ""}`} />

      {/* centre lines */}
      {present.has("NORTH") && <line x1={C} y1={0} x2={C} y2={BOX.a - 12} className="centre" />}
      {present.has("SOUTH") && <line x1={C} y1={BOX.b + 12} x2={C} y2={360} className="centre" />}
      {present.has("WEST") && <line x1={0} y1={C} x2={BOX.a - 12} y2={C} className="centre" />}
      {present.has("EAST") && <line x1={BOX.b + 12} y1={C} x2={360} y2={C} className="centre" />}

      {(["NORTH", "SOUTH", "EAST", "WEST"] as const).map((d) =>
        present.has(d) ? (
          <g key={d}>
            <line {...GEOM[d].stop} className={`stop ${j.desired_signals[d] === "GREEN" ? "" : "stop-held"}`} />
            <Vehicles dir={d} vehicles={j.vehicles.filter((v) => v.direction === d)} ghosts={ghosts.filter((g) => g.direction === d).map((g) => g.type)} />
            <SignalHead dir={d} actual={j.actual_signals[d]} desired={j.desired_signals[d]} />
            <text x={GEOM[d].label.x} y={GEOM[d].label.y} textAnchor={GEOM[d].label.anchor} className="arm-label">
              {d} <tspan className="arm-q">{j.queues[d]}</tspan>
            </text>
          </g>
        ) : (
          <text key={d} x={GEOM[d].arm.x + GEOM[d].arm.w / 2} y={GEOM[d].arm.y + GEOM[d].arm.h / 2 + 4} textAnchor="middle" className="absent-label">
            NO {d} APPROACH
          </text>
        ),
      )}

      {movers.map((d) => (
        <path key={d} d={arrow(d)} className="move" markerEnd={`url(#${arrowId})`} />
      ))}
      {next &&
        (["NORTH", "SOUTH", "EAST", "WEST"] as const)
          .filter((d) => present.has(d) && PHASE_OF[d] === next && !movers.includes(d))
          .map((d) => <path key={`n-${d}`} d={arrow(d)} className="move move-next" markerEnd={`url(#${arrowId})`} />)}

      <text x={C} y={C + 4} textAnchor="middle" className="box-label">
        {j.stage === "ALL_RED" ? "ALL RED" : j.stage === "YELLOW" ? "CLEARING" : ""}
      </text>
    </svg>
  );
}
