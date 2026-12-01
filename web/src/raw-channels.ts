/**
 * Raw channels of a look, the pure side of the editor (docs/specs/engine-effects-timing.md, « Looks partiels »):
 * the value a channel starts with, its percentage, and the columns of the grid. A column gathers the targets that
 * share one channel name and one set of named functions (the same channel of several fixtures): one value is typed
 * for all of them, while the stored look keeps one target per fixture and offset.
 */
import { rawClassOf, type RawClass } from "../../src/plugins/light/show/partial-look.js";

/** What the editor knows of a channel: venue.fixture.channels. */
export interface ChannelInfo {
  offset: number;
  name: string;
  attribute: string;
  ranges?: readonly { min: number; max: number; name: string }[];
}
export interface FixtureInfo {
  id: string;
  name: string;
  channels: readonly ChannelInfo[];
}
export interface RawTarget {
  fixture: string;
  offset: number;
}

/** A function that leaves the beam as it is: an open wheel slot, no prism, no function, white. */
const NEUTRAL = /\b(open|ouvert|ouverte|neutral|neutre|none|no (gobo|prism|function|effect|macro|frost|pattern)|safe|white|blanc|sans|aucun|aucune)\b/i;

/**
 * The value a raw channel starts with once added (D1 of the partial looks): a dimmer at full; a wheel or a channel
 * cut into functions on its open or neutral one when it has it; otherwise 0. Never the last byte of a gobo wheel,
 * which is often its « shake ».
 */
export function defaultRawValue(channel: Pick<ChannelInfo, "attribute" | "ranges"> | undefined): number {
  if (!channel) return 0;
  if (channel.attribute === "intensity") return 255;
  const neutral = channel.ranges?.find((r) => NEUTRAL.test(r.name));
  return neutral ? neutral.min : 0;
}

/** A DMX byte as a percentage, and back (a level channel is typed in per cent). */
export const toPercent = (byte: number): number => Math.round((byte * 100) / 255);
export const fromPercent = (percent: number): number => Math.max(0, Math.min(255, Math.round((percent * 255) / 100)));

const channelOf = (all: readonly FixtureInfo[], t: RawTarget): ChannelInfo | undefined => all.find((f) => f.id === t.fixture)?.channels.find((c) => c.offset === t.offset);

/** The class of each target of a look, read from the definitions (a fixture without one: a machine channel). */
export const rawClassOfTarget = (all: readonly FixtureInfo[]) => (t: RawTarget): RawClass => rawClassOf(channelOf(all, t)?.attribute);

const normalizedName = (name: string): string => name.trim().toLowerCase();
export const numberedChannelName = (channel: ChannelInfo): string => `${channel.offset + 1}. ${channel.name}`;

function homonymsOf(fixtures: readonly FixtureInfo[]): Set<string> {
  const homonyms = new Set<string>();
  for (const fixture of fixtures) {
    const seen = new Set<string>();
    for (const channel of fixture.channels) {
      const key = normalizedName(channel.name);
      if (seen.has(key)) homonyms.add(key);
      seen.add(key);
    }
  }
  return homonyms;
}

const choiceName = (channel: ChannelInfo, homonyms: ReadonlySet<string>): string =>
  homonyms.has(normalizedName(channel.name)) ? numberedChannelName(channel) : channel.name;

export interface RawColumn {
  key: string;
  /** The indices of its targets in the look's `targets`. */
  at: number[];
  /** The first target's channel: its functions and its class decide how the column is typed. */
  channel?: ChannelInfo;
  /** The fixtures' names, in the order of the targets. */
  fixtures: string[];
  /** The channel's name (or « channel n » without a definition). */
  name: string;
}

/** What makes two targets the same channel for a column: its name (and number when homonyms), class and functions. */
function baseKeyOf(t: RawTarget, channel: ChannelInfo | undefined, homonyms: ReadonlySet<string>): string {
  return channel ? JSON.stringify([normalizedName(channel.name), homonyms.has(normalizedName(channel.name)) ? t.offset : null, channel.attribute, channel.ranges ?? []]) : `#${t.offset}`;
}

/** What names a target in a split set: its fixture and offset, which no other fixture's homonyms can change. */
export const targetId = (t: RawTarget): string => `${t.fixture}:${t.offset}`;

