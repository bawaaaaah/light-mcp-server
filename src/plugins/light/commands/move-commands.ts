/**
 * Moving heads (docs/specs/venue-fixtures-stage.md, « Lyres »): manual positions (XY pad), aiming at
 * a zone or a point of the stage, release, guided calibration. Move FX are part of looks (`look.move`).
 */
import { assertStandbyIfRequired } from "./standby-guard.js";
import { z } from "zod";
import { CommandError, type CommandRegistry, type Origin } from "./registry.js";
import type { ShowRuntime } from "../show/runtime.js";
import { boundPosition, calibrate, correctionOf, type CalibrationSample } from "../venue/aim.js";
import type { Position } from "../engine/move.js";
import type { DmxEngine } from "../engine/dmx-engine.js";
import { publishedPosition } from "../show/position-output.js";
import { aimSetupOf, positionChannel } from "../venue/venue.js";
import { expectedMiss, DRAWN_MARK_SIGMA } from "../venue/placement-uncertainty.js";
import { isHung } from "../venue/orientation.js";
import { zoneAimPoint } from "../venue/stage.js";
import { say } from "../../../core/lang.js";
import { zoomTargetOf } from "../show/zoom-target.js";
import { motionEntries } from "../show/motion-report.js";
import { stricter, type HeadLock, type MotionLockState } from "../show/motion-lock.js";
import type { LockLevel } from "../engine/motion.js";
import { registerSharedCalibration, type SharedCalibrationOptions } from "./shared-calibration.js";
import { HeadsSchema, registerPositionPresetCommands } from "./position-preset-commands.js";

/**
 * Who may loosen the motion lock (T26, decision U3 of 2026-11-14): the interface, a MIDI control a person mapped, an AI
 * client, the command line, the server's own callers. An OSC message, the DJ software (OS2L), AbleSet or a song's
 * timeline (its steps) may freeze but never unfreeze: an automatic cue must not set the heads moving again.
 */
export const UNFREEZE_ORIGINS: readonly Origin[] = ["ui", "midi", "mcp", "cli", "system"];

/** Fixtures given directly or through a group, kept to the moving heads. */
const Target = HeadsSchema;

/**
 * Beyond this gap between the position asked by hand and the one sent, a head is not there yet (a speed rule holds it
 * back): a little more than one step of an 8-bit axis, the rounding of a position sent.
 */
const ARRIVED = 1.5 / 255;

/**
 * `nextFrame`: resolves true once the engine has rendered a frame after the call, false when none came (the engine does
 * not run), so a command that reads what was really sent sees the commands just before it: a mark recorded right after
 * a pad gesture.
 */
