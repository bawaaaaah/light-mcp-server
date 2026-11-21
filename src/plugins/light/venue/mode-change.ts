/**
 * Changing a patched fixture's DMX mode (T6, docs/specs/venue-fixtures-stage.md, « Mode DMX d'un
 * appareil »): what moves and what is lost in the objects that name its channels by offset (the raw
 * channels of looks, the channels of channel faders) and its heads by index (canvas targets). They
 * are carried over by channel name (decision T6, question 4).
 *
 * Matching rule, exact: the channel's name at the old offset must be found as it is in the new mode,
 * once in each of the two modes; its new offset is where it is found. A name absent from the new mode,
 * or repeated in either mode (ambiguous), is lost. A head is known by the set of its channels' names.
 *
 * Pure: `from` and `to` are any two layouts (two modes of one definition here; two definitions for
 * T20b), the objects are given and the rewritten ones returned, nothing is written.
 */

/** A mode as the carry-over reads it: its channel names by offset, and its heads (index → channel offsets). */
export interface ModeLayout {
  channels: readonly string[];
  /** Head index → the offsets of its channels; -1 alone: a fixture painted as one. */
  heads: ReadonlyMap<number, readonly number[]>;
}

export type ChannelFate =
  | { kind: "same"; offset: number; name: string }
  | { kind: "moved"; offset: number; to: number; name: string }
  | { kind: "lost"; offset: number; name?: string; why: "absent" | "ambiguous" | "beyond" };

export type HeadFate = { kind: "same" | "moved"; head: number; to: number } | { kind: "lost"; head: number };

export interface Remap {
  channel(offset: number): ChannelFate;
  head(head: number): HeadFate;
  /** A saved canvas target has an identifiable original head and no matching destination. */
  canDropHead?(head: number): boolean;
}

const counts = (names: readonly string[]) => {
  const n = new Map<string, number>();
  for (const x of names) n.set(x, (n.get(x) ?? 0) + 1);
  return n;
};
const headKey = (layout: ModeLayout, offsets: readonly number[]) => JSON.stringify([...new Set(offsets.map((o) => layout.channels[o] ?? ""))].sort());

/** How each offset and head of `from` lands in `to`, by channel name. */
export function remapByName(from: ModeLayout, to: ModeLayout): Remap {
  const inFrom = counts(from.channels);
  const inTo = counts(to.channels);
  const realHeads = (l: ModeLayout) => [...l.heads.keys()].filter((h) => h >= 0);
  const toHeads = new Map<string, number[]>();
  for (const h of realHeads(to)) {
    if (!to.heads.get(h)!.length) continue;
    const k = headKey(to, to.heads.get(h)!);
    toHeads.set(k, [...(toHeads.get(k) ?? []), h]);
  }
  return {
    channel(offset) {
      const name = from.channels[offset];
      if (name === undefined) return { kind: "lost", offset, why: "beyond" };
      if ((inFrom.get(name) ?? 0) > 1 || (inTo.get(name) ?? 0) > 1) return { kind: "lost", offset, name, why: "ambiguous" };
      const to2 = to.channels.indexOf(name);
      if (to2 < 0) return { kind: "lost", offset, name, why: "absent" };
      return to2 === offset ? { kind: "same", offset, name } : { kind: "moved", offset, to: to2, name };
    },
    canDropHead(head) {
      const offsets = from.heads.get(head);
      if (head < 0 || !offsets?.length || offsets.some(offset => inFrom.get(from.channels[offset]!) !== 1 || (inTo.get(from.channels[offset]!) ?? 0) > 1)) return false;
      const key = headKey(from, offsets);
      return !toHeads.has(key) && realHeads(from).filter(h => headKey(from, from.heads.get(h)!) === key).length === 1;
    },
    head(head) {
      if (head < 0) return { kind: "same", head, to: head };
      const offsets = from.heads.get(head);
      if (!offsets) {
        // a head the old mode did not have: nothing to match it by
        return { kind: "lost", head };
      }
      // a head with no channel name to know it by matches nothing (two empty heads would pair by chance)
      const k = headKey(from, offsets);
      const found = offsets.length ? toHeads.get(k) : undefined;
      if (found?.length === 1) return { kind: found[0] === head ? "same" : "moved", head, to: found[0]! };
      // no distinct heads left: the whole fixture, only when the old mode had a single one (else which one?)
      if (!found && realHeads(to).length === 0 && realHeads(from).length === 1) return { kind: "moved", head, to: -1 };
      return { kind: "lost", head };
    },
  };
}

export interface ChannelRef {
  fixture: string;
  offset: number;
}
export interface LookLike {
  id: string;
  name: string;
  channels?: { targets: ChannelRef[]; steps: number[][] };
}
export interface FaderLike {
  id: string;
  name: string;
  channels: ChannelRef[];
}
export interface CanvasLike {
  id: string;
  name: string;
  cells: number;
  render: { from: number; to: number; targets: { fixture: string; head: number }[] }[];
}

