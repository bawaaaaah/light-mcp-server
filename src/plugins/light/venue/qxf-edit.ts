/** QXF definition editor. The draft is a view over an original document, never its storage format. */
import { stableStringify } from "../data/store.js";
import { draftValues } from "./qxf-roundtrip.js";
import { wheelPresetCanStoreColor } from "./qxf-export.js";
import { XMLValidator } from "fast-xml-parser";
import { say } from "../../../core/lang.js";
import { readPhysical, writePhysical, type InheritedPhysical } from "./qxf-physical.js";
import { QxfFragment, numberAttr } from "./qxf-fragment.js";
import { effectiveCapabilityResource, isPicturePreset, IMAGE_INSTRUCTION, readImageInstruction } from "./qxf-resource.js";
import { managedGoboKey } from "./gobo-reference.js";
import { artworkBindingsChanged, parseQxf, qxfArtworkBindings } from "./qxf-import.js";
import { decodeXmlReferences } from "./definition-files.js";
import { escapeAttr, scan } from "./qxf-xml.js";
import { qxfDraftSchema, type QxfDraft, type QxfChannelDraft, type QxfModeDraft, type QxfCapabilityDraft } from "./qxf-draft.js";
export * from "./qxf-draft.js";

const EMPTY_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE FixtureDefinition>\n<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">\n <Creator><Name>light-mcp-server</Name><Version>1</Version><Author/></Creator>\n</FixtureDefinition>\n';
const NOTES = /^<\?light-fixture-notes value="([^"<]*)"\?>$/;
interface NoteInstruction { start: number; end: number; text: string }
function document(xml: string): { root: QxfFragment; note?: NoteInstruction } {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error(`XML (${valid.err.line}, ${valid.err.col}): ${valid.err.msg}`);
  let note: NoteInstruction | undefined;
  const nodes = scan(xml, (start, end) => {
    const found = NOTES.exec(xml.slice(start, end));
    if (found && !note) note = { start, end, text: decodeXmlReferences(found[1]) };
  });
  if (nodes.length !== 1 || nodes[0].name !== "FixtureDefinition") {
    throw new Error(say("Définition QLC+ attendue.", "Expected a QLC+ fixture definition."));
  }
  let entities: Record<string, string> = {};
  parseQxf(xml, (declared) => { entities = declared; });
  return { root: new QxfFragment("FixtureDefinition", xml, nodes[0], entities), note };
}

const idOf = (kind: string, index: number) => `${kind}-${index}`;
function sourceIndex(id: string, kind: string): number | undefined {
  const prefix = kind + "-";
  const suffix = id.slice(prefix.length);
  return id.startsWith(prefix) && /^(0|[1-9]\d*)$/.test(suffix) ? Number(suffix) : undefined;
}

const childText = (node: QxfFragment, tag: string) => node.children(tag)[0]?.text() ?? "";
const COLOR_RESOURCES = ["Res1", "Res", "Color"];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const colorAttr = (node: QxfFragment) => isPicturePreset(node.attr("Preset")) ? undefined : COLOR_RESOURCES.find((key) => HEX_COLOR.test(node.attr(key) ?? ""));
function artworkOf(node: QxfFragment) {
  const native = effectiveCapabilityResource((key) => node.attr(key, false));
  const instruction = readImageInstruction(node.instructions(IMAGE_INSTRUCTION));
  const reference = native?.kind === "reference" ? native.value : undefined;
  return { native, instruction, reference, image: instruction ?? reference };
}

