/** Coordinate-bearing objects drawn on the shared plan. The survey proposal owns this reversible geometry change. */
import { join } from "node:path";
import { say } from "../../../core/lang.js";
import { FolderStore, stableStringify, type Collection } from "../data/store.js";
import { showsOnVenue } from "../data/show-folders.js";
import { MappingSchema, type CommandCall } from "../midi/mapping.js";
import { SongSchema } from "../songs/songs.js";
import { LookSchema, PositionPresetSchema, SnapshotSchema, TargetSchema } from "../show/model.js";
import type { ShowRuntime } from "../show/runtime.js";
import { clampPoint, stageBounds, type Point3 } from "../venue/target-aim.js";
import type { Survey } from "../venue/triangulate.js";
import { scalePlanPoint, scalePlanZone, type PlanScale } from "../venue/plan-scale.js";
import { zoneShapeError } from "../venue/stage.js";

export interface ResizePreview extends PlanScale {
  drawnWidth: number;
  measuredWidth: number;
  fixtures: string[];
  zones: string[];
  targets: string[];
  positions: string[];
  looks: string[];
  snapshots: string[];
  blocked: string[];
}

export function requestedResize(s: Survey): (PlanScale & { measuredWidth: number; drawnWidth: number }) | undefined {
  if (s.scale.kind !== "stageWidth" || s.scale.metres === undefined || !s.stageDrawing) return;
  const { width, centre } = s.stageDrawing;
  if (Math.abs(width - s.scale.metres) <= 0.01) return;
  return { drawnWidth: width, measuredWidth: s.scale.metres, factor: s.scale.metres / width, centre: { x: centre.x, y: centre.y } };
}

interface Edit {
  key: string;
  before: unknown;
  after: unknown;
  write(value: unknown): void;
}
interface Place { venue: string; show: string }
interface ResizeOperation {
  preview: ResizePreview;
  inputs: unknown[];
  boundsProblems(fitted: readonly { id: string; position: Point3 }[]): string[];
  apply(): void;
  revert(): void;
}

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const hasXY = (value: unknown) => typeof record(value).x === "number" && typeof record(value).y === "number";

/** Locate a literal drawing coordinate in a replayable call, including calls stored by that call. */
function coordinateCommand(call: CommandCall | undefined, levelArg?: string): string | undefined {
  const pending: { call: unknown; levelArg?: string }[] = [{ call, levelArg }];
  while (pending.length) {
    const next = pending.pop()!;
    const { command, args } = record(next.call);
    if (typeof command !== "string") continue;
    const a = record(args);
    switch (command) {
      case "target.set":
        if (typeof a.x === "number" || typeof a.y === "number" || next.levelArg === "x" || next.levelArg === "y") return command;
        break;
      case "target.put": {
        const target = record(a.target);
        if (hasXY(target.point) || hasXY(record(target.bounds).min) || hasXY(record(target.bounds).max)) return command;
        break;
      }
      case "position.aim":
        if (!a.zone && hasXY(a.point)) return command;
        break;
      case "calibration.correct":
      case "calibration.record":
      case "position.preset.save":
        if (hasXY(a.point)) return command;
        break;
      case "position.preset.put":
        if (hasXY(record(a.position).point) || hasXY(record(a.position).aim)) return command;
        break;
      case "venue.fixture.put":
        if (hasXY(record(a.fixture).position)) return command;
        break;
      case "stage.zone.put":
        if (Array.isArray(record(a.zone).polygon)) return command;
        break;
      case "look.put": {
        const stops = record(record(record(record(a.look).move).at).path).stops;
        if (Array.isArray(stops) && stops.some(stop => hasXY(record(stop).point))) return command;
        break;
      }
      case "calibration.shared.start":
        if (hasXY(a.origin) || (Array.isArray(a.draftPlacements) && a.draftPlacements.some(draft => hasXY(record(draft).position)))) return command;
        break;
      case "calibration.shared.point":
        if (hasXY(a.known) || hasXY(a.xyz)) return command;
        break;
      case "show.propose":
        if (Array.isArray(a.changes)) for (const change of a.changes) pending.push({ call: change });
        break;
      case "midi.mapping.put": {
        const mapping = record(a.mapping);
        const argument = typeof mapping.levelArg === "string" ? mapping.levelArg : undefined;
        pending.push({ call: mapping.on, levelArg: argument }, { call: mapping.off, levelArg: argument });
        break;
      }
      case "song.put": {
        const cues = record(a.song).cues;
        if (Array.isArray(cues)) for (const cue of cues) pending.push({ call: cue });
        break;
      }
    }
  }
}

