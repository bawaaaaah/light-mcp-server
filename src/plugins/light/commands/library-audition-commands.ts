/** Consent and target selection for the optional, single-output audition. The caller installs
 * this adapter only with the same audition lease, guarded engine and current route. */
import { isDependencyEdit } from "../venue/mode-dependencies.js";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import type { AuditionPlan, DmxAudition } from "../engine/dmx-audition.js";
import type { DmxEngine, RestorationResult } from "../engine/dmx-engine.js";
import { ruleApplies } from "../rules/rules.js";
import { isPhysicalModeObservation } from "../venue/physical-mode.js";
import { plainColour } from "../venue/heads.js";
import type { QxfAuditionSource } from "../venue/qxf-edit.js";
import { capabilityKind, describesMachine, type FixtureDefinition } from "../venue/qxf-import.js";
import { zoneOf } from "../venue/stage.js";
import type { ResolvedFixture } from "../venue/venue.js";
import { changesAny, type Domain } from "./domains.js";
import { auditionSelection, previewAudition } from "./library-edit-audition.js";
import type { LibraryServices } from "./library-commands.js";
import { ANSWERING_ORIGINS, CommandError, type CommandContext, type CommandRegistry } from "./registry.js";

const source = z.object({ kind: z.literal("library"), action: z.literal("edit"), id: z.string().min(1) }).strict();
const selection = auditionSelection.extend({
  source, version: z.string().min(1), value: z.number().int().min(0).max(255), fixture: z.string().min(1),
}).strict();
export type PhysicalAuditionSelection = z.infer<typeof selection>;
export interface PhysicalAuditionReview {
  token: string; validForMs: number; durationMs: number;
  fixture: string; name: string; mode: string; channel: string; offset: number;
  universe: number; address: number; requested: number; value: number;
}
export interface PhysicalAuditionStop { stopped: boolean; restoration: RestorationResult | "not-active" }

export const AUDITION_RIGHTS = ["show:write", "dashboards:view", "commands:dmx"] as const;
export interface AuditionAuthorization {
  /** Opaque, nonrecycled authenticated session identity; never a credential. */
  readonly id: string;
  /** Safe integer increased synchronously on every change to this session’s effective grants,
   * role or validity, including revocation followed immediately by regrant. Never reuse a revision. */
  readonly authorizationRevision: number;
}

export interface PhysicalAuditionServices {
  trial: DmxAudition;
  engine: DmxEngine;
  /** No I/O. Return only the currently running, eligible unicast destination's opaque generation. */
  routeFor(universe: number): string | undefined;
  /** Resolve the request's trusted session and verify its current grants and lifetime, including
   * at frame time. Never use display names or credentials supplied in command arguments. */
  sessionFor(ctx: CommandContext, required: typeof AUDITION_RIGHTS): AuditionAuthorization | undefined;
}

const reasons = {
  session: ["Une session authentifiée avec les droits d’édition, de lecture et de console DMX est requise.", "An authenticated session with editor, output read and DMX console access is required."],
  channel: ["Ce mode ne contient pas exclusivement des canaux de lumière continue pris en charge.", "This mode is not exclusively supported continuous light channels."],
  output: ["La route Art-Net unicast active du projecteur est indisponible.", "The fixture’s active unicast Art-Net route is unavailable."],
  patch: ["La définition, le patch ou la présence du projecteur a changé.", "The fixture definition, patch or presence changed."],
  collision: ["L’adresse peut appartenir à un autre appareil installé.", "Another installed fixture may use this address."],
  blackout: ["Le blackout est actif.", "Blackout is active."],
  park: ["La console force un canal de cet appareil.", "A channel of this fixture is parked."],
  control: ["Une commande du show, un fader ou une couleur manuelle pilote déjà cet appareil.", "Show playback, a fader or a manual colour already controls this fixture."],
  rule: ["Une règle temporelle, propre à cet opérateur ou incompatible avec la dose s’applique.", "A timed, caller-specific or incompatible output rule applies."],
} as const;
function refuse(reason: keyof typeof reasons): never {
  throw new CommandError(reason === "session" ? "forbidden" : "failed", say(reasons[reason][0], reasons[reason][1]), { reason });
}

type SavedSource = QxfAuditionSource & { definition: FixtureDefinition };
type ReadSource = (a: PhysicalAuditionSelection) => SavedSource;
const lightLabel = (name: string) => name.trim().toLowerCase().replace(/[ _-]?\d+$/, "");
const intensityLabels = ["intensity", "dimmer", "master dimmer"];
const additive = ["red", "green", "blue", "white", "amber"];

/** Check the source declarations as well as the resolved emitter: a QXF preset can otherwise
 * mask a contradictory group, colour or capability. One mixed slot disqualifies the mode. */