function readChannel(node: QxfFragment, index: number): QxfChannelDraft {
  const group = node.children("Group")[0];
  const byte = group?.attr("Byte");
  if (byte !== undefined && Number(byte) !== 0 && Number(byte) !== 1) {
    throw new Error(say(`Octet de canal inconnu : ${byte}`, `Unknown channel byte: ${byte}`));
  }
  return {
    id: idOf("channel", index), name: node.attr("Name") ?? "", preset: node.attr("Preset"),
    group: group?.text() || undefined, byte: byte === undefined ? undefined : Number(byte) === 1 ? 1 : 0,
    colour: childText(node, "Colour") || undefined,
    capabilities: node.children("Capability").map((cap, i) => ({
      id: idOf("cap", i), name: cap.text(), min: Number(cap.attr("Min")), max: Number(cap.attr("Max")),
      preset: cap.attr("Preset"), color: cap.attr(colorAttr(cap) ?? ""), image: artworkOf(cap).image,
    })),
  };
}

function readMode(node: QxfFragment, index: number, channels: ReadonlyMap<string, string>): QxfModeDraft {
  const slots = node.children("Channel").map((slot, i) => ({
    id: idOf("slot", i), offset: Number(slot.attr("Number")), actsOn: slot.attr("ActsOn"), channel: channels.get(slot.text()) ?? `missing:${slot.text()}`,
  })).sort((a, b) => a.offset - b.offset);
  // The engine uses array indices for DMX offsets. Editing a sparse or ambiguous mode must never renumber it silently.
  if (slots.some((slot, i) => slot.offset !== i)) throw new Error(say(
    `Numérotation DMX discontinue ou en double dans le mode « ${node.attr("Name")} ».`,
    `Non-contiguous or duplicate DMX offsets in mode “${node.attr("Name")}”.`,
  ));
  return {
    id: idOf("mode", index), name: node.attr("Name") ?? "", physical: readPhysical(node),
    channels: slots.map(({ id, channel, actsOn }) => ({
      id, channel, actsOn: actsOn === undefined ? undefined : slots[Number(actsOn)]?.id ?? `missing:${actsOn}`,
    })),
    heads: node.children("Head").map((head, i) => ({
      id: idOf("head", i),
      channels: head.children("Channel").map((member) => slots[Number(member.text())]?.id ?? `missing:${member.text()}`),
    })),
  };
}

function draftFrom({ root, note }: ReturnType<typeof document>): QxfDraft {
  const channels = root.children("Channel").map(readChannel);
  const ids = new Map(channels.map((channel) => [channel.name, channel.id]));
  return {
    manufacturer: childText(root, "Manufacturer"), model: childText(root, "Model"), type: childText(root, "Type"),
    notes: note?.text ?? "", channels, modes: root.children("Mode").map((mode, i) => readMode(mode, i, ids)), physical: readPhysical(root),
  };
}

export function readQxfDraft(xml: string): QxfDraft {
  return draftFrom(document(xml));
}

export interface QxfAuditionSource {
  draft: QxfDraft;
  /** Modes where a native capability Alias can change the function of a physical slot. */
  aliasModes: ReadonlySet<string>;
}

export function readQxfAuditionSource(xml: string): QxfAuditionSource {
  const doc = document(xml);
  const draft = draftFrom(doc);
  const modes = new Set(draft.modes.map(mode => mode.name));
  const aliasModes = new Set<string>();
  for (const channel of doc.root.children("Channel")) {
    for (const cap of channel.children("Capability")) {
      for (const alias of cap.children("Alias")) {
        const mode = alias.attr("Mode");
        if (!mode || !modes.has(mode)) return { draft, aliasModes: modes };
        aliasModes.add(mode);
      }
    }
  }
  return { draft, aliasModes };
}

function unique(values: string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(say(`${label} : doublon « ${value} ».`, `${label}: duplicate “${value}”.`));
    seen.add(value);
  }
}

