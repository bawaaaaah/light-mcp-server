/** Joint adjustment of level moving heads and shared marks. No venue writes, DMX output or clock. */
import type { Position } from "../engine/move.js";
import { pointing, type HeadFrame } from "./beam-direction.js";
import { wrapYaw } from "./orientation.js";
import type { Point3 } from "./target-aim.js";
import { REFUSED_RMS_DEG, REFUSED_SIGHT_DEG, SIGHT_SIGMA_DEG, widthSigma, type PositionUncertainty } from "./placement-uncertainty.js";
import { surveyControls } from "./survey-controls.js";
import { covariance, derivatives, leastSquares } from "./triangulation-fit.js";

export interface SurveyPrior<T> { value: T; sigma: number }
interface SpatialPrior extends SurveyPrior<Point3> { zSigma?: number }
export interface SurveyHead extends HeadFrame {
  id: string;
  position?: Point3;
  invertPan?: boolean;
  invertTilt?: boolean;
  swapPanTilt?: boolean;
  solveTilt: boolean;
  positionPrior?: SpatialPrior;
  yawPrior?: SurveyPrior<number>;
  tiltPrior?: SurveyPrior<number>;
}
export interface SurveyPoint {
  id: string;
  floorZ?: number;
  /** Surveyed object in metres in the native stage frame (x right, y upstage, z up). */
  knownPosition?: Point3;
  positionPrior?: SpatialPrior;
  /** Output pan/tilt, after inversion and channel swap, as actually sent. One record per fixture. */
  sights: readonly (Position & { fixture: string })[];
}
export type SurveyScale =
  | { kind: "relative" }
  | { kind: "anchors" }
  | { kind: "stageWidth"; zone?: string; metres?: number; sigma?: number }
  | { kind: "height"; fixture: string; metres: number }
  | { kind: "distance"; between: "fixtures" | "points"; a: string; b: string; metres: number };
export type SurveyPlacement = { fixture: string; anchor: { kind: "fixture" | "point"; id: string } } & ({ offset: Point3 } | { metres: number });
export interface Survey {
  /** In an eye placement the reference pose also has finite uncertainty. */
  softFrame?: boolean;
  /** Drawing coordinates for converting a stage width estimate to a common horizontal scale. */
  stageDrawing?: { width: number; centre: { x: number; y: number }; edges?: { left: string; right: string } };
  /** Exact native XYZ vector from anchor to fixture, or a tape distance (metres). */
  placements?: readonly SurveyPlacement[];
  fixtures: readonly SurveyHead[];
  points: readonly SurveyPoint[];
  reference: string;
  scale: SurveyScale;
  /** One-sigma angular repeatability per tangent component, degrees. */
  sightSigmaDeg?: number;
}
export interface SurveyCoverage {
  parameters: number;
  observations: number;
  /** Lower bound. A full count still needs independent angles and a connected survey. */
  missingSights: number;
  /** Extra unconstrained marks needed when even filling the current grid falls below the parameter count. */
  additionalPoints: number;
  underseen: { point: string; fixtures: string[] }[];
  underseenFixtures: { fixture: string; sights: number; missingSights: number }[];
  unseenPairs: { point: string; fixture: string }[];
  connected: boolean;
}
export type SurveyFailure = "invalid-input" | "inconsistent-controls" | "insufficient-anchors" | "reference-position" | "height-needs-floor" | "relative-floor-levels" | "coverage" | "degenerate" | "aligned-points" | "nonphysical" | "no-convergence" | "high-residual";
export interface SightResidual { fixture: string; point: string; errorDeg: number }
export interface SurveySolution {
  ok: true;
  units: "metres" | "relative";
  fixtures: { id: string; position: Point3; yaw: number; tiltOffset: number; errorDeg: number; positionSigma: number; uncertainty: PositionUncertainty; yawSigma: number; tiltOffsetSigma: number }[];
  points: { id: string; position: Point3; errorDeg: number | null }[];
  sights: SightResidual[];
  checkInversions: string[];
}
export type SurveyResult = SurveySolution | {
  ok: false; reason: SurveyFailure; coverage?: SurveyCoverage; checkInversions?: string[];
  /** With « high-residual », the sights to take again first, worst first; absent when none stands out from the others. */
  suspects?: SightResidual[];
};

const degrees = 180 / Math.PI;
const axes = ["x", "y", "z"] as const;
const minus = (a: Point3, b: Point3): Point3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const plus = (a: Point3, b: Point3): Point3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const times = (a: Point3, k: number): Point3 => ({ x: a.x * k, y: a.y * k, z: a.z * k });
const dot = (a: Point3, b: Point3) => a.x * b.x + a.y * b.y + a.z * b.z;
const norm = (a: Point3) => Math.hypot(a.x, a.y, a.z);
const cross = (a: Point3, b: Point3): Point3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const positive = (n: number) => Number.isFinite(n) && n > 0;
const finitePoint = (p: Point3) => axes.every(axis => Number.isFinite(p[axis]));
const goodPrior = <T>(p: SurveyPrior<T> | undefined, finite: (x: T) => boolean) => !p || (positive(p.sigma) && finite(p.value));
const mean = (v: number[]) => v.reduce((total, x) => total + x, 0) / v.length;

