/**
 * The name an XY pad's « Enregistrer la position » saves under (docs/specs/venue-fixtures-stage.md, « Positions
 * nommées »): a free one offered, and the position that already carries the name typed. Pure, for the tests.
 */
import { searchPhrase } from "./search-text.js";

/** The position that already carries this name, compared as people read it (no case, no accents, blanks collapsed). */
export const positionNamed = <P extends { name: string }>(rows: readonly P[], name: string): P | undefined => {
  const wanted = searchPhrase(name);
  return wanted ? rows.find((p) => searchPhrase(p.name) === wanted) : undefined;
};

/**
 * A name no position carries yet, « Position 3 » for the third: `base` and a number, from the count of positions plus
 * one, raised until it is free.
 */
export const nextPositionName = (rows: readonly { name: string }[], base: string): string => {
  let n = rows.length + 1;
  while (positionNamed(rows, `${base} ${n}`)) n++;
  return `${base} ${n}`;
};