export function panicResizeProblem(show: ShowRuntime): string | undefined {
  if (show.panicUndoHasTargets()) {
    return say("Des coordonnées de cible sont gardées pour annuler le Panic. Attendre la fin de la minute de rappel ou annuler le Panic.", "Target coordinates are held for Panic undo. Wait for its one-minute window to end or undo the Panic.");
  }
}

export function planResize(scale: NonNullable<ReturnType<typeof requestedResize>>, selected: readonly string[], show: ShowRuntime, root: string, place: Place, activeMarks: readonly string[]): ResizeOperation {
  const preview: ResizePreview = { ...scale, fixtures: [], zones: [], targets: [], positions: [], looks: [], snapshots: [], blocked: [] };
  const edits: Edit[] = [];
  // The fingerprint also covers objects at the centre that currently need no write: adding or moving one changes the preview.
  const inputs: unknown[] = [];
  function change<T extends { id: string }>(collection: Collection<T>, before: T, after: T, kind: "fixtures" | "zones" | "targets" | "positions" | "looks" | "snapshots", other?: string) {
    const name = other ? other + "/" + before.id : before.id;
    const key = kind + "/" + name;
    inputs.push([key, before]);
    if (stableStringify(before) === stableStringify(after)) return;
    preview[kind].push(name);
    try { collection.validate(after); }
    catch { preview.blocked.push(say(`Hors des limites du plan : ${name}`, `Outside supported plan bounds: ${name}`)); return; }
    edits.push({ key, before, after, write: value => { collection.put(value); } });
  }
  for (const fixture of show.venue.fixtures.list()) {
    if (selected.includes(fixture.id)) { preview.fixtures.push(fixture.id); continue; }
    if (!fixture.position) continue;
    const position = scalePlanPoint(fixture.position, scale);
    if (position.uncertainty) position.uncertainty = { ...position.uncertainty, xy: position.uncertainty.xy * scale.factor };
    change(show.venue.fixtures, fixture, { ...fixture, position }, "fixtures");
  }
  const resizedZones = show.zones.list().map(zone => scalePlanZone(zone, scale));
  const heightChecks: { installed: { id: string; position?: Point3 }[]; automatic: { point: Point3; name: string }[] }[] = [];
  for (const next of resizedZones) {
    const zone = show.zones.get(next.id)!;
    const reason = zoneShapeError(next.polygon);
    if (reason) preview.blocked.push(zone.name + " · " + reason);
    change(show.zones, zone, next, "zones");
  }
  for (const fixture of activeMarks) preview.blocked.push(say(`Repères de calibrage manuel en cours : ${fixture}`, `Active manual calibration marks: ${fixture}`));
  const panic = panicResizeProblem(show);
  if (panic) preview.blocked.push(panic);
  function contents(store: FolderStore, absent: ReadonlySet<string>, other?: string) {
    const targets = store.collection("targets", TargetSchema);
    const automatic: { point: Point3; name: string }[] = [];
    const installed = show.venue.fixtures.list().filter(f => !absent.has(f.id));
    inputs.push(["installed", other ?? place.show, installed.map(f => f.id).sort()]);
    heightChecks.push({ installed, automatic });
    const rememberAutomatic = (targetId: string, point: Point3, snapshot?: string) => {
      const target = targets.get(targetId);
      if (target && !target.bounds) automatic.push({ point, name: [other, targetId, snapshot].filter(Boolean).join("/") });
    };
    for (const t of targets.list()) {
      const point = scalePlanPoint(t.point, scale);
      rememberAutomatic(t.id, point);
      change(targets, t, { ...t, point, ...(t.bounds ? { bounds: { min: scalePlanPoint(t.bounds.min, scale), max: scalePlanPoint(t.bounds.max, scale) } } : {}) }, "targets", other);
    }
    const positions = store.collection("positions", PositionPresetSchema);
    for (const p of positions.list()) if (p.point || p.aim) change(positions, p, {
      ...p, ...(p.point ? { point: scalePlanPoint(p.point, scale) } : {}), ...(p.aim ? { aim: scalePlanPoint(p.aim, scale) } : {}),
    }, "positions", other);
    const looks = store.collection("looks", LookSchema);
    for (const l of looks.list()) {
      const move = l.move;
      const at = move?.at;
      const path = at?.path;
      if (!move || !at || !path?.stops.some(stop => stop.point)) continue;
      const stops = path.stops.map(stop => stop.point ? { ...stop, point: scalePlanPoint(stop.point, scale) } : stop);
      change(looks, l, { ...l, move: { ...move, at: { ...at, path: { ...path, stops } } } }, "looks", other);
    }
    const snapshots = store.collection("snapshots", SnapshotSchema);
    for (const s of snapshots.list()) if (s.targets) change(snapshots, s, {
      ...s, targets: Object.fromEntries(Object.entries(s.targets).map(([id, t]) => {
        const point = scalePlanPoint(t.point, scale);
        rememberAutomatic(id, point, s.id);
        return [id, { ...t, point }];
      })),
    }, "snapshots", other);
    const blocked = (name: string) => preview.blocked.push(say(`Commande programmée avec coordonnées absolues : ${name}`, `Programmed command with absolute coordinates: ${name}`));
    for (const song of store.collection("songs", SongSchema).list()) for (const cue of song.cues) {
      const command = coordinateCommand(cue);
      if (command) blocked([other, song.id, cue.id, command].filter(Boolean).join("/"));
    }
    for (const m of store.collection("mappings", MappingSchema).list()) {
      const command = coordinateCommand(m.on, m.levelArg) ?? coordinateCommand(m.off, m.levelArg);
      if (command) blocked([other, m.id, command].filter(Boolean).join("/"));
    }
    const relevantErrors = store.loadErrors.filter(message => /^(targets|positions|looks|snapshots|songs|mappings)\//.test(message));
    preview.blocked.push(...relevantErrors);
  }
  contents(show.store, show.venue.absent);
  const others = showsOnVenue(root, place.venue, place.show, (id, why) => preview.blocked.push(id + " · " + why));
  for (const { id, settings } of others) {
    try { contents(new FolderStore(join(root, "shows", id), join(root, "backups", "shows", id)), new Set(settings.absentFixtures), id); }
    catch { preview.blocked.push(say(`Show illisible : ${id}`, `Unreadable show: ${id}`)); }
  }
  const applied: Edit[] = [];
  return { preview, inputs,
    boundsProblems(fitted) {
      // The half-metre margin stays fixed. The new ceiling depends on the actual fitted heights of installed heads.
      const poses = new Map(fitted.map(h => [h.id, h.position]));
      const problems: string[] = [];
      for (const { installed, automatic } of heightChecks) {
        const bounds = stageBounds(resizedZones, installed.map(h => ({ position: poses.get(h.id) ?? h.position })));
        for (const { point, name } of automatic) {
          const held = clampPoint(point, bounds);
          if (held.x !== point.x || held.y !== point.y || held.z !== point.z) {
            problems.push(say(`La cible ${name} sortirait des bornes automatiques de scène. Donner à la cible des bornes qui contiennent ce point avant de redimensionner.`,
              `Target ${name} would leave the automatic stage bounds. Set explicit target bounds containing this point before resizing.`));
          }
        }
      }
      return problems;
    },
    apply() {
      for (const edit of edits) { edit.write(edit.after); applied.push(edit); }
    },
    revert() {
      let i = applied.length - 1;
      try {
        for (; i >= 0; i--) applied[i].write(applied[i].before);
      } catch (error) {
        // Keep the scaled frame intact if one object cannot be restored. The proposal restores its fitted heads too.
        for (let j = i + 1; j < applied.length; j++) applied[j].write(applied[j].after);
        throw error;
      }
      applied.length = 0;
    },
  };
}
