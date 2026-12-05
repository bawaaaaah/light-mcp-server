import type { QxfChannelDraft, QxfDraft, QxfModeDraft, QxfPhysicalDraft } from "../../src/plugins/light/venue/qxf-draft";
import { integerPhysicalFields } from "../../src/plugins/light/venue/qxf-physical-fields";

/** Move one row without changing the identities used by mode slots or heads. */
export function moveDraftRow<T>(items: T[], index: number, step: -1 | 1): T[] {
  const other = index + step;
  if (other < 0 || other >= items.length) return items;
  const next = items.slice();
  [next[index], next[other]] = [next[other]!, next[index]!];
  return next;
}

export function replaceDraftRow<T extends { id: string }>(items: T[], row: T): T[] {
  return items.map((item) => item.id === row.id ? row : item);
}

export function removeModeSlots(mode: QxfModeDraft, removed: ReadonlySet<string>): QxfModeDraft {
  return {
    ...mode,
    channels: mode.channels.filter(({ id }) => !removed.has(id)).map((slot) =>
      slot.actsOn && removed.has(slot.actsOn) ? { ...slot, actsOn: undefined } : slot,
    ),
    heads: mode.heads.map((head) => ({ ...head, channels: head.channels.filter((slot) => !removed.has(slot)) })),
  };
}

export function rangeIssues(channel: QxfChannelDraft): { invalid: boolean; missing: string[] } {
  const ranges = channel.capabilities;
  if (!ranges.length) return { invalid: false, missing: [] };
  const missing: string[] = [];
  const gap = (from: number, to: number) => from === to ? String(from) : `${from}–${to}`;
  let previousEnd = -1;
  for (const { min, max } of ranges.slice().sort((a, b) => a.min - b.min)) {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min <= previousEnd || max < min || max > 255) {
      return { invalid: true, missing: [] };
    }
    if (min > previousEnd + 1) missing.push(gap(previousEnd + 1, min - 1));
    previousEnd = max;
  }
  if (previousEnd < 255) missing.push(gap(previousEnd + 1, 255));
  return { invalid: false, missing };
}

const hexColour = /^#[\da-f]{6}$/i;
export const isSlotColour = (value: string): boolean => hexColour.test(value);

const uniqueNames = (items: readonly { name: string }[]) =>
  new Set(items.map(({ name }) => name.trim())).size === items.length;

const physicalIntegerAxes: ReadonlySet<keyof QxfPhysicalDraft> = new Set(integerPhysicalFields);
/** QLC+ stores these fields in a signed 32-bit integer. */
export const physicalIntegerMax = 2 ** 31 - 1;
export const isPhysicalInteger = (field: keyof QxfPhysicalDraft): boolean => physicalIntegerAxes.has(field);
export const invalidPhysicalValue = (field: keyof QxfPhysicalDraft, value: number): boolean =>
  !Number.isFinite(value) || value < 0 || (isPhysicalInteger(field) && (!Number.isInteger(value) || value > physicalIntegerMax));

function hasInvalidPhysical(fields: QxfPhysicalDraft): boolean {
  return Object.entries(fields).some(([field, value]) => value !== undefined && invalidPhysicalValue(field as keyof QxfPhysicalDraft, value));
}

function invalidBeamAngles(physical: QxfPhysicalDraft, defaults?: QxfPhysicalDraft): boolean {
  const min = physical.beamAngleMin ?? defaults?.beamAngleMin ?? 0;
  const max = physical.beamAngle ?? defaults?.beamAngle ?? 0;
  return max > 0 && min > max;
}

