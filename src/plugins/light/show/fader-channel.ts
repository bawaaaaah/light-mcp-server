import type { ChannelFader } from "./model.js";

/** The fixture panel's fader drives a single channel over its whole travel. */
export function wholeChannelOf(fader: Pick<ChannelFader, "channels" | "range">, fixture: string): number | undefined {
  const { channels, range } = fader;
  const [channel] = channels;
  if (channels.length !== 1 || channel?.fixture !== fixture || (range && (range.min > 0 || range.max < 255))) return undefined;
  return channel.offset;
}
