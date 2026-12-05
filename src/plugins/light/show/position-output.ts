import type { DmxEngine } from "../engine/dmx-engine.js";
import type { Position } from "../engine/move.js";
import type { ResolvedFixture, Venue } from "../venue/venue.js";

/** Read only committed DMX output. A discarded candidate frame must never become the starting position. */
export function publishedPosition(venue: Pick<Venue, "readPosition">, engine: Pick<DmxEngine, "output" | "hasRendered">, fixture: ResolvedFixture): Partial<Position> {
  const { universe, address } = fixture.patch;
  const buffer = engine.output.buffers[universe - 1];
  if (!buffer || !engine.hasRendered(universe)) return {};
  return venue.readPosition(fixture, (offset) => buffer[address - 1 + offset]);
}
