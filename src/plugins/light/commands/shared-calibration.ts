/** Shared-sighting calibration. The temporary survey follows the physical venue, outside show and installation archives. */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { FolderStore, ID_RE, stableStringify } from "../data/store.js";
import type { Position } from "../engine/move.js";
import type { ShowRuntime } from "../show/runtime.js";
import { headFrameOf, PatchedFixtureSchema, type PatchedFixture } from "../venue/venue.js";
import { DRAWN_MARK_SIGMA, EYE_PRIOR } from "../venue/placement-uncertainty.js";
import { zoneAimPoint } from "../venue/stage.js";
import { panicResizeProblem, planResize, requestedResize } from "./survey-resize.js";
import { scalePlanPoint, type PlanScale } from "../venue/plan-scale.js";
import { surveyControls } from "../venue/survey-controls.js";
import { estimateSightPoint, surveyCoverage, type Survey, type SurveyHead, type SurveyResult } from "../venue/triangulate.js";
import { fitInWorker } from "../venue/survey-worker.js";
import { CommandError, type CommandRegistry } from "./registry.js";
import type { ShowCommandsApi } from "./show-command-scope.js";

const coordinates = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() });
const zero = { x: 0, y: 0, z: 0 };
const id = z.string().regex(ID_RE);
const sigma = z.number().finite().positive();
const headPrior = z.object({ xy: sigma, z: sigma, yaw: sigma.max(180) });
const zoneMark = z.object({ zone: id, anchor: z.string().regex(/^(centre|aim|corner-(0|[1-9]\d*))$/), height: z.number().finite().optional() });
const known = z.union([coordinates, zoneMark]);
const scaleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("relative") }), z.object({ kind: z.literal("anchors") }),
  z.object({ kind: z.literal("stageWidth"), zone: id.optional(), metres: sigma.optional(), sigma: sigma.optional() }),
  z.object({ kind: z.literal("height"), fixture: id, metres: z.number().positive() }),
  z.object({ kind: z.literal("distance"), between: z.enum(["fixtures", "points"]), a: id, b: id, metres: z.number().positive() }),
]);
const sight = z.object({ fixture: id, pan: z.number().min(0).max(1), tilt: z.number().min(0).max(1) });
const mark = z.object({
  id, known: known.optional(), priorSigma: sigma.optional(), label: z.string().trim().min(1).max(160), xyz: coordinates.optional(), onFloor: z.union([z.literal(true), id]).optional(), sights: z.array(sight),
});
const revision = z.string().optional();
const setup = z.object({
  priorSigma: z.record(id, headPrior).optional(),
  fixtures: z.array(id).min(2).max(10), reference: id, origin: coordinates.default(zero), scale: scaleSchema.optional(), fixedTilt: z.array(id).optional(),
});
const draftPlacement = z.object({ id, mount: PatchedFixtureSchema.shape.mount.nullable(), position: PatchedFixtureSchema.shape.position.unwrap() });
const anchorSchema = z.object({ kind: z.enum(["fixture", "point"]), id });
const placementSchema = z.union([
  z.object({ fixture: id, anchor: anchorSchema, offset: coordinates }).strict(),
  z.object({ fixture: id, anchor: anchorSchema, metres: z.number().positive() }).strict(),
]);
const sessionSchema = setup.extend({
  priorPoses: z.record(id, z.object({ position: coordinates.optional(), yaw: z.number().finite() })).optional(),
  placements: z.array(placementSchema).default([]), id: z.string(), revision: z.string(), fixedTilt: z.array(id), points: z.array(mark) });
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

