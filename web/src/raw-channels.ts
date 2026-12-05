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
  /** The channel that carries the fixture's light, designated by the server (venue.fixture.channels, show/doses.ts). */
  dimmer?: boolean;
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

/**
 * The channel that is a fixture's dimmer: the one the server designates (`dimmer`, by the rule of the frame: the master
 * dimmer, else its coarse intensity channels), whatever its name (« Dimmer », « Dimmer 1 », « Gradateur »). With several
 * designated there is no telling which one: the fixture has no dimmer function (it stays reachable by its channels' names).
 */
export function dimmerOf(fixture: FixtureInfo): ChannelInfo | undefined {
  const designated = fixture.channels.filter((c) => c.dimmer);
  return designated.length === 1 ? designated[0] : undefined;
}

/** The ticked fixtures that have intensity channels but no single dimmer to take: the template cannot choose for them. */
export function unclearDimmers(all: readonly FixtureInfo[], picked: readonly string[]): { id: string; name: string }[] {
  return picked.flatMap((id) => {
    const fixture = all.find((f) => f.id === id);
    return fixture && !dimmerOf(fixture) && fixture.channels.some((c) => c.dimmer) ? [{ id, name: fixture.name }] : [];
  });
}

/** The choice that stands for the dimmer of every ticked fixture, whatever each model calls it. */
export const DIMMER_FUNCTION = "function:intensity";

/** Whether a target's channel is the dimmer function of its fixture (a name given twice keeps its own number-keyed column). */
const isDimmerFunction = (channel: ChannelInfo, homonyms: ReadonlySet<string>, fixture?: FixtureInfo): boolean =>
  !homonyms.has(normalizedName(channel.name)) && fixture !== undefined && dimmerOf(fixture) === channel;

/**
 * What makes two targets the same channel for a column: its name (and number when homonyms), class and functions. The
 * dimmer of a fixture is the one function under every name (« Dimmer », « Dimmer 1 »): the same column.
 */