/** Metric controls remove global translation. Separate horizontal controls also determine heading. */
function controlFrame(s: Survey) {
  const anchors = s.points.flatMap(p => p.knownPosition ? [p.knownPosition] : []);
  const first = anchors[0];
  const floor = s.points.find(p => p.floorZ !== undefined)?.floorZ;
  const heading = !!first && anchors.some(p => Math.hypot(p.x - first.x, p.y - first.y) > 1e-7);
  const scale = !!first && (anchors.some(p => norm(minus(p, first)) > 1e-7) || s.points.some(p => p.floorZ !== undefined && Math.abs(p.floorZ - first.z) > 1e-7));
  const fixedDistance = s.scale.kind === "distance" && s.scale.between === "points" &&
    [s.scale.a, s.scale.b].every(id => s.points.find(p => p.id === id)?.knownPosition);
  return { first, floor, heading, scale, fixedDistance };
}

function inputFailure(s: Survey): SurveyFailure | undefined {
  const ids = new Set(s.fixtures.map(h => h.id));
  const marks = new Set(s.points.map(p => p.id));
  const frame = controlFrame(s);
  const reference = s.fixtures.find(h => h.id === s.reference);
  if (!reference || (!reference.position && !frame.first)) return "reference-position";
  if (s.fixtures.length < 2 || ids.size !== s.fixtures.length || marks.size !== s.points.length || !positive(s.sightSigmaDeg ?? SIGHT_SIGMA_DEG)) return "invalid-input";
  for (const h of s.fixtures) {
    if (!positive(h.panMax) || !positive(h.tiltMax) || ![h.yaw, h.panOffset, h.tiltOffset].every(Number.isFinite) || (h.position && !finitePoint(h.position)) ||
      (h.positionPrior?.zSigma !== undefined && !positive(h.positionPrior.zSigma)) || !goodPrior(h.positionPrior, finitePoint) || !goodPrior(h.yawPrior, Number.isFinite) || !goodPrior(h.tiltPrior, Number.isFinite)) return "invalid-input";
  }
  for (const p of s.points) {
    if (p.knownPosition && (!finitePoint(p.knownPosition) || (p.floorZ !== undefined && Math.abs(p.floorZ - p.knownPosition.z) > 1e-7))) return "invalid-input";
    if ((p.floorZ !== undefined && !Number.isFinite(p.floorZ)) || (p.positionPrior?.zSigma !== undefined && !positive(p.positionPrior.zSigma)) || !goodPrior(p.positionPrior, finitePoint) || new Set(p.sights.map(v => v.fixture)).size !== p.sights.length) return "invalid-input";
    if (p.sights.some(v => !ids.has(v.fixture) || ![v.pan, v.tilt].every(x => x >= 0 && x <= 1))) return "invalid-input";
  }
  const controls = s.placements?.length ? surveyControls(s) : undefined;
  if (s.placements?.length && (!controls || !controls.consistent)) return "inconsistent-controls";
  const floors = new Set(s.points.flatMap(p => p.floorZ === undefined ? [] : [p.floorZ]));
  const scale = s.scale;
  if (scale.kind === "stageWidth") {
    const drawing = s.stageDrawing;
    if (!drawing || !positive(drawing.width) || ![drawing.centre.x, drawing.centre.y].every(Number.isFinite) ||
      !positive(scale.metres ?? drawing.width) || (scale.sigma !== undefined && !positive(scale.sigma))) return "invalid-input";
    if (drawing.edges && (drawing.edges.left === drawing.edges.right || !marks.has(drawing.edges.left) || !marks.has(drawing.edges.right))) return "invalid-input";
    if (!s.fixtures.some(h => h.positionPrior) && !s.points.some(p => p.positionPrior)) return "insufficient-anchors";
    return;
  }
  if (scale.kind === "anchors") return frame.scale || controls?.withScale ? undefined : "insufficient-anchors";
  if (scale.kind === "relative") {
    if (frame.first || controls) return "invalid-input";
    if (floors.size > 1) return "relative-floor-levels";
    // Spatial priors carry metres, which cannot be mixed with a unitless reconstruction.
    if (s.fixtures.some(h => h.positionPrior) || s.points.some(p => p.positionPrior)) return "invalid-input";
  } else {
    if (!positive(scale.metres)) return "invalid-input";
    if (scale.kind === "height") {
      if (!ids.has(scale.fixture)) return "invalid-input";
      if (!floors.size && !frame.first && !s.softFrame && !controls?.withScale) return "height-needs-floor";
    } else {
      const names = scale.between === "fixtures" ? ids : marks;
      if (scale.a === scale.b || !names.has(scale.a) || !names.has(scale.b)) return "invalid-input";
      if (scale.between === "points") {
        const pa = s.points.find(p => p.id === scale.a)!;
        const pb = s.points.find(p => p.id === scale.b)!;
        if (pa.knownPosition && pb.knownPosition && Math.abs(norm(minus(pa.knownPosition, pb.knownPosition)) - scale.metres) > 1e-6) return "invalid-input";
        const a = pa.knownPosition?.z ?? pa.floorZ;
        const b = pb.knownPosition?.z ?? pb.floorZ;
        if (a !== undefined && b !== undefined && Math.abs(a - b) > scale.metres) return "invalid-input";
      }
    }
  }
}