export function validateQxfDraft(draft: QxfDraft): void {
  unique(draft.channels.map((channel) => channel.name), "Channel");
  unique(draft.channels.map((channel) => channel.id), "Channel ID");
  unique(draft.modes.map((mode) => mode.name), "Mode");
  unique(draft.modes.map((mode) => mode.id), "Mode ID");
  const names = new Set(draft.channels.map((channel) => channel.id));
  for (const channel of draft.channels) {
    unique(channel.capabilities.map((cap) => cap.id), channel.name);
    if (channel.byte !== undefined && !channel.group) throw new Error(say(`${channel.name} : groupe requis pour l’octet.`, `${channel.name}: group required for byte.`));
    let end = -1;
    for (const cap of channel.capabilities.slice().sort((a, b) => a.min - b.min)) {
      if (cap.min > cap.max || cap.min <= end) throw new Error(say(`${channel.name} : plage inversée ou en chevauchement (${cap.min}–${cap.max}).`, `${channel.name}: reversed or overlapping range (${cap.min}–${cap.max}).`));
      end = cap.max;
    }
  }
  for (const mode of draft.modes) {
    const slots = new Set(mode.channels.map((slot) => slot.id));
    unique(mode.channels.map((slot) => slot.id), mode.name);
    unique(mode.channels.map((slot) => slot.channel), mode.name);
    unique(mode.heads.map((head) => head.id), mode.name);
    for (const slot of mode.channels) {
      if (slot.actsOn !== undefined && (slot.actsOn === slot.id || !slots.has(slot.actsOn))) {
        throw new Error(say(`${mode.name} : liaison de canaux invalide.`, `${mode.name}: invalid channel binding.`));
      }
      if (!names.has(slot.channel)) throw new Error(say(`${mode.name} : canal inconnu « ${slot.channel} ».`, `${mode.name}: unknown channel “${slot.channel}”.`));
    }
    for (const head of mode.heads) {
      if (!head.channels.length) throw new Error(say(`${mode.name} : une tête doit contenir au moins un canal.`, `${mode.name}: each head must contain at least one channel.`));
      unique(head.channels, mode.name);
      if (head.channels.some((id) => !slots.has(id))) throw new Error(say(`${mode.name} : canal de tête introuvable.`, `${mode.name}: unknown head channel.`));
    }
  }
}

/** Aliases live on root capabilities, including an alias for a mode copied in the editor. */
class AliasTargets {
  private readonly channelNames = new Map<string, string | undefined>();
  private readonly modeNames = new Map<string, string[]>();
  private readonly channelsInMode = new Map<string, Set<string>>();
  private readonly channels: Set<string>;

  constructor(root: QxfFragment, draft: QxfDraft, origins: ReadonlyMap<string, number | undefined>) {
    const names = new Map(draft.channels.map((row) => [row.id, row.name]));
    this.channels = new Set(names.values());
    for (const [i, original] of root.children("Channel").entries()) {
      const name = original.attr("Name");
      if (name !== undefined) this.channelNames.set(name, names.get(idOf("channel", i)));
    }
    const originals = root.children("Mode").map((row) => row.attr("Name"));
    for (const name of originals) if (name !== undefined) this.modeNames.set(name, []);
    for (const mode of draft.modes) {
      this.channelsInMode.set(mode.name, new Set(mode.channels.map((slot) => names.get(slot.channel)!)));
      const index = origins.get(mode.id);
      const original = index === undefined ? undefined : originals[index];
      if (original !== undefined) this.modeNames.get(original)!.push(mode.name);
    }
  }

  write(capability: QxfFragment): void {
    const rows = capability.children("Alias").flatMap((alias, index) => {
      const modeName = alias.attr("Mode") ?? "";
      const modes = this.modeNames.get(modeName) ?? [modeName];
      if (!modes.length) this.missing(modeName);
      return modes.map((name) => ({ index, name }));
    });
    capability.rows("Alias", rows, (row) => row.index, (alias, row) => {
      const members = this.channelsInMode.get(row.name);
      if (!members) this.missing(row.name);
      alias.setAttr("Mode", row.name);
      for (const key of ["Channel", "With"]) {
        const name = alias.attr(key) ?? "";
        const target = this.channelNames.has(name) ? this.channelNames.get(name) : name;
        if (target === undefined || !this.channels.has(target) || (key === "Channel" && !members.has(target))) this.missing(target ?? name, row.name);
        alias.setAttr(key, target);
      }
    });
  }