export function registerMoveCommands(reg: CommandRegistry, show: ShowRuntime, engine: DmxEngine, nextFrame: () => Promise<boolean> = () => Promise.resolve(true), sharedCalibration?: SharedCalibrationOptions, standby: () => boolean = () => false): void {
  const targets = (t: z.infer<typeof Target>): string[] => {
    const heads = new Set(show.movingHeads());
    if (t.group && !show.groups.get(t.group)) throw new Error(say(`groupe inconnu : ${t.group}`, `unknown group: ${t.group}`));
    const ids = t.fixtures ?? (t.group ? [...show.fixturesOf(t.group)] : [...heads]);
    for (const f of ids) if (!show.venue.fixtures.get(f)) throw new Error(say(`fixture inconnue : ${f}`, `unknown fixture: ${f}`));
    return ids.filter((f) => heads.has(f));
  };
  const nameOf = (id: string) => show.venue.fixtures.get(id)?.name ?? id;
  /**
   * « Figer les lyres », hard level (T26): nothing moves a hard-locked head, the pad included. A command that would
   * move or hand back heads (position.set, .aim, .release, .home) leaves the hard-locked ones out and lists them in
   * `refused`; when every head it targets is hard-locked, it is refused. Never remembered for later: a position set
   * blind would make the head jump when it is unfrozen.
   */
  const unlocked = (ids: string[]): { ids: string[]; refused: string[] } => {
    const refused = ids.filter((f) => show.motionLock(f) === "hard");
    if (refused.length && refused.length === ids.length) {
      const names = refused.map(nameOf).join(", ");
      throw new CommandError(
        "failed",
        say(`lyres figées (tout, pad compris) : ${names} ; les défiger d'abord (« Figer les lyres », en haut de l'écran)`, `moving heads frozen (everything, pad included): ${names}; unfreeze them first (“Freeze the heads”, at the top of the screen)`),
        { refused },
      );
    }
    return { ids: ids.filter((f) => !refused.includes(f)), refused };
  };
  /** `refused` in a reply only when some heads were left out. */
  const refusedOf = (refused: string[]) => (refused.length ? { refused } : {});
  // named positions (T32): the same heads and the same hard-lock refusal as position.set
  registerPositionPresetCommands(reg, show, { targets, unlocked });

  reg.register({
    name: "position.list",
    title: "Lyres",
    titleEn: "Moving heads",
    description:
      "Moving heads selected by fixtures, a group (selectors and sub-groups included), or all, with their pan/tilt travel, resolved zoom (coarse offset and opens direction when available), manual position (recalled = the named position it was recalled to and still holds by hand, T32; aimed = the zone position.aim sent it to and it still holds by hand, T28) and why each is where it is: sent = the position really sent after the rules and guard; rest = where it goes when unclaimed; motion = per axis the winning layer, every claim still present (layers, one entry per claim, strongest first, rest last), owner, glide and error, then masked and released claims. The same report is pushed on light:motion when it changes.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "design", "live"],
    schema: Target,
    run: (t) => {
      const selected = new Set(targets(t));
      return motionEntries(show)
        .filter(({ id }) => selected.has(id))
        .map(({ id, ...why }) => {
          const r = show.venue.resolve(id);
          const f = show.venue.fixtures.get(id)!;
          const recalled = show.recalledPreset(id);
          const aimed = show.aimedZone(id);
          const zoom = "error" in r ? undefined : zoomTargetOf(r);
          return { id, name: f.name, panMax: "error" in r ? undefined : r.panMax, tiltMax: "error" in r ? undefined : r.tiltMax, ...(zoom ? { zoom } : {}), manual: show.manualPosition(id) ?? null, ...(recalled === undefined ? {} : { recalled }), ...(aimed === undefined ? {} : { aimed }), ...why };
        });
    },
  });
  reg.register({
    name: "position.set",
    title: "Position des lyres",
    titleEn: "Moving head position",
    hints: "I",
    changes: ["motion"],
    description:
      "Sets a manual pan/tilt (normalised 0..1, 0.5 = centre) on moving heads (fixtures, a group, or all heads); it wins over the looks' moves until released. Direct, as a gesture: no glide. Pan or tilt alone claims that axis only, the other stays with the layer below. With `requireStandby: true`, refuses live output when applying the position (detail reason: output-live). Heads frozen hard (motion.freeze) are left out and listed in refused; refused when all are.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ pan: z.number().min(0).max(1).optional(), tilt: z.number().min(0).max(1).optional(), requireStandby: z.boolean().optional() }),
    run: ({ pan, tilt, requireStandby, ...t }) => {
      const { ids, refused } = unlocked(targets(t));
      assertStandbyIfRequired(standby, requireStandby);
      show.setPosition(ids, { ...(pan !== undefined ? { pan } : {}), ...(tilt !== undefined ? { tilt } : {}) });
      return { fixtures: ids, ...refusedOf(refused) };
    },
  });
  reg.register({
    name: "position.nudge",
    title: "Déplacement relatif d’une lyre",
    titleEn: "Nudge a moving head",
    hints: "",
    changes: ["motion"],
    description:
      "Moves exactly one axis of one moving head by a signed fraction of its travel. Starts from the manual request for that axis, else the last rendered position after the rules. Each nudge accumulates against the manual request, even before the next frame. Clamps to 0..1. Zero does not claim the axis. A hard lock refuses the change.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: z.object({ fixtures: z.tuple([z.string().min(1)]), pan: z.number().optional(), tilt: z.number().optional() })
      .refine(({ pan, tilt }) => (pan === undefined) !== (tilt === undefined), { message: "Choose exactly one axis" }),
    dry: ({ pan, tilt }) => (pan ?? tilt) === 0,
    run: ({ fixtures: [fixture], pan, tilt }) => {
      const axis = pan === undefined ? "tilt" : "pan";
      const delta = pan ?? tilt ?? 0;
      if (delta === 0) return { fixtures: [] };
      if (!unlocked(targets({ fixtures: [fixture] })).ids.length) {
        throw new CommandError("failed", say("la lyre n’est pas installée", "the moving head is not installed"));
      }
      const r = show.venue.resolve(fixture);
      if ("error" in r || !positionChannel(r, axis)) throw new CommandError("failed", say("axe indisponible sur cette lyre", "axis unavailable on this moving head"));
      const sent = publishedPosition(show.venue, engine, r)[axis];
      if (!show.nudgePosition(fixture, axis, delta, sent)) {
        throw new CommandError("failed", say("aucune position rendue pour cet axe", "no rendered position for this axis"));
      }
      return { fixtures: [fixture] };
    },
  });
  /** Moving heads only: a rest position of anything else would never be read. */
  const restTargets = (fixtures: string[]): string[] => {
    const heads = new Set(show.movingHeads());
    for (const f of fixtures) if (!heads.has(f)) throw new Error(say(`pas une lyre installée : ${f}`, `not an installed moving head: ${f}`));
    return fixtures;
  };
  reg.register({
    name: "position.rest.set",
    title: "Position de repos",
    titleEn: "Rest position",
    hints: "DI",
    changes: ["motion", "settings"],
    description: "Sets the rest position (normalised 0..1, 0.5 = centre) of moving heads, stored in the show: where a head nobody moves goes back to. Touches only the heads given, others keep theirs. Refused for an id that is not an installed moving head.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: z.object({ fixtures: z.array(z.string()).min(1), pan: z.number().min(0).max(1), tilt: z.number().min(0).max(1) }),
    run: ({ fixtures, pan, tilt }) => {
      const ids = restTargets(fixtures);
      show.saveSettings({ restPositions: { ...show.settings.restPositions, ...Object.fromEntries(ids.map((id) => [id, { pan, tilt }])) } });
      return { fixtures: ids };
    },
  });
  reg.register({
    name: "position.rest.clear",
    title: "Effacer la position de repos",
    titleEn: "Clear the rest position",
    hints: "DI",
    changes: ["motion", "settings"],
    description: "Clears the rest position of moving heads: they go back to the centre. Other heads keep theirs.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: z.object({ fixtures: z.array(z.string()).min(1) }),
    run: ({ fixtures }) => {
      const drop = new Set(fixtures);
      const restPositions = Object.fromEntries(Object.entries(show.settings.restPositions).filter(([id]) => !drop.has(id)));
      show.saveSettings({ restPositions });
      return { fixtures };
    },
  });
  reg.register({
    name: "position.release",
    title: "Relâcher les lyres",
    titleEn: "Release the moving heads",
    hints: "I",
    changes: ["motion"],
    description:
      "Releases manual positions (fixtures, a group, or all) and the hold a Panic left on those heads: they glide back to the looks' moves, else to their rest position. Returns the heads released. Heads frozen hard (motion.freeze) are left out and listed in refused; refused when all are.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target,
    run: (t) => {
      const scoped = Boolean(t.fixtures || t.group);
      const { ids, refused } = unlocked(scoped ? targets(t) : show.movingHeads());
      // without a target and nothing frozen hard: every manual position, those of heads out of the patch too
      const which = scoped || refused.length ? ids : undefined;
      // after a Panic the heads hold where they are: handing them back lets them go too
      return { released: [...new Set([...show.releasePositions(which), ...show.releaseHold(which)])], ...refusedOf(refused) };
    },
  });
  reg.register({
    name: "position.releaseTop",
    title: "Rendre la main",
    titleEn: "Hand back",
    hints: "",
    changes: ["motion"],
    description:
      "« Rendre la main » on fixtures, a group, or all: finds the strongest top layer present across both axes of the targeted heads (manual, target, look, hold, rest) and releases only the axes at that layer: on one head held manual on pan and by a look on tilt, the first press releases pan only. Axes whose top is a lock (hard, or soft without a manual claim above it) are set aside. Other heads keep theirs; pressing again descends one more claim, gliding to rest. A released look claims again once restarted. Locks are never released: hard releases nothing (those heads are listed in refused), soft permits manual only. Returns, per head, the owners released (manual, target:<id>, look:<id>, hold). With `requireStandby: true`, refuses live output (detail reason: output-live).",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ requireStandby: z.boolean().optional() }),
    run: ({ requireStandby, ...t }) => {
      const scoped = Boolean(t.fixtures || t.group);
      const ids = scoped ? targets(t) : undefined;
      // hard-locked heads release nothing: said in `refused`, as position.release and .home do
      const refused = (ids ?? show.movingHeads()).filter((f) => show.motionLock(f) === "hard");
      assertStandbyIfRequired(standby, requireStandby);
      return { fixtures: show.releaseTop(ids), ...refusedOf(refused) };
    },
  });
  reg.register({
    name: "position.home",
    title: "Lyres au repos",
    titleEn: "Moving heads to rest",
    hints: "I",
    changes: ["motion"],
    description:
      "Sends moving heads (fixtures, a group, or all) to their rest position, gliding: every claim on them is released — the manual position, the looks' moves (a look started again claims them again), a Panic hold. Returns, per head, what was released. Heads frozen hard (motion.freeze) are left out and listed in refused; refused when all are; under a soft lock only the manual position is released. With `requireStandby: true`, refuses live output (detail reason: output-live).",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ requireStandby: z.boolean().optional() }),
    run: ({ requireStandby, ...t }) => {
      const scoped = Boolean(t.fixtures || t.group);
      const { ids, refused } = unlocked(scoped ? targets(t) : show.movingHeads());
      assertStandbyIfRequired(standby, requireStandby);
      return { fixtures: show.homePositions(scoped || refused.length ? ids : undefined), ...refusedOf(refused) };
    },
  });
  reg.register({
    name: "position.aim",
    title: "Viser",
    titleEn: "Aim",
    hints: "I",
    changes: ["motion"],
    description: "Points moving heads at a stage zone (its aiming point: the centre of its surface unless one was placed; at `height` metres above its floor, by default the zone's own aiming height, else 1.5 = a standing person's face) or at a point {x,y,z} in metres. Needs the fixtures' position, mount and orientation (yaw, calibration). Sets a manual position, direct like the XY pad (no glide: the heads go there at once, bounded by the speed rules only); out-of-reach fixtures are reported (with `unplaced: true` when the fixture has no stage position); the zone the heads then hold is reported as `aimed` by position.list (the Live's « Zones » widget, T28) until a gesture replaces it. To make a look go to a zone or along a path of zones, see look.put move.at.zone and move.at.path. For an uncertain placement each successful result includes missBy in metres; optional targetSigma overrides the mark uncertainty (drawn zone: 0.3 m). With `requireStandby: true` the aim is applied only while the output is on standby (nothing goes out), checked when it is applied; otherwise it is refused with the detail { reason: output-live } and nothing moves: a panel that aims without asking, on the strength of a standby it read earlier, says so. Heads frozen hard (motion.freeze) are left out and listed in refused; refused when all are.",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ zone: z.string().optional(), point: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(), height: z.number().optional(), targetSigma: z.number().finite().nonnegative().optional(), requireStandby: z.boolean().optional() }),
    run: ({ zone, point, height, targetSigma, requireStandby, ...t }) => {
      assertStandbyIfRequired(standby, requireStandby);
      let target = point;
      if (zone) {
        const zn = show.zones.get(zone);
        if (!zn) throw new Error(say(`zone inconnue : ${zone}`, `unknown zone: ${zone}`));
        target = zoneAimPoint(zn, height);
      }
      if (!target) throw new Error(say("zone ou point requis", "zone or point required"));
      const { ids, refused } = unlocked(targets(t));
      const destination = target;
      const results = show.aim(ids, destination).map(result => {
        const position = show.venue.fixtures.get(result.fixture)?.position;
        if (result.error || !position?.uncertainty) return result;
        return { ...result, missBy: expectedMiss({ position }, position.uncertainty, destination, targetSigma ?? (zone ? DRAWN_MARK_SIGMA : 0)) };
      });
      // the zone the heads hold, said by position.list (the Live's « Zones » widget, T28) until a gesture replaces it
      if (zone) show.markAimedZone(results.flatMap((r) => (r.error ? [] : [r.fixture])), zone);
      return { target, results, ...refusedOf(refused) };
    },
  });

  // ---- « Figer les lyres » (T26; docs/specs/engine-effects-timing.md, « Couche Mouvement », Verrou;
  // docs/specs/rules-limits.md, « Verrou des lyres »): the commands decide what may harden or loosen, the runtime
  // freezes the heads where they were really sent (setMotionLock)
  /** The looser of two levels. */
  const looser = (a: LockLevel, b: LockLevel): LockLevel => (stricter(a, b) === a ? b : a);
  /** The heads to freeze: given or through a group, kept to the installed moving heads; none is an error. */
  const freezeTargets = (t: z.infer<typeof Target>): string[] => {
    const ids = targets(t);
    if (!ids.length) throw new CommandError("invalid", say("aucune lyre installée à figer dans cette cible", "no installed moving head to freeze in this target"));
    return ids;
  };
  /**
   * The heads to unfreeze: given or through a group, kept to the installed moving heads and to the heads locked on
   * their own (a head marked absent after it was frozen, or an id no longer in the patch, can still be unfrozen).
   */
  const unfreezeTargets = (t: z.infer<typeof Target>, locked: Record<string, HeadLock>): string[] => {
    if (t.group && !show.groups.get(t.group)) throw new Error(say(`groupe inconnu : ${t.group}`, `unknown group: ${t.group}`));
    const ids = t.fixtures ?? (t.group ? [...show.fixturesOf(t.group)] : []);
    for (const f of ids) if (!show.venue.fixtures.get(f) && !Object.hasOwn(locked, f)) throw new Error(say(`fixture inconnue : ${f}`, `unknown fixture: ${f}`));
    const heads = new Set(show.movingHeads());
    return ids.filter((f) => heads.has(f) || Object.hasOwn(locked, f));
  };
  /** Each head's own lock, with these heads set to `level` (`off`: dropped from `heads`). */
  const withHeads = (heads: Record<string, HeadLock>, ids: string[], level: (own: HeadLock | undefined) => LockLevel): Record<string, HeadLock> => {
    const out = new Map(Object.entries(heads));
    for (const id of ids) {
      const next = level(out.get(id));
      if (next === "off") out.delete(id);
      else out.set(id, next);
    }
    return Object.fromEntries(out);
  };
  /** What a freeze or unfreeze leaves: the lock levels, and each head's effective level (the stricter of global and own). */
  const lockReport = (ids: readonly string[]) => ({ ...show.motionLockState(), fixtures: ids.map((id) => ({ id, lock: show.motionLock(id) })) });
  const needPosition = (why: { fr: string; en: string }) => {
    throw new CommandError("forbidden", say(`droit requis : commands:position (${why.fr})`, `right required: commands:position (${why.en})`));
  };
  /** Decision U3: an automatic origin may freeze, never loosen. */
  const mayLoosen = (origin: Origin) => {
    if (!UNFREEZE_ORIGINS.includes(origin))
      throw new CommandError(
        "failed",
        say(
          `défiger refusé depuis ${origin} : un signal automatique (OSC, OS2L, AbleSet, un chant) peut figer les lyres, pas les défiger ; le faire depuis l'interface, un bouton MIDI ou un client IA`,
          `unfreezing refused from ${origin}: an automatic signal (OSC, OS2L, AbleSet, a song) may freeze the moving heads, not unfreeze them; do it from the interface, a MIDI control or an AI client`,
        ),
      );
  };
  /**
   * Decision W1 (amends U2): whether every installed moving head is frozen, by the global or its own lock (as a
   * « Figer les lyres » mapping counts it); without an installed head, whether anything is frozen at all — the global
   * level, or the own lock of a fixture still in the open venue's patch (an id left by show.venue.set does not count;
   * motion.unfreeze without a target, and a toggle that frees, still clear it, decision U2).
   */
  const allFrozen = (lock: MotionLockState, heads: readonly string[]): boolean =>
    heads.length > 0 ? heads.every((id) => show.motionLock(id) !== "off") : lock.level !== "off" || Object.keys(lock.heads).some((id) => show.venue.fixtures.get(id) !== undefined);
  /**
   * Decision V1 of 2026-11-14: from MIDI, loosening touches only a soft lock — a hard one stays hard (someone may be up
   * by a head: unfreezing it is the interface's, where it asks a second press). Elsewhere, `to` as asked.
   */
  const loosenFor = (origin: Origin, to: LockLevel) => (own: LockLevel): LockLevel => (origin === "midi" && own === "hard" ? "hard" : looser(own, to));
  /** Decision U2: the whole lock loosened by `loosen` — the global level and every head's own. */
  const loosenAll = (lock: MotionLockState, loosen: (own: LockLevel) => LockLevel): MotionLockState => ({
    level: loosen(lock.level),
    heads: withHeads(lock.heads, Object.keys(lock.heads), (own) => (own ? loosen(own) : "off")),
  });
  const sameLock = (a: MotionLockState, b: MotionLockState): boolean =>
    a.level === b.level && Object.keys(a.heads).length === Object.keys(b.heads).length && Object.entries(a.heads).every(([id, l]) => b.heads[id] === l);
  /**
   * Decision V1: a loosening from MIDI that left everything as it was because the target is frozen hard is refused
   * with the way out, rather than a press that silently does nothing (a mixed lock loosens its soft part and passes).
   */
  const refuseHardFromMidi = (origin: Origin, cur: MotionLockState, next: MotionLockState, hard: boolean): void => {
    if (origin !== "midi" || !hard || !sameLock(cur, next)) return;
    throw new CommandError(
      "failed",
      say(
        "verrou dur : défiger le verrou dur depuis l'interface (un bouton MIDI ne défige qu'un verrou souple)",
        "hard lock: unfreeze the hard lock from the interface (a MIDI control only unfreezes a soft lock)",
      ),
    );
  };
  /** Whether these heads, or every head (no ids), are frozen hard by their own or the global lock. */
  const anyHard = (cur: MotionLockState, ids?: readonly string[]): boolean =>
    ids ? ids.some((id) => show.motionLock(id) === "hard") : cur.level === "hard" || Object.values(cur.heads).includes("hard");
  reg.register({
    name: "motion.freeze",
    title: "Figer les lyres",
    titleEn: "Freeze the moving heads",
    // a toggle switches each call: not idempotent; freezing alone only hardens
    hints: "",
    changes: ["motion", "settings"],
    description:
      "« Figer les lyres »: the moving heads stay where they really are (the position sent, under a speed rule where the head has got to). soft (default): the looks and targets no longer move them, the XY pad and position.* still do; hard: nothing moves them, pad, aiming and calibration included (the DMX console still does); colours, dimmer, gobos play on. Without fixtures or group: the global lock, over every head; with them: those heads (a group is expanded into its heads now). Only hardens or keeps: asking soft on a hard lock does not loosen it (motion.unfreeze does). toggle: the target switches between free and the level given (global: every installed head frozen, by the global or its own lock → everything freed, else the global lock at that level, never loosening a head already frozen; heads: all locked on their own → freed, else locked). Survives a restart. Right commands:freeze for soft; hard and toggle need commands:position too. A toggle that would unfreeze is refused from OSC, OS2L, AbleSet and a song's timeline (they may freeze, never unfreeze); from MIDI it frees only what is frozen soft (a hard lock stays), and is refused when every head is frozen hard. Returns the lock levels and each head's effective level.",
    right: "commands:freeze",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ level: z.enum(["soft", "hard"]).default("soft"), toggle: z.boolean().default(false) }),
    run: ({ level, toggle, ...t }, ctx) => {
      // decisions Q2 + Q6 of 2026-11-11: whoever has the Panic freezes soft; hard and unfreezing (a toggle may) are the desk's
      if (level === "hard" && !ctx.can("commands:position")) needPosition({ fr: "figer tout, pad compris", en: "freeze everything, pad included" });
      if (toggle && !ctx.can("commands:position")) needPosition({ fr: "la bascule peut défiger", en: "the toggle may unfreeze" });
      const cur = show.motionLockState();
      let next: MotionLockState;
      let ids: string[];
      if (t.fixtures || t.group) {
        ids = freezeTargets(t);
        const free = toggle && ids.every((id) => Object.hasOwn(cur.heads, id));
        if (free) mayLoosen(ctx.origin);
        const loosen = loosenFor(ctx.origin, "off");
        next = { level: cur.level, heads: withHeads(cur.heads, ids, (own) => (free ? loosen(own ?? "off") : own ? stricter(own, level) : level)) };
        if (free) refuseHardFromMidi(ctx.origin, cur, next, anyHard(cur, ids));
      } else {
        ids = show.movingHeads();
        // decision W1 (amends U2): while some installed head is free, the global toggle freezes (the global level, so
        // the free heads; a head already frozen is never loosened); only once every head is frozen does it free
        // everything, from an origin that may loosen (V1: MIDI loosens soft only; U3: automatic origins never)
        const free = toggle && allFrozen(cur, ids);
        if (free) mayLoosen(ctx.origin);
        next = free ? loosenAll(cur, loosenFor(ctx.origin, "off")) : { level: stricter(cur.level, level), heads: cur.heads };
        if (free) refuseHardFromMidi(ctx.origin, cur, next, anyHard(cur));
      }
      show.setMotionLock(next);
      return lockReport(ids);
    },
  });
  reg.register({
    name: "motion.unfreeze",
    title: "Défiger les lyres",
    titleEn: "Unfreeze the moving heads",
    hints: "I",
    changes: ["motion", "settings"],
    description:
      "Unfreezes moving heads frozen by motion.freeze: they glide (at least a second) from where they were held to what claims them now (a manual position, the look's move at its current phase, else rest). to: off (default) frees them, soft loosens a hard lock to soft (the pad moves them again); it never freezes. Without fixtures or group: everything — the global lock and every head's own lock (heads absent or no longer patched included); with them: those heads' own locks (a head still under the global lock stays frozen: see each head's effective level in the reply). Right commands:position; refused from OSC, OS2L, AbleSet and a song's timeline (they may freeze, never unfreeze); from MIDI only a soft lock is loosened (a hard one stays hard; refused when the target is only frozen hard: unfreeze it from the interface). Returns the lock levels and each head's effective level. With `requireStandby: true`, refuses live output (detail reason: output-live).",
    right: "commands:position",
    profiles: ["live", "design", "setup"],
    schema: Target.extend({ to: z.enum(["off", "soft"]).default("off"), requireStandby: z.boolean().optional() }),
    run: ({ to, requireStandby, ...t }, ctx) => {
      mayLoosen(ctx.origin);
      const cur = show.motionLockState();
      let next: MotionLockState;
      let ids: string[];
      const loosen = loosenFor(ctx.origin, to);
      if (t.fixtures || t.group) {
        ids = unfreezeTargets(t, cur.heads);
        next = { level: cur.level, heads: withHeads(cur.heads, ids, (own) => (own ? loosen(own) : "off")) };
        refuseHardFromMidi(ctx.origin, cur, next, ids.some((id) => cur.heads[id] === "hard"));
      } else {
        // decision U2: without a target, « Défiger » lifts everything — the global level and every head's own lock
        ids = show.movingHeads();
        next = loosenAll(cur, loosen);
        refuseHardFromMidi(ctx.origin, cur, next, anyHard(cur));
      }
      assertStandbyIfRequired(standby, requireStandby);
      show.setMotionLock(next);
      return lockReport(ids);
    },
  });

  // ---- guided calibration: aim by hand at known floor marks, then solve the orientation
  const samples = new Map<string, CalibrationSample[]>();
  const head = (id: string) => {
    const f = show.venue.fixtures.get(id);
    const r = show.venue.resolve(id);
    if (!f || "error" in r) throw new Error(f ? (r as { error: string }).error : say(`fixture inconnue : ${id}`, `unknown fixture: ${id}`));
    if (!r.pan && !r.tilt) throw new Error(say(`${f.name} : pas de pan/tilt`, `${f.name}: no pan/tilt`));
    if (!f.position) throw new Error(say(`${f.name} : position sur la scène inconnue (la placer d'abord)`, `${f.name}: stage position unknown (place it first)`));
    return { f, r };
  };
  const pointOf = (zone: string | undefined, point: { x: number; y: number; z: number } | undefined, height: number) => {
    if (point) return point;
    if (!zone) throw new Error(say("zone ou point requis", "zone or point required"));
    const zn = show.zones.get(zone);
    if (!zn) throw new Error(say(`zone inconnue : ${zone}`, `unknown zone: ${zone}`));
    // the zone's geometric centre, never its placed aiming point (decision Z1): the mark is measured where it is drawn
    return zoneAimPoint({ polygon: zn.polygon, floorHeight: zn.floorHeight }, height);
  };
  /**
   * Where a head aimed by hand really points: the logical position sent, read on the next frame, once it is sure the
   * hand placed it there — not frozen hard (the right of the calibration commands is show:write, not
   * commands:position: the hard lock is checked here, T26; the pad cannot aim a head frozen hard, so what it points at
   * is not a mark aimed by hand), held by no look or target, not gliding, arrived where the pad asked. `then`: what the
   * operator does once that is fixed.
   */
  const aimedByHand = async (f: { id: string; name: string }, then: { fr: string; en: string }): Promise<{ sent: Position; beyondStops: boolean }> => {
    const fixture = f.id;
    if (show.motionLock(fixture) === "hard")
      throw new CommandError(
        "failed",
        say(`${f.name} : lyre figée (tout, pad compris) : la défiger, la viser au pad, puis ${then.fr}`, `${f.name}: moving head frozen (everything, pad included): unfreeze it, aim it with the pad, then ${then.en}`),
        { refused: [fixture] },
      );
    // the gesture just before reaches the output first: without a frame, what was sent is stale
    if (!(await nextFrame())) throw new Error(say(`${f.name} : sortie arrêtée, aucune trame rendue : impossible de lire où pointe la lyre`, `${f.name}: output stopped, no frame rendered: where the head points cannot be read`));
    // where the head really points: the position sent (after the speed rules, the DMX console, a fader on pan/tilt)
    const sent = show.sentPosition(fixture);
    const status = show.motionStatus().get(fixture);
    if (!sent || !status) throw new Error(say(`${f.name} : aucune position envoyée pour l'instant`, `${f.name}: no position sent yet`));
    const axes = (["pan", "tilt"] as const).map((axis) => ({ axis, ...status[axis] }));
    if (axes.some((a) => a.layer === "look"))
      throw new Error(say(`${f.name} : un look la déplace ; la viser d'abord à la main (pad XY), puis ${then.fr}`, `${f.name}: a look moves it; aim it by hand first (XY pad), then ${then.en}`));
    if (axes.some((a) => a.layer === "target"))
      throw new Error(say(`${f.name} : une cible la tient ; la viser d'abord à la main (pad XY), puis ${then.fr}`, `${f.name}: a target holds it; aim it by hand first (XY pad), then ${then.en}`));
    if (axes.some((a) => a.moving)) throw new Error(say(`${f.name} : elle glisse encore ; attendre qu'elle soit arrêtée`, `${f.name}: it is still gliding; wait until it stops`));
    // the pad's position as the output can reach it: a pad pushed beyond a stop (T8) leaves the head at the stop, arrived
    const asked = { pan: status.pan.target ?? sent.pan, tilt: status.tilt.target ?? sent.tilt };
    const r = show.venue.resolve(fixture);
    const reachable = "error" in r ? asked : boundPosition({ panMax: r.panMax, tiltMax: r.tiltMax, limits: r.patch.orientation?.limits }, asked);
    const manual = axes.filter((a) => a.layer === "manual" && a.target !== undefined);
    // a speed rule holds a head back on its way to the pad's position: the mark would be a point of its course
    if (manual.some((a) => Math.abs(sent[a.axis] - reachable[a.axis]) > ARRIVED))
      throw new Error(
        say(
          `${f.name} : la lyre n'est pas encore arrivée (une règle de vitesse la ralentit, ou la console DMX ou un fader tient son pan/tilt) ; attendre, puis ${then.fr}`,
          `${f.name}: the head has not arrived yet (a speed rule slows it, or the DMX console or a fader holds its pan/tilt); wait, then ${then.en}`,
        ),
      );
    return { sent, beyondStops: manual.some((a) => Math.abs(reachable[a.axis] - asked[a.axis]) > 1e-9) };
  };
  /** Said with a mark taken while the pad asks beyond a stop: the head stands at the stop, which is what is measured. */
  const BEYOND_STOPS_NOTE = say(
    "le pad demande au-delà de la butée : la lyre est restée à la butée, c'est cette position qui compte",
    "the pad asks beyond the stop: the head stayed at the stop, that position is the one that counts",
  );
  const outputPositionOf = async (f: { id: string; name: string }) => {
    const { sent, beyondStops } = await aimedByHand(f, { fr: "enregistrer", en: "record" });
    const o = show.venue.fixtures.get(f.id)?.orientation;
    let pan = o?.invertPan ? 1 - sent.pan : sent.pan;
    let tilt = o?.invertTilt ? 1 - sent.tilt : sent.tilt;
    if (o?.swapPanTilt) [pan, tilt] = [tilt, pan];
    return { pan, tilt, beyondStops };
  };
  if (sharedCalibration) registerSharedCalibration(reg, show, sharedCalibration, outputPositionOf, BEYOND_STOPS_NOTE, () => [...samples.keys()].filter(f => samples.get(f)?.length));
  reg.register({
    name: "calibration.record",
    title: "Enregistrer un repère",
    titleEn: "Record a mark",
    hints: "",
    changes: ["calibration"],
    description:
      "Guided calibration, step 1 (repeat for 2–3 marks): once the head has been aimed by hand (XY pad, position.set) at a known spot — a zone's geometric centre on its floor (never its placed aiming point; for a concave zone, a point inside it), or a point {x,y,z} in metres — records that spot with the position really sent to the head, read on the next frame. Refused while the head is frozen hard (motion.freeze), while a look or a target holds the head, while it glides, while it has not reached the position asked by hand (a speed rule, the DMX console or a fader on pan/tilt), and when no frame is rendered (output stopped).",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ fixture: z.string(), zone: z.string().optional(), point: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(), height: z.number().default(0) }),
    run: async ({ fixture, zone, point, height }) => {
      const { pan, tilt, beyondStops } = await outputPositionOf(head(fixture).f);
      const list = samples.get(fixture) ?? [];
      list.push({ target: pointOf(zone, point, height), pan, tilt });
      samples.set(fixture, list);
      return { fixture, samples: list.length, ready: list.length >= 2, ...(beyondStops ? { note: BEYOND_STOPS_NOTE } : {}) };
    },
  });
  reg.register({ name: "calibration.list", title: "Repères enregistrés", titleEn: "Saved marks", description: "Calibration marks recorded for a head.", right: "dashboards:view", readOnly: true, profiles: ["setup"], schema: z.object({ fixture: z.string() }), run: ({ fixture }) => samples.get(fixture) ?? [] });
  reg.register({ name: "calibration.clear", title: "Effacer les repères", titleEn: "Clear the marks", hints: "DI", changes: ["calibration"], description: "Forgets the calibration marks of a head.", right: "show:write", profiles: ["setup"], schema: z.object({ fixture: z.string() }), run: ({ fixture }) => ({ cleared: samples.delete(fixture) }) });
  reg.register({
    name: "calibration.solve",
    title: "Calculer la calibration",
    titleEn: "Compute the calibration",
    hints: "DI",
    changes: ["calibration", "patch", "motion"],
    description:
      "Guided calibration, step 2: from the recorded marks, finds the head's yaw, tilt offset and pan/tilt inversions (with the angular error per mark). With apply, writes them into the patch and forgets the marks; apply is refused while the head is frozen hard (motion.freeze: new inversions would move it), solving alone is not.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ fixture: z.string(), apply: z.boolean().default(false) }),
    run: ({ fixture, apply }) => {
      const { f, r } = head(fixture);
      if (apply && show.motionLock(fixture) === "hard")
        // new inversions would send the frozen head elsewhere, and releasing its manual position would lose it (T26)
        throw new CommandError(
          "failed",
          say(`${f.name} : lyre figée (tout, pad compris) : la défiger, puis appliquer la calibration`, `${f.name}: moving head frozen (everything, pad included): unfreeze it, then apply the calibration`),
          { refused: [fixture] },
        );
      const result = calibrate({ position: f.position!, hung: isHung(f), panMax: r.panMax, tiltMax: r.tiltMax }, samples.get(fixture) ?? []);
      if ("error" in result) throw new Error(result.error);
      if (apply) {
        // the solve replaces the inversions (a solved calibration re-measures them) and folds the pan
        // offset into the yaw, but keeps the body's pitch and roll as saved
        show.venue.fixtures.put({ ...f, orientation: { ...f.orientation, yaw: result.yaw, invertPan: result.invertPan, invertTilt: result.invertTilt, swapPanTilt: f.orientation?.swapPanTilt ?? false, panOffset: 0, tiltOffset: result.tiltOffset } });
        samples.delete(fixture);
        show.releasePositions([fixture]);
      }
      return { fixture, applied: apply, ...result };
    },
  });
  // ---- manual calibration (T8): aim a mark with the calibration as it is, correct by hand, then fold the gap into the offsets
  /** Beyond this change of an offset, one mark is likely not a rigid error: a wrong inversion or travel. */
  const LARGE_CORRECTION = 30;
  /** Within this (degrees) of the mark with the new offsets, the held position is kept rather than aimed again. */
  const KEPT_DEG = 0.05;
  /** How far past the travel's edge (degrees) the re-aimed solution may lie, brought back onto it. */
  const KEPT_SLACK = 1;
  reg.register({
    name: "calibration.correct",
    title: "Corriger sur un repère",
    titleEn: "Correct on a mark",
    hints: "DI",
    changes: ["calibration", "patch", "motion"],
    description:
      "Manual calibration: once the head, aimed at a known spot (position.aim with the calibration as it is), has been corrected by hand (XY pad, position.set) until its beam is really on that spot — a zone's geometric centre (never its placed aiming point; for a concave zone, a point inside it) at `height` metres above its floor (default 0, the floor), or a point {x,y,z} — gives the pan and tilt offsets that make the calibration agree, with the angular error on that mark before and after (degrees), and `manual`, the position asked by hand it was measured at (as position.list; null when none). With apply, writes them into the patch (one write; nothing else of the orientation changes) and keeps the held position when it already points at the spot with the new offsets, else aims the head at the spot again from where it is held (the same solution, never a half turn, the stops left to the output): it should not move. With `apply` and `requireStandby: true`, refuses live output before writing the patch or applying a position (detail reason: output-live). Measuring alone leaves the patch and position untouched and ignores `requireStandby`. A pad pushed beyond a useful stop leaves the head at the stop: measured there, `note` says so (calibration.record too). One mark corrects the rigid error only (heading, tilt offset): a pan or tilt running backwards or a wrong travel needs two marks or more (calibration.record, calibration.solve) — `advice` says so when the correction is large. Refused as calibration.record is (frozen hard, held by a look or a target, gliding, not arrived, no frame rendered).",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ fixture: z.string(), zone: z.string().optional(), point: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(), height: z.number().default(0), apply: z.boolean().default(false), requireStandby: z.boolean().optional() }),
    run: async ({ fixture, zone, point, height, apply, requireStandby }) => {
      const target = pointOf(zone, point, height);
      const { sent: held, beyondStops } = await aimedByHand(head(fixture).f, { fr: "corriger", en: "correct" });
      // the manual position this gap is measured at, as position.list reports it: a client tells by it that the head
      // moved since (not by its own copy, which a slow link leaves behind, nor by `held`, which a stop bounds)
      const manual = show.manualPosition(fixture) ?? null;
      // read again after the frame waited for: the patch may have changed meanwhile (another correction, a new travel)
      const { f, r } = head(fixture);
      const result = correctionOf(aimSetupOf(r)!, target, held);
      if ("error" in result) throw new Error(result.error);
      const large = Math.max(Math.abs(result.panOffsetDelta), Math.abs(result.tiltOffsetDelta)) > LARGE_CORRECTION;
      const advice = large
        ? say(
            "correction importante : un sens inversé ou une course fausse ne se corrige pas sur un seul repère ; vérifier sur un deuxième repère, ou la calibration guidée (deux ou trois repères)",
            "a large correction: a direction running backwards or a wrong travel cannot be corrected on one mark; check on a second mark, or use the guided calibration (two or three marks)",
          )
        : undefined;
      let aimed: { pan?: number; tilt?: number; error?: string } | undefined;
      if (apply) {
        // Measuring only reads the rendered position. Applying writes the patch and may reposition the head.
        assertStandbyIfRequired(standby, requireStandby);
        show.venue.fixtures.put({ ...f, orientation: { yaw: 0, invertPan: false, invertTilt: false, swapPanTilt: false, ...f.orientation, panOffset: result.panOffset, tiltOffset: result.tiltOffset } });
        if (result.afterDeg <= KEPT_DEG) {
          // the held position already points at the mark with the new offsets: kept as it is. Aimed again, the rounded
          // offsets could put the solution a hair past a stop or the travel's edge, and the other one is half a turn away
          show.setPosition([fixture], held);
          aimed = { pan: held.pan, tilt: held.tilt };
        } else {
          // aimed again from where it is held: the solution it is on, not the one closest to the centre (a half turn);
          // without the stops and a little past the travel's edge (the output bounds it), for the same reason
          // `aimed` says what the output sends: the solution bounded by the stops (unchanged by the write), as Venue.writePosition bounds it
          const [again] = show.aim([fixture], target, held, { ignoreStops: true, slack: KEPT_SLACK });
          const sent = again?.pan !== undefined && again.tilt !== undefined ? boundPosition({ panMax: r.panMax, tiltMax: r.tiltMax, limits: r.patch.orientation?.limits }, { pan: again.pan, tilt: again.tilt }) : undefined;
          aimed = again && { ...(sent ? { pan: sent.pan, tilt: sent.tilt } : {}), ...(again.error ? { error: again.error } : {}) };
        }
      }
      return { fixture, target, applied: apply, manual, ...result, ...(advice ? { advice } : {}), ...(aimed ? { aimed } : {}), ...(beyondStops ? { note: BEYOND_STOPS_NOTE } : {}) };
    },
  });
}