/** Compare the same fields as the codec's structural check, with stable object keys and ordered rows. */
export function sameDraftStructure(left: QxfDraft, right: QxfDraft): boolean {
  if (left.channels === right.channels && left.modes === right.modes && left.physical === right.physical) return true;
  const sourceById = new Map(left.channels.map((channel) => [channel.id, channel]));
  const normalizedChannels = right.channels.map((channel) => {
    const original = sourceById.get(channel.id);
    if (channel === original) return channel;
    const capsById = new Map(original?.capabilities.map((cap) => [cap.id, cap]));
    return { ...channel, capabilities: channel.capabilities.map((cap) => ({
      ...cap, image: effectiveArtwork(capsById.get(cap.id)?.image, cap.image),
    })) };
  });
  const structure = ({ channels, modes, physical }: QxfDraft) => JSON.stringify(
    { channels, modes, physical },
    (key, value: unknown) => {
      if (key === "image" && value === null) return undefined;
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const fields = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(fields).sort().map((field) => [field, fields[field]]));
    },
  );
  return structure(left) === structure({ ...right, channels: normalizedChannels });
}

// Omission keeps the source reference. A null image explicitly detaches it.
function effectiveArtwork(original: string | null | undefined, edited: string | null | undefined): string | undefined {
  return (edited === undefined ? original : edited) ?? undefined;
}

export function draftArtworkChanges(
  original: readonly QxfChannelDraft[],
  edited: readonly QxfChannelDraft[],
): { key: string; channel: string; name: string; reference: string | undefined }[] {
  const artworkRows = (channels: readonly QxfChannelDraft[]) => new Map(channels.flatMap((channel) =>
    channel.capabilities.map((cap) => [JSON.stringify([channel.id, cap.id]), { channel: channel.name, name: cap.name, reference: cap.image }] as const),
  ));
  const before = artworkRows(original);
  const after = artworkRows(edited);
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((key) => {
    const prior = before.get(key);
    const next = after.get(key);
    const reference = next && effectiveArtwork(prior?.reference, next.reference);
    const label = reference ? next : prior;
    if ((prior?.reference ?? undefined) === reference || !label) return [];
    return [{ ...label, key, reference }];
  });
}

export interface EmptyDraftHead { modeId: string; modeName: string; headId: string; number: number }

interface DraftReadiness {
  complete: boolean;
  duplicateChannels: boolean;
  duplicateModes: boolean;
  invalidRanges: QxfChannelDraft[];
  invalidColours: QxfChannelDraft[];
  missingGroups: QxfChannelDraft[];
  invalidBeam: boolean;
  invalidPhysical: boolean;
  emptyHeads: EmptyDraftHead[];
}

export function draftReadiness(draft: QxfDraft): DraftReadiness {
  const complete = Boolean(draft.manufacturer.trim() && draft.model.trim() && draft.type.trim() &&
    draft.channels.length && draft.channels.every((channel) => channel.name.trim()) &&
    draft.modes.length && draft.modes.every((mode) => mode.name.trim() && mode.channels.length));
  const duplicateChannels = !uniqueNames(draft.channels);
  const duplicateModes = !uniqueNames(draft.modes);
  const invalidRanges = draft.channels.filter((channel) => rangeIssues(channel).invalid);
  const invalidColours = draft.channels.filter((channel) => channel.capabilities.some((capability) => capability.color && !isSlotColour(capability.color)));
  const missingGroups = draft.channels.filter((channel) => channel.byte !== undefined && !channel.group?.trim());
  const invalidBeam = invalidBeamAngles(draft.physical) || draft.modes.some((mode) => invalidBeamAngles(mode.physical, draft.physical));
  const invalidPhysical = hasInvalidPhysical(draft.physical) || draft.modes.some((mode) => hasInvalidPhysical(mode.physical));
  const emptyHeads = draft.modes.flatMap((mode) => mode.heads.flatMap((head, index) => head.channels.length ? [] : [
    { modeId: mode.id, modeName: mode.name, headId: head.id, number: index + 1 },
  ]));
  return { complete, duplicateChannels, duplicateModes, invalidRanges, invalidColours, missingGroups, invalidBeam, invalidPhysical, emptyHeads };
}
