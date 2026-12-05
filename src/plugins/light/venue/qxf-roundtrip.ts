/** Compare editable values across a save. XML has names and channel numbers, not editor row IDs. */
import { stableStringify } from "../data/store.js";
import type { QxfDraft } from "./qxf-draft.js";

export function draftValues(draft: QxfDraft): string {
  const channelNumbers = new Map(draft.channels.map((row, i) => [row.id, i]));
  return stableStringify({
    ...draft,
    channels: draft.channels.map(({ id: _id, capabilities, ...row }) => ({
      ...row, byte: row.group ? row.byte ?? 0 : row.byte,
      capabilities: capabilities.map(({ id: _capId, ...capability }) => capability),
    })),
    modes: draft.modes.map(({ id: _id, copyOf: _copyOf, channels, heads, ...mode }) => {
      const offsets = new Map(channels.map((slot, i) => [slot.id, i]));
      return {
        ...mode,
        channels: channels.map(({ channel, actsOn }) => ({
          channel: channelNumbers.get(channel), actsOn: actsOn === undefined ? undefined : offsets.get(actsOn),
        })),
        heads: heads.map((head) => head.channels.map((member) => offsets.get(member))),
      };
    }),
  });
}
