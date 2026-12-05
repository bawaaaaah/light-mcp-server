/**
 * The Web MIDI relay's limits, shared by the page that sends and the server that takes (docs/specs/midi.md, « Web MIDI »).
 * Pure: imported by the web as by the server, so the two never disagree.
 */

/** The most messages one `midi.in` batch carries: the server refuses more, the page cuts its batches to this. */
export const MAX_BATCH = 512;

export const WEB_MIDI_RELAY_BOUNDS = {
  batchWindowMs: { min: 1, max: 250 },
  ratePerSecond: { min: 1, max: 2000 },
  burst: { min: 1, max: 4000 },
} as const;

export const DEFAULT_WEB_MIDI_RELAY = {
  batchWindowMs: 15,
  ratePerSecond: 400,
  burst: 800,
  stopOnForbidden: true,
  /** Lifts the ceiling that closes a connection flooding far past its rate (core/ws-hub.ts `lossyCeiling`). */
  uncappedFlood: false,
};

export type WebMidiRelayPolicy = typeof DEFAULT_WEB_MIDI_RELAY;
