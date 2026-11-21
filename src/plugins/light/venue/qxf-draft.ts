/** The editable, serializable fields of a QXF. Row identities live only in the draft:
 * a mode refers to channel IDs and a head to slot IDs, independently of display names or positions. */
import { z } from "zod";

const text = z.string().regex(/^[\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u, "Invalid XML character");
const name = text.trim().min(1);
const id = z.string().min(1);
const value = z.number().nonnegative().optional();
const physical = z.object({
  panMax: value, tiltMax: value, beamAngleMin: value, beamAngle: value,
  width: value, height: value, depth: value, weight: value, power: value,
});
const capability = z.object({
  id, name: text, min: z.number().int().min(0).max(255), max: z.number().int().min(0).max(255),
  image: text.nullable().optional(),
  preset: text.optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
});
const channel = z.object({
  id, name, preset: text.optional(), group: text.optional(), byte: z.union([z.literal(0), z.literal(1)]).optional(),
  colour: text.optional(), capabilities: z.array(capability),
});
const slot = z.object({ id, channel: id, actsOn: id.optional() });
const head = z.object({ id, channels: z.array(id) });
const mode = z.object({
  id, name, channels: z.array(slot).min(1).max(512), heads: z.array(head), physical,
  /** An explicitly duplicated mode inherits the source XML and nested metadata. */
  copyOf: id.optional(),
});

export const qxfDraftSchema = z.object({
  manufacturer: name, model: name, type: name, notes: text,
  channels: z.array(channel).min(1), modes: z.array(mode).min(1), physical,
});
export type QxfDraft = z.infer<typeof qxfDraftSchema>;
export type QxfChannelDraft = QxfDraft["channels"][number];
export type QxfModeDraft = QxfDraft["modes"][number];
export type QxfPhysicalDraft = QxfDraft["physical"];
export type QxfCapabilityDraft = QxfChannelDraft["capabilities"][number];

export function emptyQxfDraft(): QxfDraft {
  return { manufacturer: "", model: "", type: "Other", notes: "", channels: [], modes: [], physical: {} };
}