/** Exact controls on translations and angles, shared by the parameterization and coverage accounting. */
function freedoms(s: Survey) {
  const { first, floor, heading, fixedDistance } = controlFrame(s);
  const heads = s.fixtures.map(h => ({
    xy: h.id !== s.reference || !!first || !!s.softFrame,
    z: !(s.scale.kind === "height" && h.id === s.scale.fixture) && !(h.id === s.reference && !first && !s.softFrame && floor === undefined),
    yaw: h.id !== s.reference || heading || !!s.softFrame,
    tilt: h.solveTilt,
  }));
  const marks = s.points.map(p => ({ xy: !p.knownPosition, z: !p.knownPosition && p.floorZ === undefined }));
  const scale = s.scale;
  let ends: number[] = [];
  let codimension = 0;
  if (scale.kind === "relative") {
    const ref = s.fixtures.findIndex(h => h.id === s.reference);
    ends = [ref, ref === 0 ? 1 : 0];
    codimension = 1;
  } else if (scale.kind === "distance" && !fixedDistance) {
    const index = (id: string) => scale.between === "fixtures" ? s.fixtures.findIndex(h => h.id === id) : heads.length + s.points.findIndex(p => p.id === id);
    ends = [index(scale.a), index(scale.b)];
    codimension = 1;
    if (scale.between === "points") {
      const [a, b] = ends.map(i => s.points[i - heads.length]).map(p => p?.knownPosition?.z ?? p?.floorZ);
      // Equal known vertical separation and measured distance also force both horizontal offsets to zero.
      if (a !== undefined && b !== undefined && Math.abs(a - b) === scale.metres) codimension = 2;
    }
  }
  return { heads, marks, ends, codimension };
}

/** Count independent measurements and report actual fixture/mark gaps before running the adjustment. */
export function surveyCoverage(s: Survey): SurveyCoverage {
  const controls = s.placements?.length ? surveyControls(s) : undefined;
  const { heads, marks, ends, codimension } = freedoms(s);
  const spatial = [...heads, ...marks].map(f => 2 * Number(f.xy) + Number(f.z));
  const spatialPriors = [...s.fixtures, ...s.points].map((item, i) => item.positionPrior ? spatial[i] : 0);
  const remainingAngles = heads.map((h, i) => Number(h.yaw && !s.fixtures[i].yawPrior) + Number(h.tilt && !s.fixtures[i].tiltPrior));
  const parameters = controls ? controls.parameters : spatial.reduce((a, b) => a + b, 0) + heads.reduce((n, h) => n + Number(h.yaw) + Number(h.tilt), 0) - codimension;
  // Priors on both endpoints span at most the dimension of the baseline-constrained pair.
  const redundant = ends.every(i => spatialPriors[i] === spatial[i]) ? codimension : 0;
  const priorCount = controls ? controls.priors + controls.lengths : spatialPriors.reduce((a, b) => a + b, 0) - redundant +
    heads.reduce((n, h, i) => n + Number(h.yaw && !!s.fixtures[i].yawPrior) + Number(h.tilt && !!s.fixtures[i].tiltPrior), 0);
  const underseenFixtures = s.fixtures.flatMap((h, i) => {
    const sights = s.points.filter(p => p.sights.some(v => v.fixture === h.id)).length;
    // Holding all other parameters fixed gives the necessary local equation count.
    const positionDof = Math.max(0, spatial[i] - spatialPriors[i] - (ends.includes(i) ? codimension : 0));
    const minimum = Math.max(1, Math.ceil((controls?.missingForHead(i) ?? (positionDof + remainingAngles[i])) / 2));
    const deficit = Math.max(0, minimum - sights);
    return deficit ? [{ fixture: h.id, sights, missingSights: deficit }] : [];
  });
  const observations = s.points.reduce((n, p) => n + p.sights.length, 0);
  const seen = new Set([s.reference]);
  if (s.softFrame) for (const h of s.fixtures) if (h.positionPrior) seen.add(h.id);
  for (let n = 0; n < s.fixtures.length; n++) {
    for (const link of controls?.links ?? []) {
      const fixture = s.fixtures[link.a].id;
      if (link.b < s.fixtures.length) {
        const other = s.fixtures[link.b].id;
        if (seen.has(fixture) || seen.has(other)) { seen.add(fixture); seen.add(other); }
      }
    }
    const reachesControls = (controls?.links.some(l => l.b >= s.fixtures.length && seen.has(s.fixtures[l.a].id)) ?? false) || s.points.some(p => p.knownPosition && p.sights.some(v => seen.has(v.fixture)));
    if (reachesControls) for (const link of controls?.links ?? []) if (link.b >= s.fixtures.length) seen.add(s.fixtures[link.a].id);
    for (const p of s.points) if ((reachesControls && p.knownPosition) || p.sights.some(v => seen.has(v.fixture))) for (const v of p.sights) seen.add(v.fixture);
  }
  const minimumViews = (p: SurveyPoint) => s.softFrame && p.positionPrior ? 0 : p.knownPosition ? (s.placements?.some(l => l.anchor.kind === "point" && l.anchor.id === p.id) ? 0 : 1) : 2;
  const underseen = s.points.filter(p => p.sights.length < minimumViews(p)).map(p => ({ point: p.id, fixtures: p.sights.map(v => v.fixture) }));
  const missingViews = s.points.reduce((n, p) => n + Math.max(0, minimumViews(p) - p.sights.length), 0);
  const unseenPairs = s.points.flatMap(p => s.fixtures.filter(h => !p.sights.some(v => v.fixture === h.id)).map(h => ({ point: p.id, fixture: h.id })));
  const deficitAtFullCoverage = parameters - priorCount - 2 * (observations + unseenPairs.length);
  // Each new free mark costs three coordinates and adds at most two equations per head.
  const additionalPoints = Math.max(0, Math.ceil(deficitAtFullCoverage / Math.max(1, 2 * s.fixtures.length - 3)));
  const missingHeadViews = underseenFixtures.reduce((n, h) => n + h.missingSights, 0);
  const missingSights = Math.max(missingHeadViews, Math.ceil((parameters + additionalPoints * 3 - priorCount) / 2) - observations, missingViews + 2 * additionalPoints);
  return {
    parameters, observations, missingSights, additionalPoints, connected: seen.size === s.fixtures.length, underseen, underseenFixtures, unseenPairs,
  };
}