export function registerSharedCalibration(reg: CommandRegistry, show: ShowRuntime, options: SharedCalibrationOptions, outputPosition: ReadOutput, stopNote: string, activeMarks: () => string[] = () => []): void {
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
  function mapPoint(value: z.infer<typeof known>) {
    if (!("zone" in value)) return value;
    const zone = show.zones.get(value.zone);
    if (!zone) throw failure(`zone inconnue : ${value.zone}`, `unknown zone: ${value.zone}`);
    if (value.anchor === "aim") return zoneAimPoint(zone, value.height);
    const height = value.height ?? 0;
    if (value.anchor === "centre") return zoneAimPoint({ polygon: zone.polygon, floorHeight: zone.floorHeight }, height);
    const corner = zone.polygon[Number(value.anchor.slice("corner-".length))];
    if (!corner) throw failure("sommet absent de cette zone", "corner missing from this zone");
    return { x: corner[0], y: corner[1], z: zone.floorHeight + height };
  }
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
      if (p.xyz && p.known) throw failure("choisir un repère mesuré ou dessiné", "choose a measured or drawn mark");
      if (p.priorSigma !== undefined && !p.known) throw failure("le repère dessiné manque pour cette marge", "mark uncertainty requires a drawn mark");
      const positionPrior = p.known ? { value: mapPoint(p.known), sigma: p.priorSigma ?? DRAWN_MARK_SIGMA } : undefined;
      return { id: p.id, sights: p.sights, floorZ, knownPosition, positionPrior };
    });
  }
  const firstStage = () => show.zones.list().find(zone => zone.type === "stage");
  function survey(s: Session, scale: Survey["scale"] | null | undefined = s.scale): Survey {
    const fixtures: SurveyHead[] = s.fixtures.map(fixture => {
      const r = fixtureOf(fixture);
      const o = r.patch.orientation;
      return { ...headFrameOf(r), id: fixture, position: r.patch.position, invertPan: o?.invertPan, invertTilt: o?.invertTilt, swapPanTilt: o?.swapPanTilt, solveTilt: !s.fixedTilt.includes(fixture) };
    });
    const points = nativePoints(s);
    const placements = s.placements.map(link => "offset" in link ? { ...link, offset: nativeOffset(link.offset) } : link);
    const selected = scale ?? (points.some(p => p.knownPosition) || placements.length ? { kind: "anchors" } :
      s.priorSigma && firstStage() ? { kind: "stageWidth" } : { kind: "relative" });
    const softFrame = (s.priorSigma !== undefined || points.some(p => p.positionPrior) || selected.kind === "stageWidth") && selected.kind !== "relative";
    let stageDrawing: Survey["stageDrawing"];
    if (selected.kind === "stageWidth") {
      const zone = selected.zone === undefined ? firstStage() : show.zones.get(selected.zone);
      if (!zone) throw failure("choisir une zone pour la largeur de scène", "choose a zone for the stage width");
      let min = Infinity;
      let max = -Infinity;
      for (const [x] of zone.polygon) { min = Math.min(min, x); max = Math.max(max, x); }
      const width = max - min;
      if (!(width > 0)) throw failure("largeur de scène nulle", "stage drawing has zero width");
      const edgeAt = (x: number) => s.points.find(p => p.sights.length && p.known && "zone" in p.known && p.known.zone === zone.id &&
        p.known.anchor.startsWith("corner-") && Math.abs(mapPoint(p.known).x - x) < 1e-7)?.id;
      const left = edgeAt(min);
      const right = edgeAt(max);
      stageDrawing = { width, centre: zoneAimPoint({ polygon: zone.polygon, floorHeight: zone.floorHeight }, 0), edges: left && right ? { left, right } : undefined };
    }
    for (const h of fixtures) {
      if (!s.priorSigma && selected.kind !== "stageWidth") continue;
      const prior = s.priorSigma?.[h.id] ?? EYE_PRIOR;
      const initial = s.priorPoses?.[h.id];
      h.yawPrior = { value: initial?.yaw ?? h.yaw, sigma: prior.yaw };
      const position = initial ? initial.position : h.position;
      if (softFrame && position) h.positionPrior = { value: position, sigma: prior.xy, zSigma: prior.z };
    }
    // Relative reconstruction uses a unit baseline; a metric drawing must never provide absolute controls there.
    const marks = selected.kind === "relative" ? points.map(p => ({ ...p, positionPrior: undefined })) : points;
    return { fixtures, points: marks, placements, reference: s.reference, scale: selected, softFrame, stageDrawing };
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
  function transformedSession(s: Session, transform: PlanScale): Session {
    const poses = s.priorPoses && Object.fromEntries(Object.entries(s.priorPoses).map(([fixture, h]) => [fixture, {
      ...h, ...(h.position ? { position: scalePlanPoint(h.position, transform) } : {}),
    }]));
    return { ...s, revision: randomUUID(), priorPoses: poses, points: s.points.map(p => p.known && !("zone" in p.known) ? { ...p, known: scalePlanPoint(p.known, transform) } : p) };
  }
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
    ...common, profiles, changes: ["calibration", "patch", "motion"], hints: "D", name: "calibration.shared.start", title: "Commencer des visées communes", titleEn: "Start shared sightings",
    schema: setup.extend({ revision: revision.nullable(), draftPlacements: z.array(draftPlacement).max(10).optional(), shared: z.boolean().default(false) }), description: "Optional draftPlacements writes the selected head placements atomically with the survey; supply a revision (null for a new survey) and shared=true for a shared venue. Start or replace this venue's shared survey. Optional priorSigma maps each fixture to eye-placement standard deviations {xy,z,yaw}; an empty map uses the defaults for all heads. Set origin in native stage metres (right, depth, height). fixedTilt lists previously measured offsets to hold; other offsets are solved. At most ten fixtures.",
    run: ({ revision: expected, draftPlacements = [], shared, ...args }) => {
      if (draftPlacements.length && expected === undefined) throw failure("relire la révision avant de poser les lyres", "read the survey revision before placing heads");
      if (expected === null && read()) throw stale();
      if (expected != null) current(expected);
      const unique = new Set(args.fixtures);
      if (Object.keys(args.priorSigma ?? {}).some(f => !unique.has(f)) || unique.size !== args.fixtures.length || !unique.has(args.reference) || args.fixedTilt?.some(h => !unique.has(h))) throw failure("sélection de lyres ou de référence invalide", "invalid fixture selection or reference");
      const changes = new Map<string, { old: PatchedFixture; next: PatchedFixture }>();
      for (const draft of draftPlacements) {
        if (!unique.has(draft.id) || changes.has(draft.id)) throw failure("placement absent de la sélection ou en double", "draft placement outside the selection or duplicated");
        const head = fixtureOf(draft.id).patch;
        if (show.motionLock(draft.id) === "hard") throw failure("défiger la lyre avant son placement", "unfreeze the head before placing it");
        const next = show.venue.fixtures.validate({ ...head, ...(draft.mount === undefined ? {} : { mount: draft.mount ?? undefined }), position: draft.position });
        changes.set(draft.id, { old: head, next });
      }
      if (changes.size && !shared) {
        const sharedWith = options.sharedWith();
        if (sharedWith.length) throw new CommandError("invalid", say("ce lieu est partagé : confirmer le placement pour ses shows", "this venue is shared: confirm placement for its shows"), { sharedWith });
      }
      const estimates = [...unique].map(fixture => {
        const head = fixtureOf(fixture);
        const patch = changes.get(fixture)?.next ?? head.patch;
        return [fixture, { position: patch.position, yaw: headFrameOf({ ...head, patch }).yaw }] as const;
      });
      // Another preview after applying the solution must not reuse its posterior as a new prior.
      const priorPoses = Object.fromEntries(estimates);
      const previous: PatchedFixture[] = [];
      try {
        for (const change of changes.values()) {
          previous.push(change.old);
          show.venue.fixtures.put(change.next);
        }
        return save({ ...args, priorPoses, fixedTilt: [...new Set(args.fixedTilt ?? [])], id: randomUUID(), revision: "", placements: [], points: [] });
      } catch (error) {
        for (const old of previous.reverse()) if (show.venue.fixtures.get(old.id) !== old) show.venue.fixtures.put(old);
        throw error;
      }
    },
  });
  reg.register({
    ...common, profiles, hints: "", name: "calibration.shared.point", title: "Définir un repère commun", titleEn: "Set a shared mark",
    description: "Add a mark, or edit an existing one by id. Optional xyz in metres from survey origin: x right, y up, z away facing the stage. known is a soft native XYZ or a zone anchor (centre, aim or zero-based corner-N), priorSigma in metres. onFloor true is the room floor, a zone id is its floor; null clears that field. Up to twelve marks per survey.",
    schema: z.object({ id: id.optional(), label: mark.shape.label.optional(), onFloor: mark.shape.onFloor.nullable(), xyz: coordinates.nullish(), known: known.nullish(), priorSigma: sigma.nullish(), revision }),
    run: ({ id: point, label, xyz, known: drawn, priorSigma, onFloor, revision: expected }) => {
      const s = current(expected);
      const p = point ? pointOf(s, point) : undefined;
      if (!p && s.points.length >= 12) throw failure("maximum de douze repères par session", "maximum of twelve marks per survey");
      const knownMark = drawn === undefined ? p?.known : drawn ?? undefined;
      const margin = priorSigma === undefined ? (knownMark ? p?.priorSigma : undefined) : priorSigma ?? undefined;
      const result = { known: knownMark, priorSigma: margin, id: p?.id ?? randomUUID(), label: label ?? p?.label ?? `P${s.points.length + 1}`, sights: p?.sights ?? [], xyz: xyz === undefined ? p?.xyz : xyz ?? undefined, onFloor: onFloor === undefined ? p?.onFloor : onFloor ?? undefined };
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
    ...common, profiles, hints: "", changes: ["patch", "proposals", "motion", "zones", "show", "targets", "positions", "snapshots", "looks", "calibration"],
    name: "calibration.shared.solve", title: "Résoudre les visées communes", titleEn: "Solve shared sightings",
    description: "stageWidth uses the selected stage drawing, with optional typed metres (2% sigma) or its drawn width (0.42 m sigma). Preview bundle adjustment, residuals and position uncertainties (native stage axes). apply requires the returned preview token, a metric solution and explicit shared=true for a joint venue. A typed width different from the drawing previews a horizontal resize of the venue and its linked shows. Confirm with rescalePlan=true or preview the drawn width to keep the plan. Undo via show.revert with the returned proposal id.",
    schema: z.object({ scale: scaleSchema.nullish(), rescalePlan: z.boolean().default(false), preview: z.string().optional(), shared: z.boolean().default(false), apply: z.boolean().default(false), revision }),
    dry: args => !args.apply,
    run: async ({ apply, shared, scale, rescalePlan, preview, revision: expected }, ctx) => {
      const s = current(expected);
      const input = survey(s, scale);
      const resize = requestedResize(input);
      const inspectPlan = () => resize ? planResize(resize, s.fixtures, show, options.dataRoot, options.place(), activeMarks()) : undefined;
      const drawing = inspectPlan();
      const drawingStamp = (p: ReturnType<typeof inspectPlan>) => p && hash([p.inputs, p.preview.blocked, p.preview.fixtures]);
      const geometryBefore = drawingStamp(drawing);
      const token = (session: Session, candidate: Survey, geometry?: string) => geometry ? hash([stamp(session, candidate), geometry]) : stamp(session, candidate);
      const key = token(s, input, geometryBefore);
      if (apply && preview !== key) throw failure("afficher un nouvel aperçu avant d’appliquer", "preview the current solution before applying");
      const result = await calculate(key, input);
      const ensureCurrent = () => {
        const latest = current(s.revision);
        if (token(latest, survey(latest, scale), drawingStamp(inspectPlan())) !== key) throw stale();
      };
      ensureCurrent();
      const sharedWith = options.sharedWith();
      if (!result.ok) return { ...result, sharedWith, applicable: false };
      const locked = () => (drawing?.preview.fixtures ?? s.fixtures).filter(h => show.motionLock(h) === "hard");
      const frozen = locked();
      const resizePreview = drawing && { ...drawing.preview, blocked: drawing.preview.blocked.concat(drawing.boundsProblems(result.fixtures)) };
      const applicable = result.units === "metres" && !result.checkInversions.length && !frozen.length && !resizePreview?.blocked.length;
      const changes = result.fixtures.map(h => {
        const patch = fixtureOf(h.id).patch;
        const orientation = { ...patch.orientation, yaw: h.yaw, tiltOffset: h.tiltOffset };
        const position = input.softFrame ? { ...h.position, uncertainty: h.uncertainty } : h.position;
        return { command: "venue.fixture.put", args: { fixture: { ...patch, position, orientation } } };
      });
      const answer = { ...result, applicable, frozen, preview: key, sharedWith, ...(resizePreview ? { resize: resizePreview } : {}) };
      if (!apply) return answer;
      if (resizePreview?.blocked.length) throw new CommandError("invalid", resizePreview.blocked.join(" · "));
      if (drawing && !rescalePlan) throw failure("confirmer le redimensionnement du plan ou reprendre la largeur dessinée", "confirm the plan resize or preview the drawn width");
      if (!applicable) throw failure("application impossible : vérifier l’échelle métrique, les inversions et les lyres figées", "cannot apply: check the metric scale, inversions and frozen heads");
      if (sharedWith.length && !shared) throw new CommandError("invalid", say("ce lieu est partagé : confirmer pour tous ses shows", "this venue is shared: confirm for all its shows"), { sharedWith });
      const place = placeStamp();
      let geometryAfter: string | undefined;
      let converted: Session | undefined;
      const guard = (pass?: { shared?: boolean }) => {
        if (placeStamp() !== place) throw stale();
        const panic = geometryAfter && resize && panicResizeProblem(show);
        if (panic) throw new CommandError("invalid", panic);
        if (geometryAfter && geometryAfter !== drawingStamp(inspectPlan())) throw failure("le plan ou ses coordonnées ont changé depuis le redimensionnement", "the plan or its coordinates changed since resizing");
        if (locked().length) throw failure("défiger les lyres avant de modifier leur placement", "unfreeze the heads before changing their placement");
        const now = options.sharedWith();
        if (now.some(other => !sharedWith.includes(other)) && !pass?.shared) throw new CommandError("invalid", say("le lieu est partagé avec d’autres shows depuis l’aperçu", "the venue is now shared with additional shows"), { sharedWith: now });
      };
      const proposed = await reg.invoke("show.propose", { changes, title: say("Placement par visées communes", "Placement from shared sightings") }, ctx) as { valid: boolean; id?: string };
      if (!proposed.valid || !proposed.id) throw failure("la proposition de placement a été refusée", "the placement proposal was rejected");
      options.proposals.hookProposal(proposed.id, {
        beforeApply: () => { ensureCurrent(); guard(); }, guard,
        apply: async () => {
          // A survey saved by a version before eye-placement priors existed adopts the poses of its first metric application.
          const initial = s.priorPoses || !input.softFrame ? s : { ...s, priorPoses: Object.fromEntries(input.fixtures.map(h => [h.id, {
            position: h.positionPrior?.value ?? h.position, yaw: h.yawPrior?.value ?? h.yaw,
          }])) };
          if (!drawing || !resize) {
            if (initial !== s) store.writeManifest(filename(), sessionSchema.parse({ ...initial, revision: randomUUID() }));
            return;
          }
          // The proposal wrote only the fitted heads so far. A live target edit must not be lost.
          if (drawingStamp(inspectPlan()) !== geometryBefore) throw stale();
          drawing.apply();
          current(s.revision);
          const updated = sessionSchema.parse(transformedSession(initial, resize));
          store.writeManifest(filename(), updated);
          converted = updated;
          geometryAfter = drawingStamp(inspectPlan());
        },
        revert: async () => {
          if (!drawing || !resize) return [];
          const session = converted && read();
          if (session && converted) {
            const restored = session.revision === converted.revision ? { ...s, revision: randomUUID() } : transformedSession(session, { centre: resize.centre, factor: 1 / resize.factor });
            store.writeManifest(filename(), sessionSchema.parse(restored));
          }
          try { drawing.revert(); }
          catch (error) {
            if (session) store.writeManifest(filename(), session);
            throw error;
          }
          converted = undefined;
          geometryAfter = undefined;
          return [];
        },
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
      let source: "known" | "solution" | "rays" | "drawing" = "known";
      if (!target) {
        source = "solution";
        if (!requestedResize(input) && cached?.key === key && cached.result.ok && cached.result.units === "metres" && !cached.result.checkInversions.length) target = cached.result.points.find(p => p.id === point)?.position;
        if (!target) {
          const drawn = pointOf(s, point).known;
          source = drawn ? "drawing" : "rays";
          target = drawn ? mapPoint(drawn) : estimateSightPoint(input.fixtures, markData);
        }
      }
      if (!target) throw failure("repère encore incertain : saisir ses coordonnées ou le viser avec deux lyres déjà placées", "mark position uncertain: enter its coordinates or sight it from two placed heads");
      const aimed = await reg.invoke("position.aim", { fixtures: [fixture], point: target, targetSigma: source === "drawing" ? pointOf(s, point).priorSigma ?? DRAWN_MARK_SIGMA : undefined }, ctx) as { target: z.infer<typeof coordinates>; results: unknown[] };
      return { ...aimed, source };
    },
  });
}
