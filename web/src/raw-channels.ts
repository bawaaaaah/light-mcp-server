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
const NEUTRAL = /\b(open|ouvert|ouverte|neutral|neutre|none|no (gobo|prism|function|effect|macro|frost|pattern)|off|white|blanc|sans|aucun|aucune)\b/i;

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

/** The key two targets share when they are one column: the channel's name and its functions. */
function keyOf(all: readonly FixtureInfo[], t: RawTarget): string {
  const c = channelOf(all, t);
  return c ? `${c.name.trim().toLowerCase()}|${(c.ranges ?? []).map((r) => `${r.min}-${r.max}-${r.name}`).join(",")}` : `#${t.offset}`;
}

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

/** The grid's columns for the targets of a look, in the order of their first target. */
export function columnsOf(targets: readonly RawTarget[], all: readonly FixtureInfo[], channelWord: string): RawColumn[] {
  const columns = new Map<string, RawColumn>();
  targets.forEach((t, index) => {
    const key = keyOf(all, t);
    const channel = channelOf(all, t);
    const column = columns.get(key) ?? { key, at: [], ...(channel ? { channel } : {}), fixtures: [], name: channel?.name ?? `${channelWord} ${t.offset + 1}` };
    column.at.push(index);
    column.fixtures.push(all.find((f) => f.id === t.fixture)?.name ?? t.fixture);
    columns.set(key, column);
  });
  return [...columns.values()];
}

/**
 * The targets a channel picked by name gives on the fixtures ticked: on each fixture that has it, the first channel of
 * that name. `names`: the distinct names offered, in the order of the first fixture to have them, with how many fixtures
 * of the selection have each.
 */
export function channelsByName(all: readonly FixtureInfo[], picked: readonly string[]): { name: string; fixtures: number }[] {
  const out = new Map<string, { name: string; fixtures: number }>();
  for (const id of picked) {
    const seen = new Set<string>();
    for (const c of all.find((f) => f.id === id)?.channels ?? []) {
      const key = c.name.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = out.get(key) ?? { name: c.name, fixtures: 0 };
      entry.fixtures++;
      out.set(key, entry);
    }
  }
  return [...out.values()];
}

/** The targets of the channel called `name` on each ticked fixture that has it. */
export function targetsNamed(all: readonly FixtureInfo[], picked: readonly string[], name: string): { target: RawTarget; channel: ChannelInfo }[] {
  const key = name.trim().toLowerCase();
  return picked.flatMap((id) => {
    const channel = all.find((f) => f.id === id)?.channels.find((c) => c.name.trim().toLowerCase() === key);
    return channel ? [{ target: { fixture: id, offset: channel.offset }, channel }] : [];
  });
}