function logical(h: SurveyHead, v: Position): Position {
  const pan = h.swapPanTilt ? v.tilt : v.pan;
  const tilt = h.swapPanTilt ? v.pan : v.tilt;
  return { pan: h.invertPan ? 1 - pan : pan, tilt: h.invertTilt ? 1 - tilt : tilt };
}

type Pose = { position: Point3; yaw: number; tiltOffset: number };
interface Scene { heads: Pose[]; marks: Point3[] }
interface Ray { origin: Point3; direction: Point3 }

/** Midpoint of the closest points on the two most independent forward rays. */
function closestForwardRays(rays: Ray[]): Point3 | undefined {
  let bestAngle = 1e-6;
  let best: Point3 | undefined;
  for (let i = 0; i < rays.length; i++) {
    const a = rays[i];
    for (const b of rays.slice(i + 1)) {
      const cosine = dot(a.direction, b.direction);
      const sine2 = 1 - cosine * cosine;
      if (sine2 <= bestAngle) continue;
      const gap = minus(b.origin, a.origin);
      const t = (dot(gap, a.direction) - cosine * dot(gap, b.direction)) / sine2;
      const u = cosine * t - dot(gap, b.direction);
      if (t <= 0 || u <= 0) continue;
      bestAngle = sine2;
      best = times(plus(plus(a.origin, times(a.direction, t)), plus(b.origin, times(b.direction, u))), 0.5);
    }
  }
  return best;
}

/** Coarse on-stage aid before a whole survey is solvable. Reject parallel, backward and visibly inconsistent rays. */
export function estimateSightPoint(heads: readonly SurveyHead[], mark: SurveyPoint): Point3 | undefined {
  const rays = mark.sights.flatMap(v => {
    const h = heads.find(f => f.id === v.fixture);
    return h?.position ? [{ origin: h.position, direction: pointing(h, logical(h, v)) }] : [];
  });
  const estimate = closestForwardRays(rays);
  if (!estimate) return undefined;
  const p = mark.floorZ === undefined ? estimate : { ...estimate, z: mark.floorZ };
  const agrees = rays.every(ray => {
    const delta = minus(p, ray.origin);
    return dot(delta, ray.direction) > Math.cos(3 / degrees) * norm(delta);
  });
  return agrees ? p : undefined;
}

function initialMark(rays: Ray[], floor: number, fixed: boolean): Point3 {
  const best = fixed ? undefined : closestForwardRays(rays);
  if (best) return best;
  const estimates = rays.flatMap(r => {
    const t = (floor - r.origin.z) / r.direction.z;
    return t > 0 && Number.isFinite(t) && Math.abs(r.direction.z) > 0.05 ? [plus(r.origin, times(r.direction, t))] : [];
  });
  if (estimates.length) return { x: mean(estimates.map(p => p.x)), y: mean(estimates.map(p => p.y)), z: floor };
  if (!rays.length) return { x: 0, y: 0, z: floor };
  return plus(rays[0].origin, times(rays[0].direction, Math.max(1, Math.abs(rays[0].origin.z - floor))));
}