function baseKeyOf(t: RawTarget, channel: ChannelInfo | undefined, homonyms: ReadonlySet<string>, fixture?: FixtureInfo): string {
  if (!channel) return `#${t.offset}`;
  const twin = homonyms.has(normalizedName(channel.name)); // a name given twice is told apart by its number, as before
  const isDimmer = isDimmerFunction(channel, homonyms, fixture);
  return JSON.stringify([isDimmer ? DIMMER_FUNCTION : normalizedName(channel.name), twin ? t.offset : null, channel.attribute, channel.ranges ?? []]);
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
    const key = baseKeyOf(t, channelOf(all, t), homonyms, all.find((f) => f.id === t.fixture));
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
export function columnsOf(targets: readonly RawTarget[], all: readonly FixtureInfo[], channelWord: string, split: boolean | ReadonlySet<string> = false, dimmerWord: string): RawColumn[] {
  const columns = new Map<string, RawColumn>();
  const names = new Map<string, Set<string>>();
  const dimmers = new Set<string>(); // the columns that gather dimmers
  const fixtures = new Set(targets.map((t) => t.fixture));
  const homonyms = homonymsOf(all.filter((f) => fixtures.has(f.id)));
  targets.forEach((t, index) => {
    const channel = channelOf(all, t);
    const name = channel ? choiceName(channel, homonyms) : `${channelWord} ${t.offset + 1}`;
    const fixture = all.find((f) => f.id === t.fixture);
    const base = baseKeyOf(t, channel, homonyms, fixture);
    const key = split === true || (split !== false && split.has(targetId(t))) ? JSON.stringify([base, index]) : base;
    const column = columns.get(key) ?? { key, at: [], ...(channel ? { channel } : {}), fixtures: [], name };
    column.at.push(index);
    column.fixtures.push(all.find((f) => f.id === t.fixture)?.name ?? t.fixture);
    columns.set(key, column);
    names.set(key, (names.get(key) ?? new Set()).add(name));
    if (channel && isDimmerFunction(channel, homonyms, fixture)) dimmers.add(key);
  });
  // one dimmer under two model names (« Dimmer », « Dimmer 1 »): the column is named by the function; any other column
  // keeps its name, whatever the case it was written in
  for (const key of dimmers) if (names.get(key)!.size > 1) columns.get(key)!.name = dimmerWord;
  return [...columns.values()];
}

export interface NameChoice {
  /** What the choice is picked by: the channel's name, or DIMMER_FUNCTION. */
  name: string;
  fixtures: number;
  /** The dimmer function: the names the ticked fixtures give it. */
  dimmerNames?: string[];
}

/**
 * Common channel names across fixtures; homonyms are distinguished by their numbered offsets. When the ticked fixtures
 * call their dimmer differently (« Dimmer », « Dimmer 1 »), the dimmer function comes first: one choice for all of them.
 */
export function channelsByName(all: readonly FixtureInfo[], picked: readonly string[]): NameChoice[] {
  const selected = picked.flatMap((id) => all.filter((f) => f.id === id));
  const homonyms = homonymsOf(selected);
  const out = new Map<string, NameChoice>();
  for (const fixture of selected) {
    for (const channel of fixture.channels) {
      const name = choiceName(channel, homonyms);
      const key = normalizedName(name);
      const entry = out.get(key) ?? { name, fixtures: 0 };
      entry.fixtures++;
      out.set(key, entry);
    }
  }
  const dimmers = selected.flatMap((f) => dimmerOf(f) ?? []);
  const dimmerNames = [...new Set(dimmers.map((c) => c.name.trim()))];
  const function_ = dimmerNames.length > 1 ? [{ name: DIMMER_FUNCTION, fixtures: dimmers.length, dimmerNames }] : [];
  return [...function_, ...out.values()];
}

/** The fixtures a choice leaves out, each with the dimmer it has under another name when the choice is a dimmer. */
export function missingFor(all: readonly FixtureInfo[], picked: readonly string[], name: string): { id: string; name: string; alike?: string }[] {
  const has = new Set(targetsNamed(all, picked, name).map(({ target }) => target.fixture));
  const dimmerChoice = name === DIMMER_FUNCTION || targetsNamed(all, picked, name).some(({ channel }) => channel.attribute === "intensity");
  return picked.flatMap((id) => {
    const fixture = all.find((f) => f.id === id);
    if (!fixture || has.has(id)) return [];
    const alike = dimmerChoice ? dimmerOf(fixture)?.name : undefined;
    return [{ id, name: fixture.name, ...(alike ? { alike } : {}) }];
  });
}

/** The targets of the chosen channel on each selected fixture. */
export function targetsNamed(all: readonly FixtureInfo[], picked: readonly string[], name: string): { target: RawTarget; channel: ChannelInfo }[] {
  const selected = picked.flatMap((id) => all.filter((f) => f.id === id));
  if (name === DIMMER_FUNCTION) return selected.flatMap((f) => { const channel = dimmerOf(f); return channel ? [{ target: { fixture: f.id, offset: channel.offset }, channel }] : []; });
  const homonyms = homonymsOf(selected);
  const key = normalizedName(name);
  return selected.flatMap(({ id, channels }) => {
    const channel = channels.find((c) => normalizedName(choiceName(c, homonyms)) === key);
    return channel ? [{ target: { fixture: id, offset: channel.offset }, channel }] : [];
  });
}

/** The channels that shape the beam (gobo, prism, zoom, focus, frost, iris), a gobo look's own. */
const OPTICS = /\b(gobo|prism|zoom|focus|frost|iris|optic)/i;

/** The choices with the optics first, each group in its own order: a gobo look starts from the beam, not from pan and tilt. */
export function opticsFirst<T extends { name: string }>(choices: readonly T[]): T[] {
  return [...choices.filter((c) => OPTICS.test(c.name)), ...choices.filter((c) => !OPTICS.test(c.name))];
}