function continuousMode(fx: ResolvedFixture, saved: SavedSource, modeId: string): boolean {
  if (!/^(color changer|colour changer|dimmer|led bar)$/i.test(fx.def.type) || saved.aliasModes.has(fx.mode.name) ||
      [fx.patch.model, fx.def.model, fx.patch.mode, fx.mode.name].some(name => /laser|strob|flash/i.test(name)) ||
      describesMachine(`${fx.patch.model} ${fx.def.model}`, fx.def.channels)) return false;
  // An RGB-only mode does not establish that a device explicitly declaring a strobe is an ordinary light.
  const strobePreset = (preset?: string) => !!preset && (/strob/i.test(preset) || capabilityKind({ name: "", preset }) === "strobe");
  if (saved.draft.channels.some(ch => strobePreset(ch.preset) || ch.capabilities.some(c => strobePreset(c.preset)))) return false;
  const mode = saved.draft.modes.find(m => m.id === modeId);
  const declarations = new Map(saved.draft.channels.map(ch => [ch.id, ch]));
  return !!mode && mode.channels.every((slot, offset) => {
    const src = declarations.get(slot.channel);
    const ch = src && fx.def.channels.get(src.name);
    if (!src || !ch || src.name !== fx.mode.channels[offset] || slot.actsOn || src.byte === 1 || ch.fine || ch.tags.length ||
        (src.group && src.group !== "Intensity") || !(src.preset || src.group)) return false;
    const colour = plainColour(ch);
    const labels = colour ? [colour] : intensityLabels;
    if (!labels.includes(lightLabel(ch.name)) || src.colour && src.colour.toLowerCase() !== colour) return false;
    const matchesPreset = (preset: string) => colour ? preset === "Intensity" + colour[0]!.toUpperCase() + colour.slice(1) :
      preset === "IntensityDimmer" || preset === "IntensityMasterDimmer";
    if (src.preset && !matchesPreset(src.preset)) return false;
    if (src.capabilities.some(c => c.image) || ch.capabilities.length > 1) return false;
    const cap = ch.capabilities[0];
    if (cap && (cap.min !== 0 || cap.max !== 255 || cap.tags.length || cap.hz || cap.color || cap.color2 ||
        (cap.preset && !matchesPreset(cap.preset)) || !(labels.includes(lightLabel(cap.name)) || /^0\s*[-–]\s*100\s*%$/.test(cap.name)))) return false;
    if (colour) return additive.includes(colour) && [...fx.heads.values()].some(components => components[colour] === offset);
    return ch.attribute === "intensity" && fx.dimmers.includes(offset);
  });
}

