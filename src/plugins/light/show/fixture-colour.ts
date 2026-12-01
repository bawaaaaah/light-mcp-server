/**
 * A look's colour choice per fixture (look.fixtureColour, docs/specs/engine-effects-timing.md, « Couleur par appareil »):
 * « off » paints the fixture black, « others » leaves its colour to the other looks. Pure: the runtime, look.preview,
 * look.put and the look editor read the same rules.
 */
import type { Look } from "./model.js";

export type FixtureColourChoice = NonNullable<Look["fixtureColour"]>[string];
type CellTargets = readonly (readonly { fixture: string }[])[];

/** The fixtures of the look's canvas (its cells' targets) given this choice; a fixture off the canvas is never touched. */
export function fixturesChosen(look: Pick<Look, "fixtureColour">, choice: FixtureColourChoice, cells: CellTargets): Set<string> {
  const out = new Set<string>();
  const chosen = look.fixtureColour;
  if (!chosen) return out;
  for (const cell of cells) for (const t of cell) if (chosen[t.fixture] === choice) out.add(t.fixture);
  return out;
}

/**
 * What each cell of the canvas shows for the choices (look.preview): « off » or « others » when every fixture the cell
 * reaches has that choice, undefined otherwise (the technique's colour, or a mixed cell, keeps it).
 */
export function cellChoices(look: Pick<Look, "fixtureColour">, cells: CellTargets): (FixtureColourChoice | undefined)[] {
  const chosen = look.fixtureColour ?? {};
  return cells.map((cell) => {
    const first = cell[0] ? chosen[cell[0].fixture] : undefined;
    return first !== undefined && cell.every((t) => chosen[t.fixture] === first) ? first : undefined;
  });
}

/** The fixtures it names that its canvas does not reach (look.put refuses those it did not name before). */
export function fixturesOffCanvas(look: Pick<Look, "fixtureColour">, cells: CellTargets): string[] {
  const reached = new Set(cells.flatMap((cell) => cell.map((t) => t.fixture)));
  return Object.keys(look.fixtureColour ?? {}).filter((f) => !reached.has(f));
}
