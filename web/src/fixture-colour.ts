/**
 * The look editor's « Couleur par appareil » (docs/specs/ui-dashboards.md): which fixtures of a canvas it offers, the
 * choices a draft keeps and how its summary counts them. Pure and tested; the engine's rules are the server's
 * (src/plugins/light/show/fixture-colour.ts).
 */
import { cellTargets } from "./canvas-edit-view.js";
import type { CanvasRender } from "./canvas-blocks.js";

export type FixtureColour = Record<string, "off" | "others">;

/** What a fixture's channels say of its light (venue.fixture.channels): a dimmer, a colour, a colour wheel or a shutter. */
const LIGHT = new Set(["intensity", "color", "colorWheel", "strobe"]);

/**
 * The fixtures the canvas's cells drive, in the order of their first cell (cells past the canvas's end cut, as the server
 * reads them), without those whose definition has no light channel at all (no dimmer, colour or shutter: nothing to turn
 * off); a fixture whose channels are not known is kept.
 */
export function canvasFixtures(cells: number, render: readonly CanvasRender[], channels: readonly { id: string; channels: readonly { attribute: string; color?: string }[] }[] = []): string[] {
  const known = new Map(channels.map((f) => [f.id, f.channels]));
  const ids = [...new Set(cellTargets(cells, render).flatMap((cell) => cell.map((t) => t.fixture)))];
  return ids.filter((id) => {
    const own = known.get(id);
    return !own || own.some((c) => LIGHT.has(c.attribute) || Boolean(c.color));
  });
}

/** The choices kept for a draft: those on fixtures of the canvas (once known), none when it leaves no choice. */
export function keptChoices(choices: FixtureColour | undefined, fixtures: readonly string[] | undefined): FixtureColour | undefined {
  if (!choices) return undefined;
  const kept = Object.entries(choices).filter(([f]) => !fixtures || fixtures.includes(f));
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** How many fixtures are turned off and how many are left to the other looks (the closed frame's summary). */
export function choiceCounts(choices: FixtureColour | undefined): { off: number; others: number } {
  const values = Object.values(choices ?? {});
  return { off: values.filter((v) => v === "off").length, others: values.filter((v) => v === "others").length };
}

/**
 * The colours the stage preview shows per fixture (canvas-blocks fixtureColors) with the choices applied by fixture id:
 * a fixture turned off black on every head, one left to the other looks taken out.
 */
export function withChoices(colours: Record<string, string[]>, choices: FixtureColour | undefined): Record<string, string[]> {
  if (!choices) return colours;
  const out: Record<string, string[]> = {};
  for (const [id, heads] of Object.entries(colours)) {
    if (choices[id] === "others") continue;
    out[id] = choices[id] === "off" ? heads.map(() => "#000000") : heads;
  }
  return out;
}