/** One reference to the fixture and what becomes of it. */
export interface Carried {
  /** looks, faders (channels) or canvases (heads) */
  kind: "look" | "fader" | "canvas";
  id: string;
  name: string;
  /** The channel's offset or the head's index before. */
  from: number;
  /** After; absent when lost. */
  to?: number;
  /** The channel's name (channels only). */
  channel?: string;
  fate: "same" | "moved" | "lost";
  why?: "absent" | "ambiguous" | "beyond";
}

/** Per-reference attribution for an edit affecting several patched fixtures in the same show. */
export interface FixtureCarried extends Carried {
  fixture: string;
}

export interface ModeReferences<L extends LookLike, F extends FaderLike, C extends CanvasLike> {
  looks: readonly L[];
  faders: readonly F[];
  canvases: readonly C[];
}

/** Kept references retain their metadata; their translated offsets and heads are ordinary numbers.
 * A rewrite can drop columns, targets or whole ranges, so its arrays no longer have input tuple lengths. */
type Metadata<T, Fields extends PropertyKey> = { [K in keyof T as Exclude<K, Fields>]: T[K] };
type RewrittenChannel<T extends ChannelRef> = Metadata<T, "offset"> & { offset: number };
type RawChannels = NonNullable<LookLike["channels"]>;
type RewrittenBlock<B extends RawChannels> = Metadata<B, "targets" | "steps"> & {
  targets: RewrittenChannel<B["targets"][number]>[];
  steps: number[][];
};
export type RewrittenLook<L extends LookLike> = Metadata<L, "channels"> & { channels?: RewrittenBlock<NonNullable<L["channels"]>> };
type RewrittenFader<F extends FaderLike> = Metadata<F, "channels"> & { channels: RewrittenChannel<F["channels"][number]>[] };
type CanvasRange = CanvasLike["render"][number];
type RewrittenHead<H extends CanvasRange["targets"][number]> = Metadata<H, "head"> & { head: number };
type RewrittenRange<R extends CanvasRange> = Metadata<R, "targets"> & { targets: RewrittenHead<R["targets"][number]>[] };
type RewrittenCanvas<C extends CanvasLike> = Metadata<C, "render"> & { render: RewrittenRange<C["render"][number]>[] };

export interface ModePlan<L extends LookLike, F extends FaderLike, C extends CanvasLike, R extends Carried = Carried> {
  carried: R[];
  /** The objects to write again (something moved or was lost), rewritten; the others are not listed. */
  looks: RewrittenLook<L>[];
  faders: RewrittenFader<F>[];
  canvases: RewrittenCanvas<C>[];
  /** Faders left with no channel at all: they cannot stay (a fader drives one channel at least). */
  emptied: F[];
  /** Per canvas, the cells left with no target at all once lost targets are taken out. */
  cellsWithoutRender: { canvas: string; name: string; cells: number[] }[];
}

function rewriteBlock<B extends RawChannels>(
  block: B, targets: RewrittenChannel<B["targets"][number]>[], columns: number[],
): RewrittenBlock<B> {
  return { ...block, targets, steps: block.steps.map((row) => columns.map((i) => row[i] ?? 0)) };
}

/** Cells covered by the ranges; empty ones only count for the original T6 before-state report. */
function coveredCells(cells: number, render: CanvasLike["render"], countEmpty = false): Set<number> {
  const lit = new Set<number>();
  for (const range of render) {
    if (!countEmpty && !range.targets.length) continue;
    for (let i = range.from; i <= Math.min(range.to, cells - 1); i++) lit.add(i);
  }
  return lit;
}

/**
 * Rewrite each look, fader and canvas once against all changed fixtures. The order of references
 * in the original objects determines both the report and the result, independently of map order.
 * Object IDs belong to one show (and its venue's canvases); plan other shows separately.
 */
export function planFixtureReferences<L extends LookLike, F extends FaderLike, C extends CanvasLike>(
  remaps: ReadonlyMap<string, Remap>, parts: ModeReferences<L, F, C>,
): ModePlan<L, F, C, FixtureCarried> {
  return buildReferencePlan(remaps, parts, "preserve");
}