  private missing(name: string, mode?: string): never {
    throw new Error(say(`Cible d’alias QLC+ absente : « ${name} »${mode ? ` (mode « ${mode} »)` : ""}.`, `Missing QLC+ alias target “${name}”${mode ? ` (mode “${mode}”)` : ""}.`));
  }
}

function writeArtwork(node: QxfFragment, cap: QxfCapabilityDraft, colorKey: string | undefined): void {
  const old = artworkOf(node);
  const picture = isPicturePreset(cap.preset);
  const convert = Boolean(cap.image && picture && !cap.color && node.attr("Preset") !== cap.preset);
  const primary = node.attr("Res", false) !== undefined ? "Res" : "Res1";
  // During conversion overwrite the primary field once. QLC+ no longer interprets a masked
  // secondary colour as colour in a picture preset; preserve its original XML.
  if (!convert && (cap.color !== undefined || colorKey)) node.setAttr(colorKey ?? "Res1", cap.color);
  if (cap.image === old.image && !convert) return;
  const clearError = () => new Error(say(
    `${cap.name} : retirer l’image dévoilerait une autre ressource QXF.`,
    `${cap.name}: removing this image would reveal another QXF resource.`,
  ));
  if (!cap.image) {
    if (old.instruction) {
      if (old.reference) throw clearError();
      node.setInstruction(IMAGE_INSTRUCTION, "");
    } else if (old.reference) {
      if (primary === "Res" && node.attr("Res1", false)) throw clearError();
      node.setAttr(primary, undefined, false);
    }
    return;
  }
  // Only the effective native field can be replaced. A colour, frequency or vendor preset keeps
  // all its own resources. The app's XML processing instruction is invisible to QLC+'s DMX model.
  const compatible = !cap.color && (picture || (!cap.preset && old.reference !== undefined));
  if (convert || (!old.instruction && compatible && (!old.native || old.reference))) {
    if (old.instruction) node.setInstruction(IMAGE_INSTRUCTION, "");
    node.setAttr(primary, cap.image, false);
  } else {
    if (!managedGoboKey(cap.image)) throw new Error(say(`${cap.name} : sélectionnez une image téléversée.`, `${cap.name}: select an uploaded image.`));
    node.setInstruction(IMAGE_INSTRUCTION, `<?${IMAGE_INSTRUCTION} ref="${cap.image}"?>`);
  }
}

function writeCapability(node: QxfFragment, cap: QxfCapabilityDraft, targets: AliasTargets): void {
  numberAttr(node, "Min", cap.min);
  numberAttr(node, "Max", cap.max);
  const old = colorAttr(node);
  const changedColor = cap.color !== undefined && (cap.color !== node.attr(old ?? "") || cap.preset !== node.attr("Preset"));
  if (changedColor) {
    // QLC+ also reads an older Res as the primary resource, even when a new Res1 is present.
    const conflict = COLOR_RESOURCES.find((key) => {
      const value = node.attr(key);
      return value && !HEX_COLOR.test(value);
    });
    if (conflict) throw new Error(say(`${cap.name} : ${conflict} porte déjà une ressource.`, `${cap.name}: ${conflict} already carries a resource.`));
    if (!wheelPresetCanStoreColor(cap.preset)) throw new Error(say(`${cap.name} : préréglage incompatible avec une couleur.`, `${cap.name}: preset cannot store a color.`));
    if (!cap.preset && (!old || old === "Res1")) cap.preset = "ColorMacro";
  }
  node.setAttr("Preset", cap.preset);
  writeArtwork(node, cap, old);
  targets.write(node);
  node.setText(cap.name);
}

