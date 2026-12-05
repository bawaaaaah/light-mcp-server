/** Exact entity snapshots for one definition migration, partitioned by their owning venue or show.
 * Each object occurs once even when several of its targets change together. */
import type { ChannelFader, Look } from "../show/model.js";
import { planFixtureReferences, type Remap, type FixtureCarried } from "../venue/mode-change.js";
import type { Canvas, PatchedFixture } from "../venue/venue.js";

export interface Replacement<T> {
  before: T;
  after: T;
}

export interface DefinitionShow {
  id: string;
  name: string;
  looks: Look[];
  faders: ChannelFader[];
}

export interface DefinitionMigrationWrites {
  fixtures: Replacement<PatchedFixture>[];
  canvases: Replacement<Canvas>[];
  shows: {
    id: string;
    looks: Replacement<Look>[];
    faders: Replacement<ChannelFader>[];
    /** Removed faders, complete as they were before the migration. */
    emptied: ChannelFader[];
  }[];
}

function replacements<T extends { id: string }>(before: readonly T[], after: readonly T[]): Replacement<T>[] {
  const originals = new Map(before.map((item) => [item.id, item]));
  return after.map((updated) => ({ before: originals.get(updated.id)!, after: updated }));
}

export interface DefinitionReferenceChanges {
  writes: DefinitionMigrationWrites;
  shows: { id: string; name: string; carried: FixtureCarried[]; emptied: { id: string; name: string }[] }[];
  canvases: FixtureCarried[];
  irreversibleMoves: FixtureCarried[];
  cellsWithoutRender: { canvas: string; name: string; cells: number[] }[];
}

export function definitionReferenceChanges(
  remaps: ReadonlyMap<string, Remap>, inverse: ReadonlyMap<string, Remap>, fixtures: Replacement<PatchedFixture>[], canvases: Canvas[], shows: DefinitionShow[],
): DefinitionReferenceChanges {
  const venue = planFixtureReferences(remaps, { looks: [], faders: [], canvases });
  const writes: DefinitionMigrationWrites = { fixtures, canvases: replacements(canvases, venue.canvases), shows: [] };
  // Head matching can map the last distinct head to the whole fixture, or collapse two identical heads.
  // Reverting only the definition cannot recover those target indices.
  const irreversibleMoves = venue.carried.filter((row) => {
    if (row.to === undefined) return false;
    const back = inverse.get(row.fixture)?.head(row.to);
    return !back || back.kind === "lost" || back.to !== row.from;
  });
  const showReports = shows.map((show) => {
    const plan = planFixtureReferences(remaps, { looks: show.looks, faders: show.faders, canvases: [] });
    writes.shows.push({
      id: show.id, looks: replacements(show.looks, plan.looks), faders: replacements(show.faders, plan.faders), emptied: plan.emptied,
    });
    return {
      id: show.id, name: show.name, carried: plan.carried.filter((c) => c.fate !== "same"),
      emptied: plan.emptied.map(({ id, name }) => ({ id, name })),
    };
  });
  return { writes, shows: showReports, irreversibleMoves, canvases: venue.carried.filter((c) => c.fate !== "same"), cellsWithoutRender: venue.cellsWithoutRender };
}