function buildReferencePlan<L extends LookLike, F extends FaderLike, C extends CanvasLike>(
  remaps: ReadonlyMap<string, Remap>, parts: ModeReferences<L, F, C>, emptyRanges: "preserve" | "removeAndReport",
): ModePlan<L, F, C, FixtureCarried> {
  const carried: FixtureCarried[] = [];
  const carryChannels = <T extends ChannelRef>(kind: "look" | "fader", object: Pick<LookLike, "id" | "name">, refs: T[]) => {
    if (!refs.some((ref) => remaps.has(ref.fixture))) return;
    const channels: RewrittenChannel<T>[] = [];
    const columns: number[] = [];
    let changed = false;
    for (const [i, ref] of refs.entries()) {
      const fate = remaps.get(ref.fixture)?.channel(ref.offset);
      if (fate) {
        carried.push({
          kind, fixture: ref.fixture, id: object.id, name: object.name, from: fate.offset, fate: fate.kind,
          ...(fate.kind === "lost" ? { why: fate.why } : { to: fate.kind === "moved" ? fate.to : fate.offset }),
          ...(fate.name !== undefined ? { channel: fate.name } : {}),
        });
        if (fate.kind !== "same") changed = true;
        if (fate.kind === "lost") continue;
      }
      channels.push(fate?.kind === "moved" ? { ...ref, offset: fate.to } : ref);
      columns.push(i);
    }
    return changed ? { channels, columns } : undefined;
  };

  const looks: RewrittenLook<L>[] = [];
  for (const look of parts.looks) {
    const block: L["channels"] = look.channels;
    if (!block) continue;
    const rewrite = carryChannels<NonNullable<L["channels"]>["targets"][number]>("look", look, block.targets);
    if (!rewrite) continue;
    if (rewrite.channels.length) {
      looks.push({ ...look, channels: rewriteBlock<NonNullable<L["channels"]>>(block, rewrite.channels, rewrite.columns) });
    } else {
      const updated: RewrittenLook<L> = { ...look, channels: undefined };
      delete updated.channels;
      looks.push(updated);
    }
  }

  const faders: RewrittenFader<F>[] = [];
  const emptied: F[] = [];
  for (const fader of parts.faders) {
    const rewrite = carryChannels<F["channels"][number]>("fader", fader, fader.channels);
    if (!rewrite) continue;
    if (rewrite.channels.length) faders.push({ ...fader, channels: rewrite.channels });
    else emptied.push(fader);
  }

  const canvases: RewrittenCanvas<C>[] = [];
  const cellsWithoutRender: ModePlan<L, F, C>["cellsWithoutRender"] = [];
  for (const canvas of parts.canvases) {
    if (!canvas.render.some((r) => r.targets.some((t) => remaps.has(t.fixture)))) continue;
    let changed = false;
    const seen = new Map<string, Set<number>>();
    const render: RewrittenRange<C["render"][number]>[] = [];
    const ranges: readonly C["render"][number][] = canvas.render;
    for (const range of ranges) {
      let changedRange = false;
      type Head = C["render"][number]["targets"][number];
      const originalTargets: readonly Head[] = range.targets;
      const targets = originalTargets.flatMap<RewrittenHead<Head>>((target) => {
        const fate = remaps.get(target.fixture)?.head(target.head);
        if (!fate) return [target];
        let heads = seen.get(target.fixture);
        if (!heads) {
          heads = new Set<number>();
          seen.set(target.fixture, heads);
        }
        if (!heads.has(target.head)) {
          heads.add(target.head);
          carried.push({
            fixture: target.fixture, kind: "canvas", id: canvas.id, name: canvas.name, from: target.head,
            fate: fate.kind, ...(fate.kind === "lost" ? {} : { to: fate.to }),
          });
        }
        if (fate.kind === "same") return [target];
        changedRange = true;
        return fate.kind === "lost" ? [] : [{ ...target, head: fate.to }];
      });
      if (changedRange) changed = true;
      if (targets.length || (!changedRange && emptyRanges === "preserve")) render.push({ ...range, targets });
    }
    if (!changed) continue;
    const lit = coveredCells(canvas.cells, render);
    // T6 historically reports every covered range it removes, including originally empty ranges.
    const before = coveredCells(canvas.cells, canvas.render, emptyRanges === "removeAndReport");
    const dark = Array.from(before).filter((i) => !lit.has(i)).sort((a, b) => a - b);
    if (dark.length) cellsWithoutRender.push({ canvas: canvas.id, name: canvas.name, cells: dark });
    canvases.push({ ...canvas, render });
  }
  return { carried, looks, faders, canvases, emptied, cellsWithoutRender };
}

/** The single-fixture T6 command already identifies the fixture outside the carried rows. */
export function planReferences<L extends LookLike, F extends FaderLike, C extends CanvasLike>(
  fixture: string, remap: Remap, parts: ModeReferences<L, F, C>,
): ModePlan<L, F, C> {
  const plan = buildReferencePlan(new Map([[fixture, remap]]), parts, "removeAndReport");
  return { ...plan, carried: plan.carried.map(({ fixture: _fixture, ...row }) => row) };
}

/**
 * The first start address in `universe` where `channels` channels fit without sharing one with the
 * others (`ranges`, the fixture itself left out), or undefined when the universe has no such room.
 */
export function freeAddress(ranges: readonly { id: string; universe: number; address: number; channels: number }[], universe: number, channels: number, except: string, slots = 512): number | undefined {
  const taken = ranges
    .filter((r) => r.universe === universe && r.id !== except)
    .map((r) => [r.address, r.address + Math.max(1, r.channels) - 1] as const)
    .sort((a, b) => a[0] - b[0]);
  let at = 1;
  for (const [from, to] of taken) {
    if (at + channels - 1 < from) return at;
    at = Math.max(at, to + 1);
  }
  return at + channels - 1 <= slots ? at : undefined;
}