/** Start unplaced heads from a planar similarity fit to shared marks projected from already placed heads. */
function initialScene(s: Survey, startYaw: number): Scene {
  const reference = s.fixtures.find(h => h.id === s.reference)!;
  const floor = s.points.find(p => p.floorZ !== undefined)?.floorZ ?? 0;
  const first = controlFrame(s).first;
  const refSeed = reference.position ?? { x: first!.x, y: first!.y, z: Math.max(first!.z, floor) + 3 };
  const height = s.scale.kind === "height" && s.scale.fixture === s.reference ? s.scale.metres : refSeed.z;
  const heads = s.fixtures.map((h, i) => ({
    position: { ...(h.position ?? h.positionPrior?.value ?? { x: refSeed.x + 2 * (i + 1), y: refSeed.y, z: height }) },
    yaw: h.yaw + (h.id === s.reference ? 0 : startYaw), tiltOffset: h.tiltOffset,
  }));
  heads[s.fixtures.indexOf(reference)].position.z = height;
  const placed = new Set(s.fixtures.filter(h => h.position || h.positionPrior).map(h => h.id));
  const idx = new Map(s.fixtures.map((h, i) => [h.id, i]));
  const raysFor = (p: SurveyPoint) => p.sights.filter(v => placed.has(v.fixture)).map(v => {
    const i = idx.get(v.fixture)!;
    return { origin: heads[i].position, direction: pointing({ ...s.fixtures[i], ...heads[i] }, logical(s.fixtures[i], v)) };
  });
  for (let pass = 0; pass < s.fixtures.length; pass++) {
    let added = false;
    for (const [i, h] of s.fixtures.entries()) {
      if (placed.has(h.id)) continue;
      const pairs = s.points.flatMap(p => {
        const v = p.sights.find(obs => obs.fixture === h.id);
        const rays = raysFor(p);
        if (!v || (!rays.length && !p.knownPosition && !p.positionPrior)) return [];
        const target = p.knownPosition ?? p.positionPrior?.value ?? initialMark(rays, p.floorZ ?? floor, p.floorZ !== undefined);
        const dir = pointing({ ...h, yaw: 0 }, logical(h, v));
        if (Math.abs(dir.z) < 0.05) return [];
        return [{ target, local: times(dir, (target.z - height) / dir.z) }];
      });
      if (pairs.length < 2) continue;
      const tx = mean(pairs.map(p => p.target.x));
      const ty = mean(pairs.map(p => p.target.y));
      const lx = mean(pairs.map(p => p.local.x));
      const ly = mean(pairs.map(p => p.local.y));
      let real = 0;
      let imag = 0;
      let denominator = 0;
      for (const { target, local } of pairs) {
        const x = local.x - lx;
        const y = local.y - ly;
        real += x * (target.x - tx) + y * (target.y - ty);
        imag += x * (target.y - ty) - y * (target.x - tx);
        denominator += x * x + y * y;
      }
      if (denominator < 1e-10 || Math.hypot(real, imag) < 1e-10) continue;
      real /= denominator;
      imag /= denominator;
      heads[i].yaw = Math.atan2(imag, real) * degrees + startYaw;
      heads[i].position = { x: tx - real * lx + imag * ly, y: ty - imag * lx - real * ly, z: floor + (height - floor) * Math.hypot(real, imag) };
      placed.add(h.id);
      added = true;
    }
    if (!added) break;
  }
  for (const h of s.fixtures) placed.add(h.id);
  const marks = s.points.map(p => ({ ...(p.knownPosition ?? p.positionPrior?.value ?? initialMark(raysFor(p), p.floorZ ?? floor, p.floorZ !== undefined)) }));
  return { heads, marks };
}

type ReadValue = (v: number[]) => number;
type ReadPoint = (v: number[]) => Point3;

