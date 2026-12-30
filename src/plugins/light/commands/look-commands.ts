/**
 * Looks: list, read, write (checked against their canvas), techniques, preview, delete, go and stop.
 * Part of the show commands (show-commands.ts registers them all, with the scope they share: show-command-scope.ts).
 */
import { z } from "zod";
import { TechniqueSchema } from "../engine/techniques.js";
import { displayHex } from "../engine/display.js";
import { CommandError, type CommandContext } from "./registry.js";
import { flashProfile, MAX_FLASHES_PER_SECOND } from "../show/flashes.js";
import { canvasCellTargets, type Canvas } from "../venue/venue.js";
import { fixturesOffCanvas } from "../show/fixture-colour.js";
import { LOOK_FRAMES_GAP_MS, LookFramesWindowSchema, readLookFrame, windowTimes } from "../show/look-frames.js";
import { checkRawSteps, colorStepSyncIssue, LookSchema, PaletteSchema, type Look } from "../show/model.js";
import { partialSummary, rawClassOf, writesSummary, type RawClass } from "../show/partial-look.js";
import { subLookExclusiveWriteIssue, subLookIssueMessage, subLookWriteIssue } from "../show/sub-looks.js";
import { chainWriteIssue } from "../show/look-chain.js";
import { chainIssueMessage } from "../show/look-chain-messages.js";
import { swatchOf } from "../show/swatch.js";
import { folderOf, isReservedFolder, withFolder } from "../show/folders.js";
import { INTENTION_REFS_HELP } from "../knowledge/intentions.js";
import { say } from "../../../core/lang.js";
import type { ShowCommandScope } from "./show-command-scope.js";

/** What the look commands lend the canvas and folder commands. */
export interface LookCommands {
  /** A look checked against its canvas, raw channels and rules before it is written (look.put, a canvas put that adapts it). */
  checkLook: (look: Look, canvas?: Canvas) => Look;
  /** Whether two tag lists are the same, in order. */
  sameTags: (a: string[], b: string[]) => boolean;
}

const restoredSubLookLinks = Symbol("restoredSubLookLinks");
type LookRestoreContext = CommandContext & { [restoredSubLookLinks]?: ReadonlySet<string> };

/** The looks a look names: its sub-looks and the one it hands over to. */
export const lookReferences = (look: Look): string[] => [...(look.subLooks ?? []).map((link) => link.look), ...(look.then ? [look.then.look] : [])];

/**
 * The deleted looks that `looks` name, and those they name in turn, whose last copy the history still holds: what a
 * restore proposes to put back with them.
 */
export function restorableLooks(store: ShowCommandScope["show"]["looks"], looks: readonly Look[]): { id: string; name: string; stamp: string }[] {
  const gone = new Map(store.deleted().map((entry) => [entry.id, entry]));
  const found = new Map<string, { id: string; name: string; stamp: string }>();
  const queue = looks.flatMap(lookReferences);
  for (const id of queue) {
    const entry = gone.get(id);
    if (!entry || found.has(id)) continue;
    found.set(id, { id, name: entry.name ?? id, stamp: entry.stamp });
    const last = store.version(id, entry.stamp) as Look | undefined;
    if (last) queue.push(...lookReferences(last));
  }
  return Array.from(found.values());
}

/** Only a server-side restore or take-back may bring back a look with links to looks deleted since. */
export function lookRestoreContext(ctx: CommandContext, missing: ReadonlySet<string>): LookRestoreContext {
  return { ...ctx, [restoredSubLookLinks]: missing };
}

