/** Shared-sighting calibration. The temporary survey follows the physical venue, outside show and installation archives. */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { FolderStore, ID_RE, stableStringify } from "../data/store.js";
import type { Position } from "../engine/move.js";
import type { ShowRuntime } from "../show/runtime.js";
import { headFrameOf } from "../venue/venue.js";
import { surveyControls } from "../venue/survey-controls.js";
import { estimateSightPoint, surveyCoverage, type Survey, type SurveyHead, type SurveyResult } from "../venue/triangulate.js";
import { fitInWorker } from "../venue/survey-worker.js";
import { CommandError, type CommandRegistry } from "./registry.js";
import type { ShowCommandsApi } from "./show-command-scope.js";

const coordinates = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() });
const zero = { x: 0, y: 0, z: 0 };
const id = z.string().regex(ID_RE);
const scaleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("relative") }), z.object({ kind: z.literal("anchors") }),
  z.object({ kind: z.literal("height"), fixture: id, metres: z.number().positive() }),
  z.object({ kind: z.literal("distance"), between: z.enum(["fixtures", "points"]), a: id, b: id, metres: z.number().positive() }),
]);
const sight = z.object({ fixture: id, pan: z.number().min(0).max(1), tilt: z.number().min(0).max(1) });
const mark = z.object({
  id, label: z.string().trim().min(1).max(160), xyz: coordinates.optional(), onFloor: z.union([z.literal(true), id]).optional(), sights: z.array(sight),
});
const revision = z.string().optional();
const setup = z.object({
  fixtures: z.array(id).min(2).max(10), reference: id, origin: coordinates.default(zero), scale: scaleSchema.optional(), fixedTilt: z.array(id).optional(),
});
const anchorSchema = z.object({ kind: z.enum(["fixture", "point"]), id });
const placementSchema = z.union([
  z.object({ fixture: id, anchor: anchorSchema, offset: coordinates }).strict(),
  z.object({ fixture: id, anchor: anchorSchema, metres: z.number().positive() }).strict(),
]);
const sessionSchema = setup.extend({ placements: z.array(placementSchema).default([]), id: z.string(), revision: z.string(), fixedTilt: z.array(id), points: z.array(mark) });
export type SharedCalibrationSession = z.infer<typeof sessionSchema>;
type Session = SharedCalibrationSession;
const nativeOffset = (v: z.infer<typeof coordinates>) => ({ x: v.x, y: v.z, z: v.y });
type ReadOutput = (fixture: { id: string; name: string }) => Promise<Position & { beyondStops: boolean }>;

export interface SharedCalibrationOptions {
  dataRoot: string;
  place(): { venue: string; show: string };
  sharedWith(): string[];
  proposals: ShowCommandsApi;
}

const failure = (fr: string, en: string) => new CommandError("invalid", say(fr, en));
const stale = () => failure("la session, le lieu ou le patch a changé ; relire la session", "the session, venue or patch changed; reload the survey");
const hash = (value: unknown) => createHash("sha256").update(stableStringify(value)).digest("hex");
const common = { right: "show:write", profiles: ["setup"], changes: ["calibration"] } as const;
const profiles = ["setup" as const];

