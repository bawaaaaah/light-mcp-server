import { z } from "zod";
import { say } from "../../../core/lang.js";
import { slotValue } from "../venue/color-wheel.js";
import { validateQxfDraft, type QxfDraft, type QxfModeDraft } from "../venue/qxf-edit.js";
import { UNIVERSE_SLOTS } from "../venue/patch-check.js";
import type { FixtureDefinition } from "../venue/qxf-import.js";
import type { ResolvedFixture } from "../venue/venue.js";
import type { LibraryServices } from "./library-commands.js";
import { CommandError } from "./registry.js";

export const auditionSelection = z.object({
  mode: z.string().min(1), slot: z.string().min(1), range: z.string().min(1).optional(),
  value: z.number().int().min(0).max(255).optional(), fixture: z.string().min(1).optional(),
});
type Request = z.infer<typeof auditionSelection> & { draft: QxfDraft };
type Source = { definition: FixtureDefinition; draft: QxfDraft };

const reasons = {
  missing: ["Appareil inconnu dans le patch.", "Unknown patched fixture."],
  absent: ["Appareil absent du show.", "Fixture absent from the show."],
  definition: ["Cet appareil utilise une autre définition.", "This fixture uses a different definition."],
  mode: ["Le mode du brouillon ne correspond pas au mode patché.", "The draft mode does not match the patched mode."],
  slot: ["Ce canal ou son affectation a changé dans le brouillon.", "The channel or its assignment changed in the draft."],
  output: ["Ce canal dépasse la sortie configurée.", "This channel is outside the configured output."],
  shared: ["Cette adresse DMX appartient à plusieurs appareils installés.", "Multiple installed fixtures share this DMX address."],
} as const;
type Reason = keyof typeof reasons;
type Target = { status: "unselected" } | { status: "unavailable"; reason: Reason; message: string } | {
  status: "matched"; fixture: string; name: string; mode: string; universe: number; address: number;
  observed?: number; parked?: number; blackout: boolean; staticValue: number; clamps: { rule: string; from: number; to: number }[];
};
export interface AuditionPreview {
  mode: string; channel: string; offset: number; min: number; max: number; value: number; range?: string;
  fixtures: { id: string; name: string }[]; target: Target; limits: "static-only";
}

/** A coarse/fine selection includes the slot it acts on and the companions acting on it. */
function bindings(draft: QxfDraft, mode: QxfModeDraft, id: string): string {
  const slot = mode.channels.find(row => row.id === id);
  return JSON.stringify(mode.channels.flatMap((row, offset) => {
    if (row.id !== id && row.id !== slot?.actsOn && row.actsOn !== id) return [];
    const channel = draft.channels.find(c => c.id === row.channel);
    return [[offset, row.id, row.channel, row.actsOn, channel?.name, channel?.group, channel?.byte, channel?.preset, channel?.colour]];
  }));
}

export function previewAudition(s: Pick<LibraryServices, "runtime" | "engine">, a: Request, source?: Source): AuditionPreview {
  const mode = a.draft.modes.find(row => row.id === a.mode);
  const offset = mode?.channels.findIndex(row => row.id === a.slot) ?? -1;
  const slot = mode?.channels[offset];
  const channel = slot && a.draft.channels.find(row => row.id === slot.channel);
  if (!mode || !slot || !channel) throw new CommandError("invalid", say("Mode ou canal du brouillon introuvable.", "Unknown draft mode or slot."));
  if (a.draft.modes.some(row => row !== mode && (row.id === mode.id || row.name === mode.name))) {
    throw new CommandError("invalid", say("Mode du brouillon ambigu.", "Ambiguous draft mode."));
  }
  // Validate the selected mode's wiring and the selected channel's ranges. An untouched legacy
  // overlap on another channel cannot make this read ambiguous. Saving still validates edits in full.
  const assigned = new Set(mode.channels.map(row => row.channel));
  const selectedChannels = a.draft.channels.filter(row => assigned.has(row.id) || row.name === channel.name);
  validateQxfDraft({ ...a.draft, modes: [mode], channels: selectedChannels.map(row => row.id === channel.id ? row : { ...row, capabilities: [] }) });
  const range = channel.capabilities.find(row => row.id === a.range);
  if (a.range && !range) throw new CommandError("invalid", say("Plage introuvable sur ce canal.", "Unknown range on this channel."));
  const { min, max } = range ?? { min: 0, max: 255 };
  const value = a.value ?? slotValue({ min, max });
  if (value < min || value > max) throw new CommandError("invalid", say(`Valeur hors de la plage ${min}–${max}.`, `Value outside the selected range ${min}–${max}.`));

  const original = source?.draft;
  const originalMode = original?.modes.find(row => row.id === mode.id);
  const originalSlot = originalMode?.channels[offset];
  const originalChannel = original?.channels.find(row => row.id === slot.channel);
  const compatible = original && originalMode && originalSlot?.id === slot.id
    && bindings(original, originalMode, slot.id) === bindings(a.draft, mode, slot.id);
  const venue = s.runtime.venue;
  const output = s.engine.output;
  const fixtures: AuditionPreview["fixtures"] = [];
  let target: Target = { status: "unselected" };

  function match(id: string): ResolvedFixture | Reason {
    const f = venue.fixtures.get(id);
    if (!f) return "missing";
    if (venue.absent.has(id)) return "absent";
    if (!source || original?.manufacturer !== a.draft.manufacturer || original.model !== a.draft.model) return "definition";
    const r = venue.resolve(id);
    if ("error" in r || r.def !== source.definition) return "definition";
    if (originalMode?.name !== r.mode.name) return "mode";
    if (!compatible || !originalChannel || r.mode.channels[offset] !== originalChannel.name) return "slot";
    const address = f.address + offset;
    if (f.universe > output.count || address > UNIVERSE_SLOTS) return "output";
    return r;
  }

  if (source && originalMode && compatible) {
    for (const f of venue.installed()) {
      if (typeof match(f.id) !== "string") fixtures.push({ id: f.id, name: f.name });
    }
  }
  if (a.fixture) {
    const matched = match(a.fixture);
    let reason: Reason | undefined;
    if (typeof matched === "string") reason = matched;
    else {
      const f = matched.patch;
      const address = f.address + offset;
      const shared = venue.patchRanges().some(row => row.id !== f.id && row.universe === f.universe && row.address <= address && address < row.address + row.channels);
      if (shared) reason = "shared";
      else {
        const buffer = output.get(f.universe);
        const parked = s.engine.parked(f.universe)[address];
        const { staticValue, clamps } = s.runtime.simulateChannel(matched, offset, value, buffer);
        target = {
          status: "matched", fixture: f.id, name: f.name, mode: matched.mode.name, universe: f.universe, address,
          ...(s.engine.frames > 0 && { observed: buffer[address - 1] }), ...(parked !== undefined && { parked }), blackout: s.engine.isBlackout(),
          staticValue, clamps: clamps.map(({ rule, from, to }) => ({ rule, from, to })),
        };
      }
    }
    if (reason) target = { status: "unavailable", reason, message: say(reasons[reason][0], reasons[reason][1]) };
  }
  return { mode: mode.name, channel: channel.name, offset, min, max, value, ...(range && { range: range.name }), fixtures, target, limits: "static-only" };
}
