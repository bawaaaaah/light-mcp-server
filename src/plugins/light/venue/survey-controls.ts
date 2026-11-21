/** Fixture survey controls: exact XYZ ties share one translation; tape distances constrain their endpoints radially. */
import type { Survey, SurveyPlacement } from "./triangulate.js";
import type { Point3 } from "./target-aim.js";

const axes = ["x", "y", "z"] as const;
const zero = { x: 0, y: 0, z: 0 };
const plus = (a: Point3, b: Point3) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const minus = (a: Point3, b: Point3) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const length = (p: Point3) => Math.hypot(p.x, p.y, p.z);
type Node = { root: number; delta: Point3 };
type Tape = { a: number; b: number; metres: number };
const position = (roots: Point3[], n: Node) => plus(roots[n.root], n.delta);

/** Internal native coordinates. Length measurements assume centimetre repeatability. */
const tapeSigma = 0.01;

function ties(s: Survey): { nodes: Node[]; tapes: Tape[]; links: { a: number; b: number }[] } | undefined {
  const count = s.fixtures.length;
  const total = count + s.points.length;
  const targets = new Map<number, { to: number; offset?: Point3 }>();
  const tapes: Tape[] = [];
  const fixture = (id: string) => s.fixtures.findIndex(h => h.id === id);
  const point = (id: string) => {
    const i = s.points.findIndex(p => p.id === id);
    return i < 0 ? -1 : i + count;
  };
  function add(p: SurveyPlacement): boolean {
    const a = fixture(p.fixture);
    const b = p.anchor.kind === "fixture" ? fixture(p.anchor.id) : point(p.anchor.id);
    if (a < 0 || b < 0 || a === b || targets.has(a)) return false;
    if (p.anchor.kind === "point" && !s.points[b - count]?.knownPosition) return false;
    if ("offset" in p) {
      if (!axes.every(axis => Number.isFinite(p.offset[axis]))) return false;
      targets.set(a, { to: b, offset: p.offset });
    } else {
      if (!Number.isFinite(p.metres) || p.metres <= 0) return false;
      targets.set(a, { to: b });
      tapes.push({ a, b, metres: p.metres });
    }
    return true;
  }
  if (!s.placements?.every(add)) return undefined;
  for (const i of targets.keys()) {
    const seen = new Set<number>();
    let next: number | undefined = i;
    while (next !== undefined) {
      if (seen.has(next)) return undefined;
      seen.add(next);
      next = targets.get(next)?.to;
    }
  }
  const nodes: Node[] = Array.from({ length: total }, (_, i) => {
    let root = i;
    let delta = zero;
    let link = targets.get(root);
    while (link?.offset) {
      delta = plus(delta, link.offset);
      root = link.to;
      link = targets.get(root);
    }
    return { root, delta };
  });
  if (s.scale.kind === "distance") {
    const index = s.scale.between === "fixtures" ? fixture : point;
    const a = index(s.scale.a);
    const b = index(s.scale.b);
    if (a < 0 || b < 0) return undefined;
    tapes.push({ a, b, metres: s.scale.metres });
  }
  return { nodes, tapes, links: [...targets.entries()].map(([a, t]) => ({ a, b: t.to })) };
}

interface Controls {
  links: { a: number; b: number }[];
  withScale: boolean;
  consistent: boolean;
  parameters: number;
  priors: number;
  lengths: number;
  angular: { yaw: boolean; tilt: boolean }[];
  freedoms: { xy: boolean; z: boolean }[];
  missingForHead(i: number): number;
  parameterize(seeds: Point3[], variable: (x: number) => (v: number[]) => number): (v: number[]) => Point3[];
  distances(positions: Point3[]): number[];
}

