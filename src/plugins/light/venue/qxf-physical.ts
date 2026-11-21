/** QLC+ physical blocks and the mode-level override of the global measurements. */
import { say } from "../../../core/lang.js";
import { decodeXmlReferences } from "./definition-files.js";
import type { QxfPhysicalDraft } from "./qxf-draft.js";
import { integerPhysicalFields } from "./qxf-physical-fields.js";
import { numberAttr, type QxfFragment } from "./qxf-fragment.js";
import { scan, type XmlElement } from "./qxf-xml.js";

const PHYSICAL = [
  ["Dimensions", { width: "Width", height: "Height", depth: "Depth", weight: "Weight" }],
  ["Lens", { beamAngleMin: "DegreesMin", beamAngle: "DegreesMax" }],
  ["Focus", { panMax: "PanMax", tiltMax: "TiltMax" }],
  ["Technical", { power: "PowerConsumption" }],
] as const;

function attributes(fields: Partial<Record<keyof QxfPhysicalDraft, string>>): [keyof QxfPhysicalDraft, string][] {
  return Object.entries(fields) as [keyof QxfPhysicalDraft, string][];
}
export function readPhysical(parent: QxfFragment): QxfPhysicalDraft {
  const result: QxfPhysicalDraft = {};
  const physical = parent.children("Physical")[0];
  if (physical) for (const [tag, fields] of PHYSICAL) {
    const child = physical.children(tag)[0];
    if (child) for (const [key, name] of attributes(fields)) {
      const raw = child.attr(name);
      if (raw !== undefined) result[key] = Number(raw);
    }
  }
  return result;
}

export interface InheritedPhysical {
  template?: QxfFragment;
  values: QxfPhysicalDraft;
}

const PHYSICAL_ORDER = ["Bulb", "Dimensions", "Lens", "Focus", "Layout", "Technical"];

/** QLC+ takes a mode's Physical as a whole. Seed a new override from the global block (vendor
 * metadata included), then fill the standard fields QLC+ writes for an unspecified measurement. */
export function writePhysical(parent: QxfFragment, values: QxfPhysicalDraft, before: string[] = [], inherited?: InheritedPhysical): void {
  const blocks = parent.children("Physical");
  const creating = blocks.length === 0;
  const needed = Object.values(values).some((value) => value !== undefined);
  // A Physical element masks the global block in QLC+, even when its numeric fields are empty.
  // An originally metadata-only local physical was not cleared by this draft: leave it untouched.
  if (inherited && !needed && Object.keys(readPhysical(parent)).length) {
    const global = inherited.template ? metadata(inherited.template) : [];
    let next = 0;
    const recoverable = blocks.length === 1 && metadata(blocks[0]).every((token) => {
      const at = global.indexOf(token, next);
      next = at + 1;
      return at >= 0;
    });
    if (!recoverable) throw new Error(say(
      `Mode « ${parent.attr("Name")} » : revenir à la physique globale supprimerait des données propres au mode.`,
      `Mode “${parent.attr("Name")}”: reverting to global physical settings would discard mode-specific data.`,
    ));
    parent.rows("Physical", [], () => undefined, () => undefined);
    return;
  }
  parent.child("Physical", needed, (physical) => {
    if (creating) {
      physical.child("Bulb", true, (bulb) => {
        defaultAttr(bulb, "Type", "");
        defaultAttr(bulb, "Lumens", "0");
        defaultAttr(bulb, "ColourTemperature", "0");
      }, PHYSICAL_ORDER.slice(1));
    }
    for (const [tag, fields] of PHYSICAL) {
      const entries = attributes(fields);
      physical.child(tag, creating || entries.some(([key]) => values[key] !== undefined), (child) => {
        const complete = creating || !child.node;
        for (const [key, name] of entries) {
          // Clearing one local measurement restores its inherited value while the rest of the
          // override remains in force. A whole cleared override is removed above.
          if (values[key] === undefined && (complete || (inherited && needed && child.attr(name) !== undefined))) {
            values[key] = inherited?.values[key] ?? 0;
          }
          numberAttr(child, name, values[key]);
        }
        if (complete) {
          if (tag === "Lens") defaultAttr(child, "Name", "Other");
          if (tag === "Focus") defaultAttr(child, "Type", values.panMax || values.tiltMax ? "Head" : "Fixed");
          if (tag === "Technical") defaultAttr(child, "DmxConnector", "Other");
        }
      }, PHYSICAL_ORDER.slice(PHYSICAL_ORDER.indexOf(tag) + 1));
    }
  }, before, inherited?.template);
  validatePhysical(values);
}

function defaultAttr(node: QxfFragment, name: string, value: string): void {
  if (node.attr(name) === undefined) node.setAttr(name, value);
}

/** XML data outside the editable properties, apart from the standard defaults the writer adds
 * to a new block. Unknown elements, comments, instructions and meaningful text are kept verbatim.
 * The owner only discards a local block if every such token is already in the global one. */
function metadata(block: QxfFragment): string[] {
  const xml = block.render();
  const root = scan(xml)[0];
  const result: string[] = [];
  const defaults: Record<string, Record<string, readonly string[]>> = {
    Bulb: { Type: [""], Lumens: ["0"], ColourTemperature: ["0"] },
    Lens: { Name: ["Other"] }, Focus: { Type: ["Head", "Fixed"] }, Technical: { DmxConnector: ["Other"] },
  };
  const standard = new Map<string, Set<string>>([["Bulb", new Set()]]);
  for (const [tag, fields] of PHYSICAL) standard.set(tag, new Set(Object.values(fields)));
  const visit = (node: XmlElement, nested: boolean): void => {
    const sortedAttributes = node.attrs.slice().sort((a, b) => a.name.localeCompare(b.name));
    for (const attr of sortedAttributes) {
      const accepted = defaults[node.name]?.[attr.name];
      if (nested && (standard.get(node.name)?.has(attr.name) || (Array.isArray(accepted) && accepted.includes(decodeXmlReferences(attr.raw))))) continue;
      result.push(JSON.stringify([node.name, attr.name, attr.raw]));
    }
    let start = node.openEnd;
    const gap = (end: number) => {
      const text = xml.slice(start, end);
      if (text.trim()) result.push(JSON.stringify([node.name, text]));
    };
    const seen = new Set<string>();
    for (const child of node.children) {
      gap(child.start);
      if (!nested && standard.has(child.name) && !seen.has(child.name)) visit(child, true);
      else result.push(JSON.stringify([node.name, xml.slice(child.start, child.end)]));
      seen.add(child.name);
      start = child.end;
    }
    gap(node.closeStart);
  };
  visit(root, false);
  return result;
}

function validatePhysical(physical: QxfPhysicalDraft): void {
  for (const field of integerPhysicalFields) {
    const value = physical[field];
    if (value === undefined || (Number.isInteger(value) && value <= 0x7fff_ffff)) continue;
    throw new Error(say(`${field} : mesure entière hors limites ou invalide.`, `${field}: expected an in-range whole measurement.`));
  }
  // Zero is the QLC+ default for an unknown measurement.
  if (physical.beamAngle && physical.beamAngleMin && physical.beamAngleMin > physical.beamAngle) {
    throw new Error(say("Angle de faisceau minimal supérieur au maximal.", "Minimum beam angle exceeds maximum."));
  }
}