function writeChannel(node: QxfFragment, channel: QxfChannelDraft, targets: AliasTargets): void {
  node.setAttr("Name", channel.name);
  node.setAttr("Preset", channel.preset);
  node.child("Group", Boolean(channel.group), (group) => {
    numberAttr(group, "Byte", channel.byte ?? (!group.node && channel.group ? 0 : undefined));
    group.setText(channel.group ?? "");
  }, ["Colour", "Capability"]);
  node.child("Colour", Boolean(channel.colour), (child) => child.setText(channel.colour ?? ""), ["Capability"]);
  node.rows("Capability", channel.capabilities, (cap) => sourceIndex(cap.id, "cap"), (child, cap) => writeCapability(child, cap, targets));
}

function writeMode(node: QxfFragment, mode: QxfModeDraft, names: ReadonlyMap<string, string>, inherited: InheritedPhysical): void {
  node.setAttr("Name", mode.name);
  writePhysical(node, mode.physical, ["Channel", "Head"], inherited);
  const offsets = new Map(mode.channels.map((slot, i) => [slot.id, i]));
  const original = new Map(node.children("Channel").map((slot, i) => [Number(slot.attr("Number")), idOf("slot", i)]));
  // Physical DMX order and source element order can differ. Keep the original element order on a no-op.
  const ordered = mode.channels.every((slot, i) => original.get(i) === slot.id)
    ? mode.channels.slice().sort((a, b) => (sourceIndex(a.id, "slot") ?? 0) - (sourceIndex(b.id, "slot") ?? 0)) : mode.channels;
  node.rows("Channel", ordered, (slot) => sourceIndex(slot.id, "slot"), (child, slot) => {
    numberAttr(child, "Number", offsets.get(slot.id));
    numberAttr(child, "ActsOn", slot.actsOn === undefined ? undefined : offsets.get(slot.actsOn));
    child.setText(names.get(slot.channel)!);
  }, ["Head"]);
  node.rows("Head", mode.heads, (head) => sourceIndex(head.id, "head"), (child, head) => {
    const sources = new Map(child.children("Channel").map((member, i) => [original.get(Number(member.text())), i]));
    child.rows("Channel", head.channels, (slot) => sources.get(slot), (member, slot) => {
      const offset = offsets.get(slot)!;
      if (!member.node || Number(member.text()) !== offset) member.setText(String(offset));
    });
  });
}

function structureOf(draft: QxfDraft): string {
  // Row IDs matter here: swapping two otherwise identical rows can move different vendor metadata.
  return stableStringify({ channels: draft.channels, modes: draft.modes, physical: draft.physical });
}

/** Copies may refer to other unsaved copies, or to an original removed from the draft. Resolve
 * their actual XML template once for both mode contents and the aliases on root capabilities. */
function modeOrigins(root: QxfFragment, modes: QxfModeDraft[]): Map<string, number | undefined> {
  const originals = new Map(root.children("Mode").map((_, i) => [idOf("mode", i), i]));
  const rows = new Map(modes.map((mode) => [mode.id, mode]));
  const resolved = new Map<string, number | undefined>();
  for (const mode of modes) {
    let current = mode;
    const path = new Set<string>();
    let origin: number | undefined;
    while (!resolved.has(current.id)) {
      if (path.has(current.id)) throw new Error(say(`Copie de mode circulaire : ${current.name}.`, `Cyclic mode copy: ${current.name}.`));
      path.add(current.id);
      if (current.copyOf === undefined) {
        origin = originals.get(current.id);
        break;
      }
      const parent = rows.get(current.copyOf);
      if (!parent) {
        origin = originals.get(current.copyOf);
        if (origin === undefined) throw new Error(say(`Origine de copie de mode inconnue : ${current.copyOf}.`, `Unknown source mode for copy: ${current.copyOf}.`));
        break;
      }
      current = parent;
    }
    if (resolved.has(current.id)) origin = resolved.get(current.id);
    for (const id of path) resolved.set(id, origin);
  }
  return resolved;
}