/** Remove each gauge degree of freedom exactly. Readouts also propagate distance constraints into uncertainty. */
function parameterize(s: Survey, seed: Scene, controls: ReturnType<typeof surveyControls>) {
  const ref = s.fixtures.findIndex(h => h.id === s.reference);
  const { floor } = controlFrame(s);
  const free = freedoms(s);
  const initial: number[] = [];
  const variable = (x: number): ReadValue => {
    const i = initial.push(x) - 1;
    return v => v[i];
  };
  const fixed = (x: number): ReadValue => () => x;
  const positions = [...seed.heads.map(h => ({ ...h.position })), ...seed.marks.map(p => ({ ...p }))];
  if (controls) {
    const locate = controls.parameterize(positions, variable);
    const angles = s.fixtures.map((h, i) => ({
      yaw: controls.angular[i].yaw ? variable(seed.heads[i].yaw / degrees) : fixed(h.yaw / degrees),
      tilt: h.solveTilt ? variable(seed.heads[i].tiltOffset / degrees) : fixed(h.tiltOffset / degrees),
    }));
    const decodeControlled = (v: number[]): Scene => {
      const placed = locate(v);
      return { heads: angles.map((o, i) => ({ position: placed[i], yaw: degrees * o.yaw(v), tiltOffset: degrees * o.tilt(v) })), marks: placed.slice(s.fixtures.length) };
    };
    return { initial, decode: decodeControlled };
  }
  const reference = positions[ref];
  const scale = s.scale;
  if (scale.kind === "relative") {
    const base = { ...reference };
    const other = positions[ref === 0 ? 1 : 0];
    const unit = norm(minus(other, base)) || 1;
    // Floor marks locate the vertical origin, but the reference fixture can itself stand at that height.
    const referenceZ = floor === undefined ? 1 : (base.z - floor) / unit;
    for (let i = 0; i < positions.length; i++) {
      const offset = times(minus(positions[i], base), 1 / unit);
      positions[i] = { x: offset.x, y: offset.y, z: referenceZ + offset.z };
    }
  }

  const lockedZ: (number | undefined)[] = s.fixtures.map((h, i) => {
    if (free.heads[i].z) return undefined;
    return scale.kind === "height" && h.id === scale.fixture ? scale.metres : positions[i].z;
  });
  for (const point of s.points) lockedZ.push(point.knownPosition?.z ?? (point.floorZ === undefined ? undefined : scale.kind === "relative" ? 0 : point.floorZ));
  let [a = -1, b = -1] = free.ends;
  const length = scale.kind === "distance" ? scale.metres : 1;
  const fixedPoint = (i: number) => s.points[i - s.fixtures.length]?.knownPosition;
  if (b >= 0 && (fixedPoint(b) || b === ref || (!fixedPoint(a) && a !== ref && lockedZ[a] === undefined && lockedZ[b] !== undefined))) [a, b] = [b, a];
  const reads: ReadPoint[] = positions.map((p, i) => {
    if (fixedPoint(i)) return () => p;
    if (i === b) return () => p; // Replaced below by the measured baseline.
    const xy = i < s.fixtures.length ? free.heads[i].xy : free.marks[i - s.fixtures.length].xy;
    const x = xy ? variable(p.x) : fixed(p.x);
    const y = xy ? variable(p.y) : fixed(p.y);
    const z = lockedZ[i] === undefined ? variable(p.z) : fixed(lockedZ[i]);
    return v => ({ x: x(v), y: y(v), z: z(v) });
  });
  if (b >= 0) {
    const base = reads[a];
    const delta = minus(positions[b], positions[a]);
    if (lockedZ[b] === undefined) {
      // Stereographic coordinates avoid azimuth poles, including a perfectly vertical baseline.
      const axis = norm(delta) > 1e-8 ? times(delta, 1 / norm(delta)) : { x: 1, y: 0, z: 0 };
      const perpendicular = cross(axis, Math.abs(axis.z) < 0.8 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 });
      const side = times(perpendicular, 1 / norm(perpendicular));
      const up = cross(axis, side);
      const u = variable(0);
      const w = variable(0);
      reads[b] = v => {
        const x = u(v);
        const y = w(v);
        const r2 = x * x + y * y;
        return plus(base(v), times(plus(times(axis, 1 - r2), plus(times(side, 2 * x), times(up, 2 * y))), length / (1 + r2)));
      };
    } else {
      const z = lockedZ[b]!;
      const angle = free.codimension === 1 ? variable(Math.atan2(delta.y, delta.x)) : fixed(0);
      reads[b] = v => {
        const origin = base(v);
        const horizontal = Math.sqrt(length * length - (z - origin.z) ** 2);
        return { x: origin.x + horizontal * Math.cos(angle(v)), y: origin.y + horizontal * Math.sin(angle(v)), z };
      };
    }
  }
  const heads = s.fixtures.map((h, i) => {
    const yaw = free.heads[i].yaw ? variable(seed.heads[i].yaw / degrees) : fixed(h.yaw / degrees);
    const tilt = h.solveTilt ? variable(seed.heads[i].tiltOffset / degrees) : fixed(h.tiltOffset / degrees);
    return (v: number[]): Pose => ({ position: reads[i](v), yaw: yaw(v) * degrees, tiltOffset: tilt(v) * degrees });
  });
  const decode = (v: number[]): Scene => ({ heads: heads.map(read => read(v)), marks: reads.slice(heads.length).map(read => read(v)) });
  return { initial, decode };
}