export function registerSharedCalibration(reg: CommandRegistry, show: ShowRuntime, options: SharedCalibrationOptions, outputPosition: ReadOutput, stopNote: string): void {
  const store = new FolderStore(join(options.dataRoot, "machine", "calibration"));
  const filename = () => id.parse(options.place().venue) + ".json";
  const read = () => store.readManifest(filename(), sessionSchema.nullable(), null);
  const current = (expected?: string) => {
    const s = read();
    if (!s) throw failure("aucune session de visées communes", "no shared-sighting survey");
    if (expected !== undefined && s.revision !== expected) throw stale();
    return s;
  };
  const member = (s: Session, fixture: string) => {
    if (!s.fixtures.includes(fixture)) throw failure("lyre absente de la session", "fixture is not part of this survey");
  };
  const pointOf = (s: Session, point: string) => {
    const p = s.points.find(item => item.id === point);
    if (!p) throw failure("repère inconnu dans cette session", "unknown mark in this survey");
    return p;
  };
  const eligibleFixture = (fixture: string) => {
    if (show.venue.absent.has(fixture)) return;
    const resolved = show.venue.resolve(fixture);
    if (!("error" in resolved) && resolved.pan && resolved.tilt) return resolved;
  };
  const fixtureOf = (fixture: string) => {
    const resolved = eligibleFixture(fixture);
    if (!resolved) throw failure(`lyre absente ou sans pan et tilt : ${fixture}`, `fixture absent or missing pan and tilt: ${fixture}`);
    return resolved;
  };
  function nativePoints(s: Session): Survey["points"] {
    return s.points.map(p => {
      let floorZ: number | undefined;
      if (p.onFloor === true) floorZ = 0;
      else if (p.onFloor) {
        const zone = show.zones.get(p.onFloor);
        if (!zone) throw failure(`zone de plancher inconnue : ${p.onFloor}`, `unknown floor zone: ${p.onFloor}`);
        floorZ = zone.floorHeight ?? 0;
      }
      const knownPosition = p.xyz ? { x: s.origin.x + p.xyz.x, y: s.origin.y + p.xyz.z, z: s.origin.z + p.xyz.y } : undefined;
      if (knownPosition && floorZ !== undefined && Math.abs(knownPosition.z - floorZ) > 1e-7) throw failure("la hauteur saisie diffère du plancher de ce repère", "the mark's entered height differs from its floor");
      return { id: p.id, sights: p.sights, floorZ, knownPosition };
    });
  }
  function survey(s: Session, scale: Survey["scale"] | null | undefined = s.scale): Survey {
    const fixtures: SurveyHead[] = s.fixtures.map(fixture => {
      const r = fixtureOf(fixture);
      const o = r.patch.orientation;
      return { ...headFrameOf(r), id: fixture, position: r.patch.position, invertPan: o?.invertPan, invertTilt: o?.invertTilt, swapPanTilt: o?.swapPanTilt, solveTilt: !s.fixedTilt.includes(fixture) };
    });
    const points = nativePoints(s);
    const placements = s.placements.map(link => "offset" in link ? { ...link, offset: nativeOffset(link.offset) } : link);
    return { fixtures, points, placements, reference: s.reference, scale: scale ?? (points.some(p => p.knownPosition) || placements.length ? { kind: "anchors" } : { kind: "relative" }) };
  }
  const report = (session: Session | null) => {
    const eligibleFixtures = show.venue.fixtures.list().filter(fixture => eligibleFixture(fixture.id)).map(fixture => fixture.id);
    const state = { session, sharedWith: options.sharedWith(), eligibleFixtures };
    if (!session) return state;
    try { return { ...state, coverage: surveyCoverage(survey(session)) }; }
    catch (err) { return { ...state, problem: err instanceof Error ? err.message : String(err) }; }
  };
  const save = (s: Session) => {
    const session = { ...s, revision: randomUUID() };
    const result = report(session);
    store.writeManifest(filename(), sessionSchema.parse(session));
    return result;
  };
  const placeStamp = () => hash(options.place());
  const stamp = (s: Session, input: Survey) => hash({ s, input, place: options.place(), sharedWith: [...options.sharedWith()].sort(), patch: s.fixtures.map(i => show.venue.fixtures.get(i)) });
  let cached: { key: string; result: SurveyResult } | undefined;
  let pending: { key: string; result: Promise<SurveyResult> } | undefined;
  function calculate(key: string, input: Survey): Promise<SurveyResult> {
    if (cached?.key === key) return Promise.resolve(cached.result);
    if (pending?.key === key) return pending.result;
    if (pending) throw failure("un calcul de triangulation est en cours ; réessayer à sa fin", "a triangulation is running; retry when it finishes");
    const result = fitInWorker(input).then(fit => { cached = { key, result: fit }; return fit; }).finally(() => { pending = undefined; });
    pending = { key, result };
    return result;
  }

  reg.register({
    name: "calibration.shared.get", title: "Lire les visées communes", titleEn: "Read shared sightings", profiles, right: "show:write", readOnly: true,
    schema: z.object({}), description: "The machine-local survey for the open venue, its coverage, missing sightings, eligible installed fixtures with pan and tilt, and the other shows sharing the venue. Recorded XYZ is relative to origin (right, up, away).",
    run: () => report(read()),
  });
  reg.register({
    ...common, profiles, hints: "D", name: "calibration.shared.start", title: "Commencer des visées communes", titleEn: "Start shared sightings",
    schema: setup.extend({ revision: revision.nullable() }), description: "Start or replace this venue's shared survey. Set origin in native stage metres (right, depth, height). fixedTilt lists previously measured offsets to hold; other offsets are solved. At most ten fixtures.",
    run: ({ revision: expected, ...args }) => {
      if (expected === null && read()) throw stale();
      if (expected != null) current(expected);
      const unique = new Set(args.fixtures);
      if (unique.size !== args.fixtures.length || !unique.has(args.reference) || args.fixedTilt?.some(h => !unique.has(h))) throw failure("sélection de lyres ou de référence invalide", "invalid fixture selection or reference");
      for (const h of unique) fixtureOf(h);
      return save({ ...args, fixedTilt: [...new Set(args.fixedTilt ?? [])], id: randomUUID(), revision: "", placements: [], points: [] });
    },
  });
  reg.register({
    ...common, profiles, hints: "", name: "calibration.shared.point", title: "Définir un repère commun", titleEn: "Set a shared mark",
    description: "Add a mark, or edit an existing one by id. Optional xyz in metres from survey origin: x right, y up, z away facing the stage. onFloor true is the room floor, a zone id is its floor; null clears that field. Up to twelve marks per survey.",
    schema: z.object({ id: id.optional(), label: mark.shape.label.optional(), onFloor: mark.shape.onFloor.nullable(), xyz: coordinates.nullish(), revision }),
    run: ({ id: point, label, xyz, onFloor, revision: expected }) => {
      const s = current(expected);
      const p = point ? pointOf(s, point) : undefined;
      if (!p && s.points.length >= 12) throw failure("maximum de douze repères par session", "maximum of twelve marks per survey");
      const result = { id: p?.id ?? randomUUID(), label: label ?? p?.label ?? `P${s.points.length + 1}`, sights: p?.sights ?? [], xyz: xyz === undefined ? p?.xyz : xyz ?? undefined, onFloor: onFloor === undefined ? p?.onFloor : onFloor ?? undefined };
      const next = { ...s, points: p ? s.points.map(x => x === p ? result : x) : [...s.points, result] };
      nativePoints(next);
      if (!result.xyz && next.placements.some(link => link.anchor.kind === "point" && link.anchor.id === result.id)) throw failure("ce repère sert de référence à une lyre ; conserver ses coordonnées", "this mark anchors a fixture; keep its coordinates");
      return { ...save(next), point: result.id };
    },
  });
  reg.register({
    ...common, profiles, hints: "I", name: "calibration.shared.place", title: "Relier la position d’une lyre", titleEn: "Set a fixture placement reference",
    description: "Measure this fixture from another survey fixture or a mark with known coordinates: either XYZ offset in operator axes (right, up, away) or one tape distance in metres. One relation per fixture. A null anchor removes its relation. The reference may itself have a reference; cycles are refused.",
    schema: z.object({ fixture: id, anchor: anchorSchema.nullable(), offset: coordinates.optional(), metres: z.number().positive().optional(), revision }),
    run: ({ fixture, anchor, offset, metres, revision: expected }) => {
      const s = current(expected);
      member(s, fixture);
      s.placements = s.placements.filter(p => p.fixture !== fixture);
      if (!anchor) {
        if (offset || metres !== undefined) throw failure("une référence est nécessaire pour donner une mesure", "a measurement requires an anchor");
        return save(s);
      }
      if (anchor.kind === "fixture") member(s, anchor.id);
      else if (!pointOf(s, anchor.id).xyz) throw failure("saisir les coordonnées du repère de référence", "enter the anchor mark's coordinates");
      if (!!offset === (metres !== undefined)) throw failure("donner un décalage XYZ ou une distance", "supply either an XYZ offset or a distance");
      s.placements.push(offset ? { fixture, anchor, offset } : { fixture, anchor, metres: metres! });
      if (!surveyControls(survey(s, null))?.consistent) throw failure("relation circulaire, invalide ou mesures incompatibles", "cyclic or invalid placement, or inconsistent measurements");
      return save(s);
    },
  });
  const pair = z.object({ fixture: id, point: id, revision });
  reg.register({
    ...common, profiles, hints: "", name: "calibration.shared.sight", title: "Enregistrer une visée commune", titleEn: "Record a shared sight",
    description: "Record or replace this pair from the next rendered frame. Both axes must be held by hand, settled and unlocked. Stores the pan and tilt actually output.",
    schema: pair, run: async ({ fixture, point, revision: expected }) => {
      const s = current(expected);
      member(s, fixture);
      const p = pointOf(s, point);
      const placed = placeStamp();
      const r = fixtureOf(fixture);
      const before = hash([r.patch, r.panMax, r.tiltMax, r.pan, r.tilt]);
      const { pan, tilt, beyondStops } = await outputPosition(r.patch);
      if (placeStamp() !== placed || current().revision !== s.revision) throw stale();
      const after = fixtureOf(fixture);
      if (hash([after.patch, after.panMax, after.tiltMax, after.pan, after.tilt]) !== before) throw stale();
      const state = show.motionStatus().get(fixture);
      if (show.motionLock(fixture) === "hard" || state?.pan.layer !== "manual" || state.tilt.layer !== "manual") throw failure("tenir les deux axes au pad avant d’enregistrer", "hold both axes on the pad before recording");
      p.sights = [...p.sights.filter(v => v.fixture !== fixture), { fixture, pan, tilt }];
      return { ...save(s), ...(beyondStops ? { note: stopNote } : {}) };
    },
  });
  reg.register({
    ...common, profiles, hints: "DI", name: "calibration.shared.unsight", title: "Retirer une visée", titleEn: "Remove a sight",
    description: "Remove the recorded sight for this fixture and mark.", schema: pair, run: ({ fixture, point, revision: expected }) => {
      const s = current(expected);
      member(s, fixture);
      const p = pointOf(s, point);
      p.sights = p.sights.filter(v => v.fixture !== fixture);
      return save(s);
    },
  });
  reg.register({
    ...common, profiles, hints: "D", name: "calibration.shared.forget", title: "Retirer un repère commun", titleEn: "Remove a shared mark",
    description: "Remove a mark and all its sightings.", schema: z.object({ point: id, revision }), run: ({ point, revision: expected }) => {
      const s = current(expected);
      pointOf(s, point);
      if (s.placements.some(link => link.anchor.kind === "point" && link.anchor.id === point)) throw failure("ce repère sert de référence à une lyre ; retirer sa relation d’abord", "this mark anchors a fixture; remove its placement first");
      s.points = s.points.filter(p => p.id !== point);
      return save(s);
    },
  });
  reg.register({
    ...common, profiles, hints: "DI", name: "calibration.shared.clear", title: "Effacer les visées communes", titleEn: "Clear shared sightings",
    description: "Remove the temporary survey from this venue. Applied fixture positions stay in the patch.", schema: z.object({ revision }), run: ({ revision: expected }) => {
      if (expected !== undefined) current(expected);
      const result = report(null);
      store.writeManifest(filename(), null);
      return result;
    },
  });
  reg.register({
    ...common, profiles, hints: "", changes: ["patch", "proposals", "motion"],
    name: "calibration.shared.solve", title: "Résoudre les visées communes", titleEn: "Solve shared sightings",
    description: "Preview bundle adjustment, residuals and position uncertainties (native stage axes). apply requires the returned preview token, a metric solution and explicit shared=true for a joint venue. Undo via show.revert with the returned proposal id.",
    schema: z.object({ scale: scaleSchema.nullish(), preview: z.string().optional(), shared: z.boolean().default(false), apply: z.boolean().default(false), revision }),
    dry: args => !args.apply,
    run: async ({ apply, shared, scale, preview, revision: expected }, ctx) => {
      const s = current(expected);
      const input = survey(s, scale);
      const key = stamp(s, input);
      if (apply && preview !== key) throw failure("afficher un nouvel aperçu avant d’appliquer", "preview the current solution before applying");
      const result = await calculate(key, input);
      const ensureCurrent = () => {
        const latest = current(s.revision);
        if (stamp(latest, survey(latest, scale)) !== key) throw stale();
      };
      ensureCurrent();
      const sharedWith = options.sharedWith();
      if (!result.ok) return { ...result, sharedWith, applicable: false };
      const locked = () => s.fixtures.filter(h => show.motionLock(h) === "hard");
      const frozen = locked();
      const applicable = result.units === "metres" && !result.checkInversions.length && !frozen.length;
      const changes = result.fixtures.map(h => {
        const patch = fixtureOf(h.id).patch;
        const orientation = { ...patch.orientation, yaw: h.yaw, tiltOffset: h.tiltOffset };
        return { command: "venue.fixture.put", args: { fixture: { ...patch, position: h.position, orientation } } };
      });
      const answer = { ...result, applicable, frozen, preview: key, sharedWith };
      if (!apply) return answer;
      if (!applicable) throw failure("application impossible : vérifier l’échelle métrique, les inversions et les lyres figées", "cannot apply: check the metric scale, inversions and frozen heads");
      if (sharedWith.length && !shared) throw new CommandError("invalid", say("ce lieu est partagé : confirmer pour tous ses shows", "this venue is shared: confirm for all its shows"), { sharedWith });
      const place = placeStamp();
      const guard = (pass?: { shared?: boolean }) => {
        if (placeStamp() !== place) throw stale();
        if (locked().length) throw failure("défiger les lyres avant de modifier leur placement", "unfreeze the heads before changing their placement");
        const now = options.sharedWith();
        if (now.some(other => !sharedWith.includes(other)) && !pass?.shared) throw new CommandError("invalid", say("le lieu est partagé avec d’autres shows depuis l’aperçu", "the venue is now shared with additional shows"), { sharedWith: now });
      };
      const proposed = await reg.invoke("show.propose", { changes, title: say("Placement par visées communes", "Placement from shared sightings") }, ctx) as { valid: boolean; id?: string };
      if (!proposed.valid || !proposed.id) throw failure("la proposition de placement a été refusée", "the placement proposal was rejected");
      options.proposals.hookProposal(proposed.id, {
        beforeApply: () => { ensureCurrent(); guard(); }, guard, apply: async () => undefined, revert: async () => [],
      });
      await reg.invoke("show.apply", { id: proposed.id }, ctx);
      return { ...answer, proposal: proposed.id };
    },
  });
  reg.register({
    ...common, profiles, hints: "I", changes: ["motion"], name: "calibration.shared.aim", title: "Viser un repère commun", titleEn: "Aim at a shared mark",
    description: "Aim the selected head using position.aim at the surveyed object's known coordinates or a metric estimate. With an incomplete survey, uses two placed heads' independent forward rays when the observed directions agree. A manual position can be released via position.release.",
    schema: pair, run: async ({ fixture, point, revision: expected }, ctx) => {
      const s = current(expected);
      member(s, fixture);
      pointOf(s, point);
      const input = survey(s);
      const markData = input.points.find(p => p.id === point)!;
      const key = stamp(s, input);
      let target = markData.knownPosition;
      let source: "known" | "solution" | "rays" = "known";
      if (!target) {
        source = "solution";
        if (cached?.key === key && cached.result.ok && cached.result.units === "metres" && !cached.result.checkInversions.length) target = cached.result.points.find(p => p.id === point)?.position;
        if (!target) {
          source = "rays";
          target = estimateSightPoint(input.fixtures, markData);
        }
      }
      if (!target) throw failure("repère encore incertain : saisir ses coordonnées ou le viser avec deux lyres déjà placées", "mark position uncertain: enter its coordinates or sight it from two placed heads");
      const aimed = await reg.invoke("position.aim", { fixtures: [fixture], point: target }, ctx) as { target: z.infer<typeof coordinates>; results: unknown[] };
      return { ...aimed, source };
    },
  });
}