function writeStructure(root: QxfFragment, draft: QxfDraft): void {
  validateQxfDraft(draft);
  const origins = modeOrigins(root, draft.modes);
  const targets = new AliasTargets(root, draft, origins);
  root.rows("Channel", draft.channels, (channel) => sourceIndex(channel.id, "channel"), (child, channel) => writeChannel(child, channel, targets), ["Mode", "Physical"]);
  const names = new Map(draft.channels.map((channel) => [channel.id, channel.name]));
  const inherited = { template: root.children("Physical")[0], values: draft.physical };
  root.rows("Mode", draft.modes, (mode) => origins.get(mode.id), (child, mode) => writeMode(child, mode, names, inherited), ["Physical"]);
  writePhysical(root, draft.physical);
}

export function prepareQxfDraft(xml: string | undefined, input: QxfDraft): { xml: string; linkedImages: Set<string>; associationsChanged: boolean } {
  const draft = qxfDraftSchema.parse(input);
  const source = xml ?? EMPTY_XML;
  const parsed = document(source);
  const original = xml === undefined ? undefined : draftFrom(parsed);
  const linkedImages = new Set<string>();
  for (const channel of draft.channels) {
    const index = sourceIndex(channel.id, "channel");
    const sourceChannel = index === undefined ? undefined : original?.channels[index];
    for (const cap of channel.capabilities) {
      const slot = sourceIndex(cap.id, "cap");
      const previous = slot === undefined ? undefined : sourceChannel?.capabilities[slot]?.image;
      if (cap.image === undefined) cap.image = previous;
      else if (cap.image === null) delete cap.image;
      if (typeof cap.image === "string" && cap.image !== previous) {
        linkedImages.add(cap.image);
      }
    }
  }
  // Identity and notes are independent of the fixture's DMX layout. Keep historical anomalies
  // untouched when those are the only fields being edited. Every structural edit is validated.
  const structureChanged = !original || structureOf(original) !== structureOf(draft);
  if (xml !== undefined && original && !structureChanged && original.manufacturer === draft.manufacturer &&
    original.model === draft.model && original.type === draft.type && original.notes === draft.notes) return { xml, linkedImages, associationsChanged: false };
  const { root, note } = parsed;
  root.child("Manufacturer", true, (child) => child.setText(draft.manufacturer), ["Model", "Type", "Channel", "Mode", "Physical"]);
  root.child("Model", true, (child) => child.setText(draft.model), ["Type", "Channel", "Mode", "Physical"]);
  root.child("Type", true, (child) => child.setText(draft.type), ["Channel", "Mode", "Physical"]);
  if (structureChanged) writeStructure(root, draft);
  let prefix = source.slice(0, root.node!.start);
  let suffix = source.slice(root.node!.end);
  if ((note?.text ?? "") !== draft.notes) {
    // A processing instruction keeps free-form notes in the file without extending QLC+'s element schema.
    const encoded = escapeAttr(draft.notes).replace(/>/g, "&gt;").replace(/[^\x00-\x7f]/gu, (ch) => `&#x${ch.codePointAt(0)!.toString(16)};`);
    const instruction = draft.notes ? `<?light-fixture-notes value="${encoded}"?>` : "";
    if (note && note.start >= root.node!.end) {
      suffix = source.slice(root.node!.end, note.start) + instruction + source.slice(note.end);
    } else if (note) {
      prefix = source.slice(0, note.start) + instruction + source.slice(note.end, root.node!.start);
    } else {
      prefix += instruction + (source.includes("\r\n") ? "\r\n" : "\n");
    }
  }
  const updated = prefix + root.render() + suffix;
  if (draftValues(draft) !== draftValues(readQxfDraft(updated))) {
    throw new Error(say("Les champs relus diffèrent de la définition demandée.", "The saved definition does not match the requested fields."));
  }
  return { xml: updated, linkedImages, associationsChanged: artworkBindingsChanged(qxfArtworkBindings(xml), qxfArtworkBindings(updated)) };
}

export function writeQxfDraft(xml: string | undefined, input: QxfDraft): string {
  return prepareQxfDraft(xml, input).xml;
}