export function registerLookCommands(common: ShowCommandScope): LookCommands {
  const { reg, show, migrateTags, ambiguousTags, venue, idSchema, removable, deletable, checkChannels } = common;
  // ---- palettes & looks
  reg.register({ name: "palette.list", title: "Palettes", titleEn: "Palettes", description: "Colour palettes of the show.", right: "dashboards:view", readOnly: true, profiles: ["design"], schema: z.object({}), run: () => show.palettes.list() });
  reg.register({ name: "palette.put", title: "Palette", titleEn: "Palette", hints: "DI", changes: ["looks"], description: "Creates or updates a palette (used by reference: every look using it follows).", right: "show:write", profiles: ["design"], schema: z.object({ palette: PaletteSchema }), run: ({ palette }) => show.palettes.put(palette) });
  const swatch = (l: Parameters<typeof show.resolvedTechnique>[0]) => {
    try {
      return swatchOf(show.resolvedTechnique(l));
    } catch {
      return undefined; // a palette gone: no colour to show
    }
  };
  /** The class of a raw channel, read from its fixture's definition (a fixture without one: a machine channel). */
  const rawClass = (t: { fixture: string; offset: number }): RawClass => {
    const r = venue.resolve(t.fixture);
    const name = "error" in r ? undefined : r.mode.channels[t.offset];
    return rawClassOf(name && !("error" in r) ? r.def.channels.get(name)?.attribute : undefined);
  };
  /** The name of a raw channel in its fixture's mode (a fixture without a definition: « canal n »). */
  const channelName = (t: { fixture: string; offset: number }): string => {
    const r = venue.resolve(t.fixture);
    return ("error" in r ? undefined : r.mode.channels[t.offset]) ?? say(`canal ${t.offset + 1}`, `channel ${t.offset + 1}`);
  };
  /** `lighting`: who lights what now, read once per command (look.list asks it for every look). */
  const live = (look: Look, lighting = show.lightingIndex(rawClass)) => {
    const heldBy = show.heldBy(look.id);
    const warning = heldBy.length > 1 ? show.collision(look.id) : undefined;
    const partial = partialSummary(look, rawClass);
    const writes = partial ? writesSummary(look.channels?.targets ?? [], { fixture: (id) => venue.fixtures.get(id)?.name ?? id, channel: channelName }) : [];
    return { active: show.isActive(look.id), ...(!show.isActive(look.id) && show.isPlayingFor(look.id) ? { standsFor: true } : {}), swatch: swatch(look), ...(partial ? { partialKind: partial.kind, lights: partial.lights, lit: partial.lights || show.litByOthers(look, lighting), ...(writes.length ? { writes } : {}) } : {}), ...(heldBy.length ? { heldBy } : {}), ...(warning ? { warnings: [warning] } : {}) };
  };
  reg.register({
    name: "look.list",
    title: "Looks",
    titleEn: "Looks",
    description: "Looks of the show (technique, canvas, palette, timing, flags, sub-looks), whether they play, their active parents (heldBy, latest last) and collision warnings, and the colour that sums each up (swatch, for its button). A look with no colour technique that writes raw channels or a move is partial: `partialKind` (gobo, dimmer, move, partial) for its badge, and `lights` (it writes a dimmer or a colour: alone, a look without it lights nothing), and `writes` (what it writes, « Lyre A · Gobo Wheel », for its row), and `lit` (its fixtures are lit now: it lights by itself, or another look playing paints them or writes their dimmer or a colour; false: launched alone it leaves them dark). Brief by default: what only editing needs (technique parameters and steps, raw channels, move details, sub-look settings, notes) is left out, since an imported show's exact steps weigh about a megabyte; look.get gives one look whole, brief: false every look whole.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design", "live"],
    schema: z.object({ brief: z.boolean().default(true) }),
    run: ({ brief }) => {
      const lighting = show.lightingIndex(rawClass); // once for every look
      return show.looks.list().map((l) => {
        const extra = live(l, lighting);
        if (!brief) return { ...l, ...extra };
        const { technique, channels: _c, move, subLooks, notes: _n, ...rest } = l;
        // partial: look.put refuses it, so a list → edit → put round trip cannot drop the steps or raw channels
        return { ...rest, technique: { kind: technique.kind }, ...(move ? { move: { shape: move.shape, ...(move.enabled === false ? { enabled: false } : {}) } } : {}), ...(subLooks ? { subLooks: subLooks.map((link) => link.look) } : {}), ...extra, partial: true };
      });
    },
  });
  reg.register({
    name: "look.get",
    title: "Look",
    titleEn: "Look",
    description: "One look whole (technique with its parameters and steps, raw channels, move, notes), whether it plays, its active parents (heldBy, latest last), collision warnings, and its swatch.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design"],
    schema: idSchema,
    run: ({ id: i }) => {
      const l = show.looks.get(i);
      if (!l) throw new Error(say(`look inconnu : ${i}`, `unknown look: ${i}`));
      return { ...l, ...live(l) };
    },
  });
  const sameTags = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);
  /**
   * The checks a look passes before it is stored: look.put, and every look a folder command rewrites
   * (all checked before the first write). Its folder tag comes back normalised (segments trimmed, no
   * empty one), so a folder typed « Foo » with a trailing space is the folder « Foo ».
   */
  const checkLook = (look: Look, canvas: Canvas | undefined = venue.canvases.get(look.canvas), restoreMissing?: ReadonlySet<string>): Look => {
    if (!canvas) throw new Error(say(`canevas inconnu : ${look.canvas}`, `unknown canvas: ${look.canvas}`));
    // « jamais coupé » (noCut): only techniques that never switch a cell off
    if (look.noCut && show.stepsOf(look, canvas).some((step) => step.some((c) => c !== null && Object.values(c).every((v) => !v)))) {
      throw new Error(say(`« ${look.name} » est marqué « jamais coupé » mais sa technique éteint des cellules (pas noirs, masques sans plancher, flash…)`, `“${look.name}” is marked “never cut” but its technique turns cells off (black steps, masks without a floor, flash…)`));
    }
    if (look.channels) {
      checkChannels(look.channels.targets);
      checkRawSteps(look.channels);
    }
    if (look.fixtureColour && Object.keys(look.fixtureColour).length) {
      // a colour choice per fixture (« off », « others ») needs a colour technique, and names fixtures of its canvas (one
      // the stored look named already, off the canvas since a canvas edit, stays editable: it is ignored when played)
      if (look.technique.kind === "aucune") throw new CommandError("invalid", say("couleur par appareil : ce look n'a pas de technique de couleur (« aucune »)", "colour per fixture: this look has no colour technique (“aucune”)"));
      const before = show.looks.get(look.id)?.fixtureColour ?? {};
      const off = fixturesOffCanvas(look, canvasCellTargets(canvas)).filter((f) => !Object.hasOwn(before, f));
      if (off.length) throw new CommandError("invalid", say(`couleur par appareil : ${off.join(", ")} hors du canevas « ${canvas.name} »`, `colour per fixture: ${off.join(", ")} not on canvas “${canvas.name}”`));
    }
    const syncIssue = colorStepSyncIssue(look);
    if (syncIssue) throw new CommandError("invalid", syncIssue);
    const stored = show.looks.get(look.id);
    if (look.subLooks?.length || stored?.subLooks?.length || !stored) {
      const graph = new Map(show.looks.list().map((item) => [item.id, item]));
      const issue = subLookWriteIssue(graph, look, restoreMissing) ?? subLookExclusiveWriteIssue(graph, show.groups.list(), look);
      if (issue) throw new CommandError("invalid", subLookIssueMessage(issue), issue);
    }
    // a hand-over to another look (T59): it names a look that exists, not itself, and counts a move it has
    const chainIssue = chainWriteIssue((id) => show.looks.get(id) !== undefined || restoreMissing?.has(id) === true, look, stored);
    if (chainIssue) throw new CommandError("invalid", chainIssueMessage(chainIssue), chainIssue);
    // a move following a target (T24) names one that exists; a look already following a target deleted since (with
    // force) stays editable, « Vérifier le show » says it
    const at = look.move?.at?.target;
    if (at !== undefined && !show.targets.get(at) && at !== stored?.move?.at?.target) throw new Error(say(`cible inconnue : ${at}`, `unknown target: ${at}`));
    // a named position (T32): known, and not with a target (one centre)
    const named = look.move?.at?.position;
    if (named !== undefined && at !== undefined) throw new Error(say("mouvement : une cible ou une position nommée, pas les deux", "move: a target or a named position, not both"));
    if (named !== undefined && !show.positionPresets.get(named) && named !== stored?.move?.at?.position) throw new Error(say(`position nommée inconnue : ${named}`, `unknown named position: ${named}`));
    // a zone or a path (T28): one base at most, and what they name exists (one already named by the stored look, deleted
    // since with force, stays editable: « Vérifier le show » says it)
    const base = look.move?.at;
    if (base && [base.target, base.position, base.zone, base.path].filter((v) => v !== undefined).length > 1)
      throw new Error(say("mouvement : une seule base parmi cible, position nommée, zone et parcours", "move: one base only among target, named position, zone and path"));
    if (base?.height !== undefined && base.zone === undefined) throw new Error(say("mouvement : la hauteur ne vaut que pour une zone", "move: the height applies to a zone only"));
    const storedAt = stored?.move?.at;
    const zoneKnown = (id: string, before: readonly (string | undefined)[]) => show.zones.get(id) !== undefined || before.includes(id);
    if (base?.zone !== undefined && !zoneKnown(base.zone, [storedAt?.zone])) throw new Error(say(`zone inconnue : ${base.zone}`, `unknown zone: ${base.zone}`));
    if (base?.path) {
      const before = storedAt?.path?.stops ?? [];
      base.path.stops.forEach((s, i) => {
        const stopAt = say(`parcours, arrêt ${i + 1}`, `path, stop ${i + 1}`);
        if (s.zone !== undefined && !zoneKnown(s.zone, before.map((b) => b.zone))) throw new Error(`${stopAt} : ${say(`zone inconnue : ${s.zone}`, `unknown zone: ${s.zone}`)}`);
        if (s.position !== undefined && !show.positionPresets.get(s.position) && !before.some((b) => b.position === s.position)) throw new Error(`${stopAt} : ${say(`position nommée inconnue : ${s.position}`, `unknown named position: ${s.position}`)}`);
        if (s.target !== undefined && !show.targets.get(s.target) && !before.some((b) => b.target === s.target)) throw new Error(`${stopAt} : ${say(`cible inconnue : ${s.target}`, `unknown target: ${s.target}`)}`);
        for (const id of Object.keys(s.axes?.fixtures ?? {})) {
          const alreadyUsed = before.some((stop) => Object.hasOwn(stop.axes?.fixtures ?? {}, id));
          if (!alreadyUsed && !venue.fixtures.get(id)) throw new Error(`${stopAt} : ${say(`projecteur inconnu : ${id}`, `unknown fixture: ${id}`)}`);
        }
      });
    }
    const folder = folderOf(look.tags);
    // only a move *into* a reserved name is refused: a look an older show already filed there stays editable
    if (folder !== undefined && isReservedFolder(folder) && folder !== (stored ? folderOf(stored.tags) : undefined)) throw new Error(say("« Sans dossier » désigne déjà les looks rangés nulle part : choisir un autre nom de dossier", "“No folder” already names the looks filed nowhere: choose another folder name"));
    const tags = folder === undefined ? look.tags : withFolder(look.tags, folder);
    // no choice at all is no field: a look that names none is stored as it was before the choices existed
    const { fixtureColour, ...withoutChoices } = look;
    const normal = fixtureColour && !Object.keys(fixtureColour).length ? withoutChoices : look;
    return sameTags(tags, normal.tags) ? normal : { ...normal, tags };
  };
  reg.register({
    name: "look.put",
    title: "Look",
    titleEn: "Look",
    hints: "I",
    changes: ["looks"],
    description: "Creates or updates a look: technique (plat, damier, palette (random: each block draws its colour at random), creux, masques, masques-colores, respiration, orage, flamme, flash, onde = waveform with phase spread/blocks/wings/shuffle, pas, aucune = no colour), canvas, palette, optional autoWhite (move the shared RGB level to the white emitter on RGBW heads unless the colour specifies +wNN), optional raw channels (machines, lamps: targets fixture+offset and DMX values per step, stepped with the look; syncColorSteps: true requires one row per authored colour step, false uses a simple loop, absent follows colours for matching counts), optional dimmerAlone (what a raw dimmer does on a fixture no look gives a colour: white = lights it at its level, white on a lamp, the default when absent; dark = stays off until another look paints the fixture or writes its colour channels or colour wheel), optional fixtureColour {fixtureId: off|others} for fixtures of its canvas (needs a colour technique): off = the fixture is off in this look whatever the technique paints: every dimmer at 0 besides black colours, its shutter closed when the definition names a closed value, a colour wheel left where it is; weighing as a black colour of this look under the show's merge (last launched covers; highest: black darkens nothing), no colour for a dimmer look staying dark, and this look's raw dimmer and colour channels on it are dropped (a function above a capped colour channel stays); a fixture deleted from the patch leaves the choices; an empty choice is stored as no field; others = this look leaves its colour to the other looks, as a fixture out of the look, and its raw colour channels on it are dropped; absent = the look's colour, timing (every beats|seconds, attack 0 claque..1 respire, order), optional move for moving heads (shape fixe|cercle|huit|pan|tilt|tapis|aleatoire = a new point drawn in the box every cycle, center, size, every, spread, wings, reverse, shuffle = phases in a shuffled order, fan, group, fade = {beats: n} or {seconds: n} glide to this move, 0 = cut, absent = the show's moveFade; at = {target: id} centres the move on a target's point, aimed head by head, engaged or not (target.list; an unknown target is refused), or at = {position: id} on a named position read at render (position.preset.list; a position readjusted moves the look): its pan/tilt on the heads it covers, the look's other heads left to the layer below, or its point aimed head by head (an unknown position, or both target and position, is refused), or at = {zone: id, height?} on an aiming zone (stage.zone.list), aimed head by head (« one button per zone »), or at = {path: {stops: [{zone|point {x,y,z}|position|target|axes {common?: {pan,tilt}, fixtures?: {fixtureId: {pan,tilt}}}, height? (zone only), weight?}] 1..32, order loop|pingpong|random|weighted, syncColorSteps: true uses the same clock and played index as the authored colour steps (one stop per step), travel 0..1 = part of each step spent moving (default 0.5), heads ensemble|decales (each head one stop behind)|chacune (random: each head its own draw)}} = the heads go from stop to stop, one stop per `every`, gliding in pan/tilt (shape stays fixe; one base only among target, position, zone, path; axes use logical pan/tilt from 0 to 1, fixture values override common; unknown stop references refused; the reply's warnings say stops out of reach, X/Y positions clipped to useful stops, trips too fast for a speed rule and trips crossing a no-aim zone, where the head goes dark); enabled: false = « Ne pas bouger les lyres », holds the heads where they are while it is the top look). Its ambiance:<intention> tags: a name one intention only answers to is stored as its id; one several answer to stays a name and is returned in ambiguous. " + INTENTION_REFS_HELP,
    right: "show:write",
    profiles: ["design"],
    // a look from the brief list (partial) is refused before anything else: saved, it would lose its steps or raw channels
    schema: z.object({
      look: z.preprocess(
        (v, ctx) => {
          if (v && typeof v === "object" && (v as { partial?: unknown }).partial === true) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: say("look partiel (liste résumée, sans ses pas ni ses canaux) : le lire entier avec look.get avant de le modifier", "partial look (brief list, without its steps or channels): read it whole with look.get before changing it") });
            return z.NEVER;
          }
          return v;
        },
        LookSchema,
      ),
    }),
    run: ({ look }, ctx: LookRestoreContext) => {
      const saved = show.looks.put(checkLook(migrateTags ? { ...look, tags: migrateTags(look.tags) } : look, undefined, ctx[restoredSubLookLinks]));
      // an ambiance: tag several intentions answer to stays a name (T15b): said, with which one it goes to
      const ambiguous = ambiguousTags?.(saved.tags) ?? [];
      // a path or a zone (T28) said ahead: stops out of reach, X/Y positions clipped to useful stops, trips too fast for a speed rule, a no-aim zone aimed at or
      // crossed — not for a look that does not move its heads (« Ne pas bouger les lyres »), as « Vérifier le show »
      const warnings = saved.move?.enabled === false ? [] : (show.pathReport(saved)?.warnings.map((w) => w.message) ?? []);
      return ambiguous.length || warnings.length ? { ...saved, ...(ambiguous.length ? { ambiguous } : {}), ...(warnings.length ? { warnings } : {}) } : saved;
    },
  });
  reg.register({
    name: "look.techniques",
    title: "Techniques",
    titleEn: "Techniques",
    description: "Every technique kind with the JSON schema of its parameters (for editors).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design"],
    schema: z.object({}),
    run: () => TechniqueSchema.options.map((o) => ({ kind: o.shape.kind.value, schema: z.toJSONSchema(o, { io: "input", reused: "inline", unrepresentable: "any" }) })),
  });

  reg.register({
    name: "look.preview",
    title: "Aperçu d'un look",
    titleEn: "Look preview",
    description: "Steps a look (saved or not) generates on its canvas (and, for a look with a move, `heads`: the moving heads its move places — none for an empty or unknown group —; following a named position that is a point, `unreachable`: those of them that cannot aim at it now, with why): one display colour per cell (\"#rrggbb\", null = untouched), with the canvas shape. `flashes`: `perLoop` is the worst cell's dark-to-lit changes over one cycle of the steps in the order they are played (0 when the look fades or holds still; a cell a step leaves untouched counts as dark, as a preview draws it), `period` the number of steps of that cycle (more than the steps for ping-pong; 2 for a random or weighted order, which can put a flash every two steps), `windows[w]` the most flashes in `w` steps in a row of it (w = 0..period), `max` the photosensitive limit in flashes per second (WCAG 2.3.1): a client counts the flashes of the worst second as `perLoop × whole cycles + windows[rest]` over the steps that start in one second (`ceil(1 / seconds per step)`). A fading attack still counts a change out of an untouched cell, which a preview cuts. A look whose move has `at.path` (stops) or `at.zone` (T28) also gets `path`: `stops` (each stop named, and resolved head by head: pan/tilt or why the head cannot go there; `gone`: the last name of a zone, position or target deleted since) and `warnings` (stops out of reach, X/Y positions clipped to useful stops, trips too fast for a speed rule, a no-aim zone aimed at or crossed; none with move.enabled false). A path without stops is refused. Nothing is played.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design"],
    schema: z.object({ look: LookSchema }),
    run: ({ look }) => {
      const canvas = venue.canvases.get(look.canvas);
      if (!canvas) throw new Error(say(`canevas inconnu : ${look.canvas}`, `unknown canvas: ${look.canvas}`));
      // a cell whose fixtures all have a colour choice shows it: black when turned off, untouched when left to the others
      const steps = show.shownStepsOf(look);
      // the moving heads its move places (T32, the look editor's coverage of a named position): none for an unknown group
      let heads: string[] | undefined;
      if (look.move) {
        try {
          heads = show.movedBy(look);
        } catch {
          heads = [];
        }
      }
      // following a point (T32): the heads that cannot aim at it, said by the editor rather than found on stage
      const named = look.move?.at?.position;
      const unreachable =
        heads && named && show.positionPresets.get(named)?.point
          ? heads.flatMap((h) => {
              const at = show.presetPosition(named, h);
              return "error" in at ? [{ fixture: h, error: at.error }] : [];
            })
          : [];
      // a path (T28): its stops resolved head by head, and its warnings (shown in the editor before saving)
      const path = show.pathReport(look);
      return { ...(heads ? { heads } : {}), ...(unreachable.length ? { unreachable } : {}), ...(path ? { path: { stops: path.stops, warnings: look.move?.enabled === false ? [] : path.warnings } } : {}), cells: canvas.cells, topology: canvas.topology, columns: canvas.columns, steps: steps.map((step) => step.map((c) => (c ? displayHex(c) : null))), flashes: { ...flashProfile(steps, look.timing.attack, look.timing.order, true), max: MAX_FLASHES_PER_SECOND } };
    },
  });
  // look.frames runs the frame code on the engine's thread: one call at a time, never back to back
  let framesFreeAt = 0;
  reg.register({
    name: "look.frames",
    title: "Images d'un look",
    titleEn: "Look frames",
    description:
      "What a look (saved or not) shows fixture by fixture, frame by frame, as if launched now, without playing it (the look editor's « Visualiser »): frames every `window.step` seconds from `window.from` to `from + span` seconds after the launch (at most 41), computed by the show's own frame code. `mode`: `alone` (default, « Seul »): the look alone and at full (grand master, DCAs and channel faders at full, the show's groups, other looks, manual colours and positions, engaged targets and the motion lock left out; heads glide from their rest positions); `live` (« Avec ce qui joue »): over what plays now, as look.go would launch it `window.at` seconds ago (other looks, masters, groups, manual layers, targets, locks, merged as the engine does). Rules and the guard are not applied. Each frame gives, per fixture (alone: the fixtures of the look and its sub-looks; live: all), `colors` (one screen colour per head, dimmer applied), `level`, for a moving head `pan`/`tilt` (0..1 of its travel, inversions undone) and `panDeg`/`tiltDeg`, the projected `gobo`, `strobe`, `untouched` when the look and its sub-looks leave it to the other looks; `step`: the colour step played; `beams`: where each placed fixture's beam goes (as the live stage). `bpm`: the tempo used (send it back in `window.bpm` to keep it). A CPU budget of about 8 ms cuts a window: `partial` true, ask again from the last frame. A call less than 25 ms after the previous one is refused: try again. Nothing is played: no output, no live state changes.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design"],
    schema: z.object({ look: LookSchema, mode: z.enum(["alone", "live"]).default("alone"), window: LookFramesWindowSchema.prefault({}) }),
    run: ({ look, mode, window }) => {
      if (!venue.canvases.get(look.canvas)) throw new Error(say(`canevas inconnu : ${look.canvas}`, `unknown canvas: ${look.canvas}`));
      if (performance.now() < framesFreeAt) throw new CommandError("failed", say("Aperçu occupé : réessayer", "Preview busy: try again"));
      try {
        const zones = show.zones.list();
        const errors = new Set<string>();
        // decoded inside the frame budget: « Seul » reads the fixtures of the look and its sub-looks only
        const { bpm, partial, samples } = show.sampleLook(look, windowTimes(window), {
          mode,
          at: window.at ?? window.from,
          ...(window.bpm === undefined ? {} : { bpm: window.bpm }),
          read: (s, fixtures) => {
            for (const e of s.errors) errors.add(e);
            return readLookFrame(venue, s, zones, mode === "alone" ? fixtures : undefined);
          },
        });
        return { from: window.from, span: window.span, step: window.step, mode, bpm, partial, frames: samples, errors: [...errors] };
      } finally {
        framesFreeAt = performance.now() + LOOK_FRAMES_GAP_MS;
      }
    },
  });
  reg.register({
    name: "look.delete",
    title: "Supprimer un look",
    titleEn: "Delete a look",
    hints: "DI",
    changes: ["looks", "playback"],
    description: "Deletes a look. Refused while something uses it (see show.references), unless force.",
    right: "show:write",
    profiles: ["design"],
    schema: deletable,
    run: ({ id: i, force }) => (removable("look", i, show.looks.get(i)?.name, force), show.drop(i), { deleted: show.looks.delete(i) }),
  });
  reg.register({
    name: "look.go",
    title: "Lancer un look",
    titleEn: "Launch a look",
    hints: "I",
    changes: ["playback", "colours"],
    description:
      "Starts a look and its sub-looks, releases its exclusive peers and pins an already playing sub-look as a direct launch. subLooks lists the descendants started or skipped (id and reason); warnings name conflicting parents and the one controlling tempo and fades. A rule set to reject refuses it when it would bound it; one set to confirm asks first: tell the user which rule and why, and send confirm: true only on their yes.",
    right: "commands:trigger",
    profiles: ["design", "live"],
    schema: z.object({ id: z.string(), confirm: z.boolean().default(false).describe("the user agreed to launch it although a confirm rule bounds it") }),
    run: ({ id: i, confirm }, ctx) => {
      const launched = show.go(i, { origin: ctx.origin, role: ctx.role, safeOnly: ctx.safeLooksOnly, checkRules: true, confirm });
      // a partial look that nothing lights, said once it plays, in `notes` (apart from `warnings`, the sub-look conflicts the
      // lists already show): the interface, an AI client and the editor all read it
      const look = show.looks.get(i);
      const partial = look && partialSummary(look, rawClass);
      const dark = look && partial && !partial.lights && !show.litByOthers(look, show.lightingIndex(rawClass));
      return dark ? { ...launched, notes: [say(`« ${look.name} » n'éclaire pas seul : lancez un look couleur`, `“${look.name}” does not light on its own: launch a colour look`)] } : launched;
    },
  });
  reg.register({ name: "look.stop", title: "Arrêter un look", titleEn: "Stop a look", hints: "I", changes: ["playback"], description: "Stops a look, and the ones that took its place through its hand-overs (« then »).", right: "commands:trigger", profiles: ["design", "live"], schema: idSchema, run: ({ id: i }) => ({ stopped: show.release(i) }) });
  reg.register({ name: "look.stopall", title: "Tout arrêter", titleEn: "Stop everything", hints: "I", changes: ["playback"], description: "Stops every playing look.", right: "commands:trigger", profiles: ["live"], schema: z.object({}), run: () => ({ stopped: show.stopAll() }) });
  return { checkLook, sameTags };
}