function bundle(s: Survey, yawStart: number) {
  const controls = s.placements?.length ? surveyControls(s) : undefined;
  const { initial, decode } = parameterize(s, initialScene(s, yawStart), controls);
  // A single uncertain conversion from drawing coordinates to metres is shared by every drawn
  // position. Treating the width as independent noise on each mark would shrink it artificially.
  const width = s.scale.kind === "stageWidth" && s.stageDrawing ? {
    drawing: s.stageDrawing, metres: s.scale.metres ?? s.stageDrawing.width,
    sigma: s.scale.sigma ?? widthSigma(s.scale.metres ?? s.stageDrawing.width, s.scale.metres !== undefined),
  } : undefined;
  const scaleIndex = initial.length;
  const edges = width?.drawing.edges;
  const left = edges ? s.points.findIndex(p => p.id === edges.left) : -1;
  const right = edges ? s.points.findIndex(p => p.id === edges.right) : -1;
  if (width && !edges) initial.push(Math.log(width.metres / width.drawing.width));
  const sigma = (s.sightSigmaDeg ?? SIGHT_SIGMA_DEG) / degrees;
  const free = freedoms(s);
  const observations = s.points.flatMap((p, j) => p.sights.map(v => {
    const i = s.fixtures.findIndex(h => h.id === v.fixture);
    return { i, j, held: logical(s.fixtures[i], v) };
  }));
  function residual(v: number[]): number[] {
    const scene = decode(v);
    const values: number[] = [];
    for (const { i, j, held } of observations) {
      const frame = { ...s.fixtures[i], ...scene.heads[i] };
      const ray = pointing(frame, held);
      // A 90° tilt change gives the first unit tangent, even at the pan pole.
      const tangent = pointing({ ...frame, tiltOffset: frame.tiltOffset + 90 }, held);
      const towards = minus(scene.marks[j], frame.position);
      const x = dot(towards, tangent);
      const y = dot(towards, cross(ray, tangent));
      const along = dot(towards, ray);
      const radius = Math.hypot(x, y);
      if (radius <= 1e-14 * Math.max(1, norm(towards))) {
        values.push(along > 0 ? 0 : Math.PI / sigma, 0);
      } else {
        const weight = Math.atan2(radius, along) / (radius * sigma);
        values.push(weight * x, weight * y);
      }
    }
    // Sighted corners at both extremes directly observe their horizontal separation.
    // Other mark sets estimate the common scale through their positions on the drawing.
    const ratio = !width ? 1 : edges ? (scene.marks[right].x - scene.marks[left].x) / width.drawing.width : Math.exp(v[scaleIndex]);
    if (width) values.push((ratio * width.drawing.width - width.metres) / width.sigma);
    function positionPrior(p: Point3, f: { xy: boolean; z: boolean }, prior?: SpatialPrior): void {
      if (!prior) return;
      if (f.xy) for (const axis of ["x", "y"] as const) {
        const centre = width?.drawing.centre[axis] ?? 0;
        values.push((p[axis] - (centre + ratio * (prior.value[axis] - centre))) / prior.sigma);
      }
      if (f.z) values.push((p.z - prior.value.z) / (prior.zSigma ?? prior.sigma));
    }
    for (const [i, h] of s.fixtures.entries()) {
      const pose = scene.heads[i];
      positionPrior(pose.position, controls?.freedoms[i] ?? free.heads[i], h.positionPrior);
      if (h.yawPrior && (controls?.angular[i].yaw ?? free.heads[i].yaw)) values.push(wrapYaw(pose.yaw - h.yawPrior.value) / h.yawPrior.sigma);
      if (h.tiltPrior && h.solveTilt) values.push(wrapYaw(pose.tiltOffset - h.tiltPrior.value) / h.tiltPrior.sigma);
    }
    for (const [j, p] of s.points.entries()) positionPrior(scene.marks[j], controls?.freedoms[s.fixtures.length + j] ?? free.marks[j], p.positionPrior);
    if (controls) values.push(...controls.distances([...scene.heads.map(h => h.position), ...scene.marks]));
    return values;
  }
  const fit = leastSquares(initial, residual);
  const fittedScene = decode(fit.parameters);
  const residuals = residual(fit.parameters);
  const sights = observations.map(({ i, j }, k) => ({ fixture: s.fixtures[i].id, point: s.points[j].id, errorDeg: Math.hypot(residuals[2 * k], residuals[2 * k + 1]) * sigma * degrees }));
  return { ...fit, scene: fittedScene, sights, decode, residual, values: residuals };
}

const rms = (v: { errorDeg: number }[]) => Math.sqrt(mean(v.map(e => e.errorDeg ** 2)));

/** Ratio of transverse spread to survey diameter. A line (or coincident marks) has no useful side baseline. */
function aligned(marks: Point3[]): boolean {
  if (marks.length < 3) return true;
  let width = 0;
  let start = marks[0];
  let end = marks[0];
  for (const a of marks) for (const b of marks) {
    const distance = norm(minus(a, b));
    if (distance > width) { width = distance; start = a; end = b; }
  }
  if (width < 1e-9) return true;
  const baseline = minus(end, start);
  return marks.every(p => norm(cross(baseline, minus(p, start))) < 0.01 * width * width);
}

function physical(s: Survey, fit: ReturnType<typeof bundle>): boolean {
  if (fit.sights.some(v => !(v.errorDeg < 90))) return false;
  if (s.scale.kind !== "relative" || s.points.some(p => p.floorZ === 0)) {
    if (fit.scene.heads.some(h => h.position.z < -1e-6)) return false;
  }
  return fit.scene.heads.every(h => finitePoint(h.position)) && fit.scene.marks.every(finitePoint);
}

