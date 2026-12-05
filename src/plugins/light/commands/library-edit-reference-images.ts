/** Locate surviving array entries in the exact JSON, using the same T6 remap as the entity planner.
 * Unknown fields and number tokens stay with their own row, including otherwise identical rows. */
import { ChannelFaderSchema, LookSchema, type ChannelFader, type Look } from "../show/model.js";
import { planFixtureReferences, type ChannelRef, type Remap } from "../venue/mode-change.js";
import { CanvasSchema, type Canvas } from "../venue/venue.js";
import type { ZodType } from "zod";

export type ReferenceRemaps = ReadonlyMap<string, Remap>;
export type RetainedRows = Map<readonly unknown[], readonly number[]>;
export interface ReferenceImages<T> {
  schema: ZodType<T>;
  fixtures(item: T): string[];
  project(item: T, remaps: ReferenceRemaps): T | null;
  rows(item: T, remaps: ReferenceRemaps): RetainedRows;
}

function retainedChannels(channels: ChannelRef[], remaps: ReferenceRemaps): number[] {
  return channels.flatMap((row, i) => remaps.get(row.fixture)?.channel(row.offset).kind === "lost" ? [] : [i]);
}

export const faderImages: ReferenceImages<ChannelFader> = {
  schema: ChannelFaderSchema,
  fixtures: item => item.channels.map(row => row.fixture),
  project(item, remaps) {
    const plan = planFixtureReferences(remaps, { faders: [item], looks: [], canvases: [] });
    return plan.emptied.length ? null : plan.faders[0] ?? item;
  },
  rows(item, remaps) { return new Map([[item.channels, retainedChannels(item.channels, remaps)]]); },
};

export const lookImages: ReferenceImages<Look> = {
  schema: LookSchema,
  fixtures: item => item.channels?.targets.map(row => row.fixture) ?? [],
  project(item, remaps) { return planFixtureReferences(remaps, { looks: [item], faders: [], canvases: [] }).looks[0] ?? item; },
  rows(item, remaps) {
    const rows: RetainedRows = new Map();
    if (item.channels) {
      const kept = retainedChannels(item.channels.targets, remaps);
      for (const array of [item.channels.targets, ...item.channels.steps]) rows.set(array, kept);
    }
    return rows;
  },
};

export const canvasImages: ReferenceImages<Canvas> = {
  schema: CanvasSchema,
  fixtures: item => item.render.flatMap(range => range.targets.map(row => row.fixture)),
  project(item, remaps) { return planFixtureReferences(remaps, { canvases: [item], faders: [], looks: [] }).canvases[0] ?? item; },
  rows(item, remaps) {
    const rows: RetainedRows = new Map();
    const ranges: number[] = [];
    for (const [index, range] of item.render.entries()) {
      const kept = range.targets.flatMap((row, i) => remaps.get(row.fixture)?.head(row.head).kind === "lost" ? [] : [i]);
      rows.set(range.targets, kept);
      if (kept.length || !range.targets.length) ranges.push(index);
    }
    rows.set(item.render, ranges);
    return rows;
  },
};