export function registerPhysicalAudition(reg: CommandRegistry, s: LibraryServices, physical: PhysicalAuditionServices, readSource: ReadSource): void {
  const { runtime } = s;
  const { venue } = runtime;
  const { trial, engine } = physical;
  let owner: { session: string; id: string } | undefined;
  const actor = (ctx: CommandContext) => {
    const session = physical.sessionFor(ctx, AUDITION_RIGHTS);
    if (!session || !session.id || !Number.isSafeInteger(session.authorizationRevision) || session.authorizationRevision < 0) return refuse("session");
    return { key: JSON.stringify([session.id, ctx.origin, ctx.role]), revision: session.authorizationRevision };
  };

  function review(a: PhysicalAuditionSelection, ctx: CommandContext, session: ReturnType<typeof actor>) {
    const saved = readSource(a);
    const preview = previewAudition({ runtime, engine }, { ...a, draft: saved.draft }, saved);
    const target = preview.target;
    if (target.status !== "matched") {
      if (target.status === "unavailable") throw new CommandError("failed", target.message, { reason: target.reason });
      return refuse("patch");
    }
    const fx = venue.resolve(a.fixture);
    if ("error" in fx || !continuousMode(fx, saved, a.mode)) return refuse("channel");
    const channel = fx.def.channels.get(preview.channel)!;
    const read = (checkStatic: boolean): AuditionPlan => {
      runtime.store.assertAvailable();
      venue.store.assertAvailable();
      const current = actor(ctx);
      if (current.key !== session.key || current.revision !== session.revision) return refuse("session");
      if (engine.isBlackout()) return refuse("blackout");
      const route = physical.routeFor(target.universe);
      if (!route || !engine.frames) return refuse("output");
      if (venue.absent.has(a.fixture) || venue.resolve(a.fixture) !== fx || fx.def !== saved.definition ||
          fx.patch.address + preview.offset !== target.address || fx.patch.universe !== target.universe) return refuse("patch");
      if (venue.patchRanges().some(f => f.id !== a.fixture && f.universe === target.universe && f.address <= target.address &&
          (f.unknown || target.address < f.address + f.channels))) return refuse("collision");
      const parks = engine.parked(target.universe);
      if (fx.mode.channels.some((_, i) => parks[fx.patch.address + i] !== undefined)) return refuse("park");
      const factor = runtime.auditionLightFactor(a.fixture);
      if (factor === undefined || runtime.resetting(a.fixture)) return refuse("control");
      const zone = zoneOf(fx.patch, runtime.zones.list())?.id;
      const applies = (rule: ReturnType<typeof runtime.rulesInForce>[number]) => ruleApplies(rule, fx, channel, () => zone);
      const rules = runtime.rulesInForce().filter(applies);
      if (runtime.callerRules(ctx).some(applies) || rules.some(r => r.hold || r.steadySeconds || r.onViolation !== "clamp")) return refuse("rule");
      // This independent light source goes through the covering DCAs and the actual grand
      // master. Even on RGB fixtures with a physical dimmer its candidate is conservatively dosed.
      const value = Math.round(a.value * factor);
      // A locked bound runs again after console overlays. Neither pass may quantize light above
      // its dosed byte, even if another rule currently masks a positive minimum or allowed value.
      if (rules.some(r => (r.min ?? 0) > value || r.values?.some(v => v > value))) return refuse("rule");
      if (checkStatic && runtime.simulateChannel(fx, preview.offset, value, engine.output.get(target.universe)).staticValue > value) return refuse("rule");
      const { physicalModeSignature: _observation, ...patch } = fx.patch;
      const revision = JSON.stringify([session.revision, engine.safetyRevision, venue.definitionRevision, a.source.id, a.version, a.mode, a.slot, a.range, a.value, runtime.store.root, venue.store.root, patch, rules, factor, zone]);
      return { fixture: a.fixture, universe: target.universe, channel: target.address, route, value, revision };
    };
    return { preview, target, read };
  }

  const prefix = "library.edit.audition.";
  const base = { right: "commands:dmx", origins: ANSWERING_ORIGINS };
  reg.register({
    ...base, profiles: ["setup"], name: prefix + "prepare", title: "Vérifier un essai DMX", titleEn: "Review a DMX audition",
    description: "Review one saved private fixture channel for a one-second unicast audition. Returns single-use consent for this authenticated session.",
    readOnly: true, schema: selection,
    run(a, ctx): PhysicalAuditionReview {
      const session = actor(ctx);
      reg.assertExclusiveCommand();
      let output: Omit<PhysicalAuditionReview, "token" | "durationMs" | "validForMs"> | undefined;
      const result = trial.prepare(session.key, () => {
        const { preview, target, read } = review(a, ctx, session);
        const plan = read(true);
        output = { fixture: a.fixture, name: target.name, mode: preview.mode, channel: preview.channel, offset: preview.offset,
          universe: target.universe, address: target.address, requested: a.value, value: plan.value };
        return plan;
      });
      if (!output) return refuse("patch");
      owner = undefined;
      return { ...result, ...output };
    },
  });
  reg.register({
    ...base, profiles: ["setup"], name: prefix + "start", title: "Confirmer l’essai DMX", titleEn: "Confirm the DMX audition",
    description: "Confirm the exact reviewed target and value for at most one second. The normal show supplies the return frame.",
    hints: "O", changes: ["output"], schema: selection.extend({ token: z.uuid(), confirm: z.literal(true) }), eventArgs: a => ({ fixture: a.fixture }),
    run(a, ctx) {
      const session = actor(ctx);
      reg.assertExclusiveCommand();
      let eligible: (() => boolean) | undefined;
      const result = trial.start(session.key, a.token, a.confirm, () => {
        const { read } = review(a, ctx, session);
        const plan = read(true);
        eligible = () => {
          const now = read(false);
          return now.route === plan.route && now.value === plan.value && now.revision === plan.revision;
        };
        return plan;
      }, () => eligible?.() === true);
      owner = { session: session.key, id: result.id };
      return result;
    },
  });
  reg.register({
    ...base, profiles: ["setup"], name: prefix + "stop", title: "Arrêter l’essai DMX", titleEn: "Stop the DMX audition",
    description: "End the identified audition owned by this session and await the guarded return.",
    hints: "IO", changes: ["output"], schema: z.object({ id: z.uuid() }).strict(), eventArgs: () => ({}),
    async run({ id }, ctx): Promise<PhysicalAuditionStop> {
      const session = actor(ctx);
      if (owner?.session !== session.key || owner.id !== id || !trial.stop(id)) return { stopped: false, restoration: "not-active" };
      owner = undefined;
      return { stopped: true, restoration: await engine.cancelAndRestore() };
    },
  });
  // A changed setting and its immediate reversal still invalidate the previous consent.
  runtime.store.onChange(() => trial.cancel());
  venue.store.onChange(e => {
    if (!isPhysicalModeObservation(e) && !isDependencyEdit(e)) trial.cancel();
  });
  runtime.onAuditionInvalidated = () => trial.cancel();
  const invalidate = (name: string, changes: readonly Domain[] | undefined): void => {
    if (name !== "venue.fixture.mode.confirm" && name !== "venue.fixture.dependencies.put" && !name.startsWith(prefix) && changesAny(changes, [
      "machine", "output", "patch", "groups", "rules", "playback", "motion", "definitions",
      "faders", "colours", "settings", "show", "zones", "canvases", "looks", "targets",
    ])) trial.cancel();
  };
  reg.onBeforeChange = invalidate;
  reg.onCommand(e => invalidate(e.name, e.changes));
}
