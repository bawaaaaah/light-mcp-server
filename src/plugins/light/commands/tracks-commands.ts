/**
 * Fadeable tracks (T5, docs/specs/engine-effects-timing.md, « Pistes fondables »; venue/tracks.ts): which channels of a
 * fixture follow the transitions and which ones jump. The list is set per model and overridden per fixture (the
 * `tracks` part of the overrides, venue/overrides.ts); it applies only where the fixture enables its tracks.
 */
import { z } from "zod";
import { publishTrackSwitches } from "./tracks-publication.js";
import { correctionTargetSchema, withCorrectionTarget } from "./definition-corrections.js";
import { CommandError, type CommandRegistry } from "./registry.js";
import type { ShowRuntime } from "../show/runtime.js";
import type { ResolvedFixture } from "../venue/venue.js";
import type { TrackOverrides } from "../venue/overrides.js";
import { trackChannels, trackNamesProblem, tracksOf } from "../venue/tracks.js";
import { say } from "../../../core/lang.js";

const Scope = z.enum(["model", "fixture"]).describe("model: every fixture of its manufacturer and model follows the list; fixture: this one only, over its model's");

export function registerTracksCommands(reg: CommandRegistry, show: ShowRuntime, dataRoot: string): void {
  const venue = show.venue;
  // through the venue's aliases: a merged model's corrections are its target's (T20b)
  const keyOf = (f: { manufacturer: string; model: string }) => venue.modelKeyOf(f);
  const resolved = (fixtureId: string): ResolvedFixture => {
    if (!venue.fixtures.get(fixtureId)) throw new Error(say(`fixture inconnue : ${fixtureId}`, `unknown fixture: ${fixtureId}`));
    const r = venue.resolve(fixtureId);
    if ("error" in r) throw new Error(r.error);
    return r;
  };
  /** The patched fixtures of a fixture's model (itself alone for a model without a key), and those whose tracks are enabled. */
  const siblings = (f: { id: string; manufacturer: string; model: string }) => {
    const key = keyOf(f);
    const all = key ? venue.fixtures.list().filter((x) => keyOf(x) === key) : [venue.fixtures.get(f.id)!];
    return { ids: all.map((x) => x.id), enabled: all.filter((x) => x.overrides?.tracks?.enabled).map((x) => x.id) };
  };
  /** What a fixture's tracks are: the switch, each channel ticked or not and where the list comes from, and what the motion layer reads. */
  const view = (fixtureId: string) => {
    const r = resolved(fixtureId);
    const f = r.patch;
    const key = keyOf(f);
    const own = f.overrides?.tracks;
    const model = key ? venue.models.get(key)?.overrides.tracks : undefined;
    // the merged part (venue/overrides.ts mergeOverrides): the fixture's switch, its list or its model's
    const merged = venue.overridesOf(f).tracks;
    const enabled = merged?.enabled === true;
    const fade = merged?.fade;
    const applies = own?.fade ? ("fixture" as const) : model?.fade ? ("model" as const) : ("none" as const);
    const ticked = new Set(fade ?? []);
    // the colour channels a channel fader drives here: unticked, they go dark as a look fades (composeTracks, `lit`)
    const onFader = new Set(show.faders.list().flatMap((x) => x.channels.filter((c) => c.fixture === f.id).map((c) => c.offset)));
    return {
      fixture: { id: f.id, name: f.name, manufacturer: f.manufacturer, model: f.model, mode: f.mode },
      enabled,
      applies,
      channels: trackChannels(r).map((c) => ({ name: c.name, attribute: c.attribute, kind: c.kind, fade: ticked.has(c.name), ...(c.kind === "colour" && onFader.has(c.offset) ? { fader: true as const } : {}) })),
      own: own?.fade ?? null,
      model: { fade: model?.fade ?? null, ...siblings(f) },
      motion: enabled ? (tracksOf(r.def, r.mode, { enabled: true, ...(fade ? { fade } : {}) })?.motion ?? {}) : null,
    };
  };
  /** Refuses a name the definition does not have, or a fine channel (it follows its coarse one). */
  const checkNames = (r: ResolvedFixture, names: readonly string[]) => {
    const problem = trackNamesProblem(r.def, names);
    if (problem) throw new Error(problem);
  };

  reg.register({
    name: "venue.tracks.get",
    title: "Pistes d'une fixture",
    titleEn: "Fixture tracks",
    description:
      "A fixture's fadeable tracks (docs/specs/engine-effects-timing.md, « Pistes fondables »): enabled (on the fixture only: off, the engine works as it always did), each channel of its mode a user ticks (fine channels follow their coarse one and are left out) with its kind (dimmer, colour, position, wheel, other), whether it follows the transitions (fade; the others jump, with unchecked raw machine channels following the last launch at mid-fade when it comes in with a fade, a look leaving keeps it to the end of its exit fade, even over a playing look launched before it; fader: true on a colour channel a channel fader drives — while the fixture's dimmer fades and one of its colours does not, that colour goes dark when a look comes in and is back when the last one is gone: tick every colour) and where the list comes from (applies: fixture, model or none), the fixture's own list and its model's (with the patched fixtures sharing the model, ids, and those of them whose tracks are enabled), and motion: per axis, what the motion layer reads (glide or cut at a change of owner, null while disabled). The colour wheel of a lamp always changes slot as venue.wheel.put says (at mid-fade or through black).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({ correctionTarget: correctionTargetSchema.optional(), fixture: z.string() }),
    run: ({ fixture, correctionTarget }) => withCorrectionTarget(show, correctionTarget, [fixture], "tracks", true, () => view(fixture)),
  });
  reg.register({
    name: "venue.tracks.put",
    title: "Régler les pistes",
    titleEn: "Set the tracks",
    hints: "I",
    changes: ["patch"],
    description:
      "Sets fadeable tracks. scope fixture (default): on each fixture given, enabled switches its tracks on or off, and fade (channel names, as venue.tracks.get gives them) replaces its own list (null: back to its model's). scope model: fade sets the list of the model of the fixtures given (all of one model), which every fixture of that model without a list of its own follows; enabled is refused there (a fixture enables its own tracks). Nothing ticked means every channel jumps. Returns the first fixture's tracks.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ correctionTarget: correctionTargetSchema.optional(), fixtures: z.array(z.string()).min(1), scope: Scope.default("fixture"), enabled: z.boolean().optional(), fade: z.array(z.string().min(1)).max(128).nullable().optional() }),
    run: ({ fixtures, scope, enabled, fade, correctionTarget }) => withCorrectionTarget(show, correctionTarget, fixtures, "tracks", false, () => {
      const all = fixtures.map(resolved);
      if (correctionTarget && fixtures.length > 1) {
        const key = keyOf(all[0]!.patch);
        if (scope !== "fixture" || enabled === undefined || fade !== undefined || !key ||
            new Set(fixtures).size !== fixtures.length || all.some(({ patch }) => keyOf(patch) !== key)) {
          throw new CommandError("invalid", say("En groupe, seule l’activation des pistes d’appareils du même modèle peut être modifiée.",
            "Only the track enable switches of fixtures of the same model can be changed together."));
        }
        publishTrackSwitches(dataRoot, show, all.map(({ patch }) => patch), enabled);
        return { updated: fixtures, ...view(fixtures[0]!) };
      }
      if (fade) for (const r of all) checkNames(r, fade);
      if (scope === "model") {
        if (enabled !== undefined) throw new Error(say("les pistes s'activent sur l'appareil, pas sur le modèle (portée fixture)", "tracks are enabled on a fixture, not on its model (scope fixture)"));
        if (fade === undefined) throw new Error(say("rien à régler : donner la liste `fade` du modèle (ou venue.tracks.clear)", "nothing to set: give the model's `fade` list (or venue.tracks.clear)"));
        const keys = new Set(all.map((r) => keyOf(r.patch) ?? r.patch.id));
        if (keys.size > 1) throw new Error(say("ces appareils ne sont pas tous du même modèle", "these fixtures are not all of one model"));
        const first = all[0]!.patch;
        const current = keyOf(first) ? venue.models.get(keyOf(first)!)?.overrides.tracks : undefined;
        const { fade: _old, ...rest } = current ?? {};
        const next: TrackOverrides = { ...rest, ...(fade ? { fade: [...new Set(fade)] } : {}) };
        venue.putOverridePart(first.id, "model", "tracks", Object.keys(next).length ? next : undefined, Boolean(correctionTarget));
      } else {
        if (enabled === undefined && fade === undefined) throw new Error(say("rien à régler : donner `enabled` ou `fade`", "nothing to set: give `enabled` or `fade`"));
        for (const r of all) {
          const { enabled: wasOn, fade: hadFade } = r.patch.overrides?.tracks ?? {};
          const on = enabled ?? wasOn;
          const list = fade === null ? undefined : fade ? [...new Set(fade)] : hadFade;
          const next: TrackOverrides = { ...(on ? { enabled: true } : {}), ...(list ? { fade: list } : {}) };
          venue.putOverridePart(r.patch.id, "fixture", "tracks", Object.keys(next).length ? next : undefined, Boolean(correctionTarget));
        }
      }
      return { updated: fixtures, ...view(fixtures[0]!) };
    }),
  });
  reg.register({
    name: "venue.tracks.clear",
    title: "Revenir à la liste du modèle",
    titleEn: "Back to the model's tracks",
    hints: "DI",
    changes: ["patch"],
    description:
      "Removes a list of fadeable tracks. scope fixture (default): the fixture's own list goes (it follows its model's again; its tracks stay enabled or not). scope model: the model's list goes (its fixtures without a list of their own have nothing ticked: every channel jumps).",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ correctionTarget: correctionTargetSchema.optional(), fixture: z.string(), scope: Scope.default("fixture") }),
    run: ({ fixture, scope, correctionTarget }) => withCorrectionTarget(show, correctionTarget, [fixture], "tracks", false, () => {
      const r = resolved(fixture);
      if (scope === "model") venue.putOverridePart(fixture, "model", "tracks", undefined, Boolean(correctionTarget));
      else venue.putOverridePart(fixture, "fixture", "tracks", r.patch.overrides?.tracks?.enabled ? { enabled: true } : undefined, Boolean(correctionTarget));
      return view(fixture);
    }),
  });
}