/**
 * The targets of the channels whose fixtures hold different values at some step (by `targetId`): read when the look is
 * opened, or when targets are added, to give them one column each. Never recomputed while typing: two values meeting by
 * chance must not merge their columns. Ids, not column keys: a key changes with the fixtures present (the homonyms of a
 * fixture added later), an id does not.
 */
export function splitKeysOf(targets: readonly RawTarget[], all: readonly FixtureInfo[], steps: readonly (readonly number[])[]): Set<string> {
  const homonyms = homonymsOf(all.filter((f) => targets.some((t) => t.fixture === f.id)));
  const seen = new Map<string, number[]>();
  targets.forEach((t, index) => {
    const key = baseKeyOf(t, channelOf(all, t), homonyms);
    seen.set(key, [...(seen.get(key) ?? []), index]);
  });
  const out = new Set<string>();
  for (const at of seen.values()) if (steps.some((row) => at.some((i) => row[i] !== row[at[0]!]))) for (const i of at) out.add(targetId(targets[i]!));
  return out;
}

/**
 * The grid's columns for the targets of a look, in the order of their first target. Targets of one channel share a column
 * (one value for all of them) unless `split` says otherwise: `true` for every channel, or the set of target ids
 * (splitKeysOf) that stay one column each. Nothing here reads the values: a column never merges or splits by itself.
 */
export function columnsOf(targets: readonly RawTarget[], all: readonly FixtureInfo[], channelWord: string, split: boolean | ReadonlySet<string> = false): RawColumn[] {
  const columns = new Map<string, RawColumn>();
  const fixtures = new Set(targets.map((t) => t.fixture));
  const homonyms = homonymsOf(all.filter((f) => fixtures.has(f.id)));
  targets.forEach((t, index) => {
    const channel = channelOf(all, t);
    const name = channel ? choiceName(channel, homonyms) : `${channelWord} ${t.offset + 1}`;
    const base = baseKeyOf(t, channel, homonyms);
    const key = split === true || (split !== false && split.has(targetId(t))) ? JSON.stringify([base, index]) : base;
    const column = columns.get(key) ?? { key, at: [], ...(channel ? { channel } : {}), fixtures: [], name };
    column.at.push(index);
    column.fixtures.push(all.find((f) => f.id === t.fixture)?.name ?? t.fixture);
    columns.set(key, column);
  });
  return [...columns.values()];
}

/** Common channel names across fixtures; homonyms are distinguished by their numbered offsets. */
export function channelsByName(all: readonly FixtureInfo[], picked: readonly string[]): { name: string; fixtures: number }[] {
  const selected = picked.flatMap((id) => all.filter((f) => f.id === id));
  const homonyms = homonymsOf(selected);
  const out = new Map<string, { name: string; fixtures: number }>();
  for (const fixture of selected) {
    for (const channel of fixture.channels) {
      const name = choiceName(channel, homonyms);
      const key = normalizedName(name);
      const entry = out.get(key) ?? { name, fixtures: 0 };
      entry.fixtures++;
      out.set(key, entry);
    }
  }
  return [...out.values()];
}

/** The targets of the chosen channel on each selected fixture. */
export function targetsNamed(all: readonly FixtureInfo[], picked: readonly string[], name: string): { target: RawTarget; channel: ChannelInfo }[] {
  const selected = picked.flatMap((id) => all.filter((f) => f.id === id));
  const homonyms = homonymsOf(selected);
  const key = normalizedName(name);
  return selected.flatMap(({ id, channels }) => {
    const channel = channels.find((c) => normalizedName(choiceName(c, homonyms)) === key);
    return channel ? [{ target: { fixture: id, offset: channel.offset }, channel }] : [];
  });
}

/** The channels that shape the beam (gobo, prism, zoom, focus, frost, iris), a gobo look's own. */
const OPTICS = /\b(gobo|prism|prisme|zoom|focus|frost|iris|optic)/i;

/** The choices with the optics first, each group in its own order: a gobo look starts from the beam, not from pan and tilt. */
export function opticsFirst<T extends { name: string }>(choices: readonly T[]): T[] {
  return [...choices.filter((c) => OPTICS.test(c.name)), ...choices.filter((c) => !OPTICS.test(c.name))];
}