export function surveyControls(s: Survey): Controls | undefined {
  const graph = ties(s);
  if (!graph) return undefined;
  const { nodes, tapes, links } = graph;
  const count = s.fixtures.length;
  const ref = s.fixtures.findIndex(h => h.id === s.reference);
  if (ref < 0) return undefined;
  const first = s.points.find(p => p.knownPosition)?.knownPosition;
  const floor = s.points.find(p => p.floorZ !== undefined)?.floorZ;
  // Two positions in the angular network, observed or ranged, determine a direction when their separation
  // is fixed. An unsighted object used only as the origin of a fixture offset locates that fixture alone.
  const participating = new Set(tapes.flatMap(t => [t.a, t.b]));
  s.points.forEach((mark, j) => {
    if (mark.sights.length || mark.positionPrior) participating.add(count + j);
    for (const sight of mark.sights) participating.add(s.fixtures.findIndex(h => h.id === sight.fixture));
  });
  s.fixtures.forEach((h, i) => { if (h.positionPrior) participating.add(i); });
  const absolute = -1;
  const controls = [...participating].filter(i => i >= 0).map(i => {
    const node = nodes[i];
    const origin = s.points[node.root - count]?.knownPosition;
    return origin ? { root: absolute, delta: plus(origin, node.delta) } : node;
  });
  const fixedBaselines = controls.flatMap((a, i) => controls.slice(i + 1).filter(b => a.root === b.root).map(b => minus(a.delta, b.delta)));
  const withXY = fixedBaselines.some(b => Math.hypot(b.x, b.y) > 1e-7);
  const withFloorScale = controls.some(n => n.root === absolute && s.points.some(p => p.sights.length && p.floorZ !== undefined && Math.abs(p.floorZ - n.delta.z) > 1e-7));
  const withScale = tapes.length > 0 || fixedBaselines.some(b => length(b) > 1e-7) || withFloorScale;
  const fixed: Partial<Point3>[] = nodes.map(() => ({}));
  let consistent = true;
  function lock(i: number, location: Partial<Point3>): void {
    const node = nodes[i];
    const at = fixed[node.root];
    for (const axis of axes) {
      const value = location[axis];
      if (value === undefined) continue;
      const bound = value - node.delta[axis];
      if (at[axis] !== undefined && Math.abs(at[axis]! - bound) > 1e-6) consistent = false;
      at[axis] = bound;
    }
  }
  s.points.forEach((p, i) => lock(count + i, p.knownPosition ?? { z: p.floorZ }));
  const reference = s.fixtures[ref].position;
  if (!first && !s.softFrame && reference) lock(ref, { x: reference.x, y: reference.y });
  const scale = s.scale;
  if (scale.kind === "height") {
    const i = s.fixtures.findIndex(h => h.id === scale.fixture);
    if (i < 0) return undefined;
    lock(i, { z: scale.metres });
  } else if (!first && !s.softFrame && floor === undefined && reference) lock(ref, { z: reference.z });
  const distinct = new Map<string, Tape>();
  for (const t of tapes) {
    const a = nodes[t.a]; const b = nodes[t.b];
    if (a.root === b.root) {
      if (Math.abs(length(minus(a.delta, b.delta)) - t.metres) > 1e-6) consistent = false;
      continue;
    }
    const delta = minus(a.delta, b.delta);
    let lower2 = 0;
    let dimensions = 0;
    for (const axis of axes) {
      const aa = fixed[a.root][axis]; const bb = fixed[b.root][axis];
      if (aa === undefined || bb === undefined) dimensions++;
      else lower2 += (aa - bb + delta[axis]) ** 2;
    }
    const bound = Math.sqrt(lower2);
    if (bound - t.metres > 1e-6 || (dimensions === 0 && Math.abs(bound - t.metres) > 1e-6)) consistent = false;
    if (dimensions === 0) continue;
    const key = [t.a, t.b].sort((i, j) => i - j).join("/");
    const existing = distinct.get(key);
    if (existing && Math.abs(existing.metres - t.metres) > 1e-6) consistent = false;
    distinct.set(key, t);
  }
  // An equality at the vertical bound forces equal horizontal coordinates exactly. In a controlled network the
  // hard XYZ ties can already express this case, but a radial observation there has no horizontal derivative.
  const independent = [...distinct.values()];
  const rootDof = nodes.map((n, i) => n.root === i ? axes.filter(axis => fixed[i][axis] === undefined).length : 0);
  const angular = s.fixtures.map((h, i) => ({ yaw: i !== ref || withXY || !!s.softFrame, tilt: h.solveTilt }));
  const parameters = rootDof.reduce((a, b) => a + b, 0) + angular.reduce((n, h) => n + Number(h.yaw) + Number(h.tilt), 0);
  const priorRoots = new Set(nodes.filter((_, i) => i < count ? s.fixtures[i].positionPrior : s.points[i - count].positionPrior).map(n => n.root));
  const priors = [...priorRoots].reduce((n, i) => n + rootDof[i], 0) + angular.reduce((n, h, i) => n + Number(!!s.fixtures[i].yawPrior && h.yaw) + Number(!!s.fixtures[i].tiltPrior && h.tilt), 0);
  const freedoms = nodes.map(n => ({ xy: fixed[n.root].x === undefined, z: fixed[n.root].z === undefined }));
  function parameterize(seeds: Point3[], variable: (x: number) => (v: number[]) => number) {
    const rootSeeds = seeds.map(p => ({ ...p }));
    // A placed descendant is also a seed for an unplaced anchor in an exact XYZ chain.
    for (const [i, h] of s.fixtures.entries()) {
      const n = nodes[i];
      if (h.position && n.root < count && !s.fixtures[n.root].position) rootSeeds[n.root] = minus(h.position, n.delta);
    }
    const roots = rootSeeds.map((p, i) => {
      if (nodes[i].root !== i) return () => zero;
      const read = (axis: keyof Point3) => fixed[i][axis] === undefined ? variable(p[axis]) : () => fixed[i][axis]!;
      const x = read("x"); const y = read("y"); const z = read("z");
      return (v: number[]) => ({ x: x(v), y: y(v), z: z(v) });
    });
    return (v: number[]) => {
      const solved = roots.map(r => r(v));
      return nodes.map(n => position(solved, n));
    };
  }
  const distances = (positions: Point3[]) => independent.map(t => (length(minus(positions[t.a], positions[t.b])) - t.metres) / tapeSigma);
  function missingForHead(i: number): number {
    const root = nodes[i].root;
    const independentHead = nodes.filter(n => n.root === root).length === 1;
    const local = independentHead && !priorRoots.has(root) ? Math.max(0, rootDof[root] - independent.filter(t => nodes[t.a].root === root || nodes[t.b].root === root).length) : 0;
    return local + Number(angular[i].yaw && !s.fixtures[i].yawPrior) + Number(angular[i].tilt && !s.fixtures[i].tiltPrior);
  }
  return { links, withScale, consistent, parameters, priors, lengths: independent.length, angular, freedoms, missingForHead, parameterize, distances };
}