function fitSurvey(s: Survey): ReturnType<typeof bundle> {
  let best = bundle(s, 0);
  if (best.converged && physical(s, best) && rms(best.sights) < 1) return best;
  for (const yaw of [60, -60, 150]) {
    const candidate = bundle(s, yaw);
    const valid = candidate.converged && physical(s, candidate);
    const previousValid = best.converged && physical(s, best);
    if ((valid && !previousValid) || (valid === previousValid && candidate.cost < best.cost)) best = candidate;
    if (valid && rms(candidate.sights) < 1) break;
  }
  return best;
}

/** Test one fixture's signs at a time. Only report a suggestion when both its own and the joint fit improve substantially. */
function suspectedInversions(s: Survey, best: ReturnType<typeof bundle>): string[] {
  const suspects: string[] = [];
  for (const h of s.fixtures) {
    const original = rms(best.sights.filter(v => v.fixture === h.id));
    if (!(original > 3)) continue;
    for (const [pan, tilt] of [[true, false], [false, true], [true, true]]) {
      const changed = { ...h, invertPan: pan !== !!h.invertPan, invertTilt: tilt !== !!h.invertTilt };
      const trial = { ...s, fixtures: s.fixtures.map(head => head === h ? changed : head) };
      const adjusted = bundle(trial, 0);
      if (adjusted.converged && physical(trial, adjusted) && adjusted.cost < best.cost * 0.5 && rms(adjusted.sights.filter(v => v.fixture === h.id)) < original * 0.5) {
        suspects.push(h.id);
        break;
      }
    }
  }
  return suspects;
}

/** The few sights at least half as far off as the worst one; none when the error is spread over more. */
function standingOut(sights: readonly SightResidual[]): SightResidual[] | undefined {
  const sorted = [...sights].sort((a, b) => b.errorDeg - a.errorDeg);
  const out = sorted.filter(v => v.errorDeg >= sorted[0].errorDeg / 2);
  return out.length <= 3 ? out : undefined;
}

/** Head positions, shared marks, angular residuals and propagated position uncertainties in the declared units. */
export function triangulate(s: Survey): SurveyResult {
  const reason = inputFailure(s);
  if (reason) return { ok: false, reason };
  const coverage = surveyCoverage(s);
  if (!coverage.connected || coverage.missingSights || coverage.underseen.length || !coverage.observations) return { ok: false, reason: "coverage", coverage };
  const best = fitSurvey(s);
  const checkInversions = suspectedInversions(s, best);
  const fail = (why: SurveyFailure) => ({ ok: false as const, reason: why, ...(checkInversions.length ? { checkInversions } : {}) });
  const controls = s.placements?.length ? surveyControls(s) : undefined;
  // A tape measurement beyond three of its declared centimetre standard deviations needs rechecking.
  if (controls?.distances([...best.scene.heads.map(h => h.position), ...best.scene.marks]).some(e => Math.abs(e) > 3)) return fail("inconsistent-controls");
  if (!controls && !s.softFrame && aligned(best.scene.marks)) return fail("aligned-points");
  if (!physical(s, best)) return fail("nonphysical");
  const variance = covariance(best.parameters, best.residual);
  if (!variance) return fail("degenerate");
  if (!best.converged) return fail("no-convergence");
  if (rms(best.sights) > REFUSED_RMS_DEG || best.sights.some(v => v.errorDeg > REFUSED_SIGHT_DEG)) {
    const suspects = standingOut(best.sights);
    return { ...fail("high-residual"), ...(suspects ? { suspects } : {}) };
  }
  const scale = Math.max(1, best.cost / Math.max(1, best.values.length - best.parameters.length));
  const gradients = derivatives(best.parameters, v => best.decode(v).heads.flatMap(h => [h.position.x, h.position.y, h.position.z, h.yaw, h.tiltOffset]));
  return { ok: true, units: s.scale.kind === "relative" ? "relative" : "metres", checkInversions, sights: best.sights,
    fixtures: s.fixtures.map((h, i) => {
      const pose = best.scene.heads[i];
      const sigma = (k: number) => Math.sqrt(scale * variance(gradients.map(column => column[i * 5 + k])));
      const yawSigma = sigma(3);
      const tiltOffsetSigma = sigma(4);
      const uncertainty = { xy: Math.hypot(sigma(0), sigma(1)), z: sigma(2), angleDeg: Math.min(180, Math.hypot(yawSigma, tiltOffsetSigma)) };
      return { id: h.id, ...pose, yaw: wrapYaw(pose.yaw), tiltOffset: h.solveTilt ? wrapYaw(pose.tiltOffset) : h.tiltOffset,
        uncertainty, positionSigma: Math.hypot(uncertainty.xy, uncertainty.z), yawSigma, tiltOffsetSigma, errorDeg: rms(best.sights.filter(v => v.fixture === h.id)) };
    }),
    points: s.points.map((p, j) => ({ id: p.id, position: best.scene.marks[j], errorDeg: p.sights.length ? rms(best.sights.filter(v => v.point === p.id)) : null })),
  };
}
