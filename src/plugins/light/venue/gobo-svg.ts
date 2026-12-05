/** Rebuild a standalone SVG from static drawing primitives. Only these element/attribute pairs
 * are serialized. Paint, clipping, gradients and repeated shapes may reference local IDs. */
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { say } from "../../../core/lang.js";
import { decodeXmlReferences } from "./definition-files.js";

const namespace = "http://www.w3.org/2000/svg";
const xlink = "http://www.w3.org/1999/xlink";
const elements = new Set("svg g defs path rect circle ellipse line polyline polygon use linearGradient radialGradient stop clipPath mask title desc".split(" "));
const presentation = new Set("fill stroke color opacity fill-opacity stroke-opacity fill-rule clip-rule stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset clip-path mask mask-type stop-color stop-opacity vector-effect display visibility".split(" "));
const geometry: Record<string, string> = {
  svg: "width height viewBox preserveAspectRatio version", path: "d pathLength", rect: "x y width height rx ry pathLength",
  circle: "cx cy r pathLength", ellipse: "cx cy rx ry pathLength", line: "x1 y1 x2 y2 pathLength",
  polyline: "points pathLength", polygon: "points pathLength", use: "x y href",
  linearGradient: "x1 y1 x2 y2 gradientUnits gradientTransform spreadMethod href",
  radialGradient: "fx fy fr cx cy r gradientUnits gradientTransform spreadMethod href", stop: "offset",
  clipPath: "clipPathUnits", mask: "x y width height maskUnits maskContentUnits",
};
const id = /^[A-Za-z_][\w.-]*$/;
const localPaint = /^url\(\s*(["']?)#([A-Za-z_][\w.-]*)\1\s*\)$/;
const number = "[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[Ee][+-]?[0-9]+)?";
const length = new RegExp(`^(${number})(px|mm|cm|in|pt|pc|q|%)?$`, "i");
const cssPixels: Readonly<Record<string, number>> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, q: 96 / 101.6 };
const plainValue = /^[a-zA-Z0-9#.%,+\-\s]+$/;
const color = /^(?:#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z][a-z0-9-]*|(?:rgb|rgba|hsl|hsla)\([0-9.,%+/\-\s]+\))$/i;
const transform = /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([0-9eE.,+\-\s]+\)[\s,]*)+$/;
const bad = () => new Error(say("SVG statique attendu : géométrie, couleurs et références locales uniquement.", "Expected static SVG geometry, colours and local references only."));
const dimensionError = (limit: number) => new Error(say(`Dimensions SVG attendues entre 1 et ${limit} pixels (width/height ou viewBox).`, `Expected SVG dimensions between 1 and ${limit} pixels (width/height or viewBox).`));
const illegalXmlCharacter = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
// XML normalizes literal CR in text, and all three whitespace characters in attribute values.
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;");
const escapeAttribute = (s: string) => escape(s).replace(/\n/g, "&#10;").replace(/\t/g, "&#9;");

interface Node {
  tag: string; attrs: Map<string, string>; children: Node[]; text: string; refs: string[];
}

function accept(node: Node, key: string, value: string): void {
  if (key === "id") {
    if (!id.test(value)) throw bad();
  } else if (key === "xmlns" && node.tag === "svg") {
    if (value !== namespace) throw bad();
  } else if (key === "xmlns:xlink" && node.tag === "svg") {
    if (value !== xlink) throw bad();
    return; // xlink:href is emitted in its modern spelling
  } else if (key === "transform" || key === "gradientTransform") {
    if (!transform.test(value)) throw bad();
  } else {
    if (key === "xlink:href") key = "href";
    if (!presentation.has(key) && !geometry[node.tag]?.split(" ").includes(key)) throw bad();
    if (key === "mask-type") {
      if (value !== "alpha" && value !== "luminance") throw bad();
    } else if (key === "href") {
      const target = value.slice(1);
      if (value[0] !== "#" || !id.test(target)) throw bad();
      node.refs.push(target);
    } else if (["fill", "stroke", "mask", "clip-path"].includes(key) && localPaint.test(value)) {
      const target = localPaint.exec(value)![2];
      node.refs.push(target);
      value = `url(#${target})`;
    } else if (["fill", "stroke", "color", "stop-color"].includes(key)) {
      if (!color.test(value)) throw bad();
    } else if (key === "mask" || key === "clip-path") {
      if (value !== "none") throw bad();
    } else if (!plainValue.test(value)) throw bad();
  }
  node.attrs.set(key, value);
}

/** With DTDs excluded, standalone XML has five named entities and legal XML 1.0 character references.
 * Decode exactly once, after parsing markup and before checking the resulting attribute or text. */
function xmlValue(raw: string): string {
  if (/&(?!amp;|apos;|quot;|lt;|gt;|#(?:x[0-9a-fA-F]+|[0-9]+);)/.test(raw)) throw bad();
  for (const ref of raw.matchAll(/&#(x[0-9a-fA-F]+|[0-9]+);/g)) {
    const cp = ref[1][0] === "x" ? parseInt(ref[1].slice(1), 16) : Number(ref[1]);
    if (cp > 0x10ffff || illegalXmlCharacter.test(String.fromCodePoint(cp))) throw bad();
  }
  return decodeXmlReferences(raw);
}

function record(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function readNode(raw: unknown, ids: Map<string, Node>, root: boolean): Node {
  if (!record(raw)) throw bad();
  const entries = Object.entries(raw);
  const parts = entries.filter(([key]) => key !== ":@");
  if (parts.length !== 1) throw bad();
  const [tag, children] = parts[0];
  if (!elements.has(tag) || (tag === "svg") !== root || !Array.isArray(children)) throw bad();
  const attrs: unknown = entries.find(([key]) => key === ":@")?.[1];
  const node: Node = { tag, attrs: new Map(), children: [], text: "", refs: [] };
  let style: string | undefined;
  if (record(attrs)) for (const [key, val] of Object.entries(attrs)) {
    if (typeof val !== "string") throw bad();
    const value = xmlValue(val);
    if (key === "style") style = value;
    else accept(node, key, value.trim());
  }
  if (style) for (const declaration of style.split(";")) {
    if (!declaration.trim()) continue;
    const [rawKey, rawValue, extra] = declaration.split(":");
    const key = rawKey.trim();
    if (!presentation.has(key) || !rawValue || extra !== undefined) throw bad();
    accept(node, key, rawValue.trim());
  }
  const name = node.attrs.get("id");
  if (name) {
    if (ids.has(name)) throw bad();
    ids.set(name, node);
  }
  for (const child of children) {
    const txt: unknown = record(child) ? child["#text"] : undefined;
    if (typeof txt === "string") {
      const value = xmlValue(txt);
      if (tag === "title" || tag === "desc") node.text += value;
      else if (value.trim()) throw bad();
    } else node.children.push(readNode(child, ids, false));
  }
  return node;
}

/** Bound the expanded rendering graph too: a tiny document can repeatedly reference the same group. */
function checkReferences(root: Node, ids: Map<string, Node>): void {
  interface Extent { cost: number; height: number }
  const completed = new Map<Node, Extent>();
  const active = new Set<Node>();
  function extent(node: Node): Extent {
    if (active.has(node) || active.size >= 64) throw bad();
    const cached = completed.get(node);
    if (cached) {
      if (active.size + cached.height > 64) throw bad();
      return cached;
    }
    active.add(node);
    const result = { cost: 1 + Math.ceil(((node.attrs.get("d") ?? "").length + (node.attrs.get("points") ?? "").length) / 64), height: 1 };
    const include = (child: Node) => {
      const next = extent(child);
      result.height = Math.max(result.height, 1 + next.height);
      result.cost += next.cost;
      if (result.cost > 32768) throw bad();
    };
    for (const child of node.children) include(child);
    for (const target of node.refs) {
      const child = ids.get(target);
      if (!child) throw bad();
      include(child);
    }
    active.delete(node);
    completed.set(node, result);
    return result;
  }
  extent(root);
}

function dimensions(attrs: Map<string, string>, limit: number): { width: number; height: number } {
  const box = attrs.get("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (box && (box.length !== 4 || box.some((v) => !Number.isFinite(v)) || box[2] <= 0 || box[3] <= 0)) throw dimensionError(limit);
  const pixels = (key: "width" | "height", natural?: number) => {
    const value = attrs.get(key);
    if (value === undefined) return undefined;
    const found = length.exec(value);
    if (!found || Number(found[1]) <= 0 || (found[2] === "%" && !natural)) throw dimensionError(limit);
    const unit = found[2]?.toLowerCase() ?? "px";
    return Number(found[1]) * (unit === "%" ? (natural ?? 0) / 100 : cssPixels[unit]);
  };
  let w = pixels("width", box?.[2]); let h = pixels("height", box?.[3]);
  if (box) {
    w ??= h === undefined ? box[2] : h * box[2] / box[3];
    h ??= w * box[3] / box[2];
  }
  if (w === undefined || h === undefined || !Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || w > limit || h > limit) throw dimensionError(limit);
  return { width: w, height: h };
}

function render(node: Node): string {
  const attrs = Array.from(node.attrs, ([k, v]) => ` ${k}="${escapeAttribute(v)}"`).join("");
  return node.text || node.children.length
    ? `<${node.tag}${attrs}>${escape(node.text)}${node.children.map(render).join("")}</${node.tag}>`
    : `<${node.tag}${attrs}/>`;
}

export function readGoboSvg(input: Buffer, limit: number): { bytes: Buffer; width: number; height: number } {
  let xml: string;
  try {
    xml = new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    throw bad();
  }
  if (illegalXmlCharacter.test(xml)) throw bad();
  const document = xml.replace(/^<\?xml\s[^?]*\?>/, "");
  if (/<\?|<!(?!\-\-)/.test(document) || XMLValidator.validate(xml) !== true) throw bad();
  let elementCount = 0;
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: "", parseTagValue: false,
    parseAttributeValue: false, processEntities: false, trimValues: false, ignoreDeclaration: true, maxNestedTags: 48,
    updateTag: (tag) => {
      if (++elementCount > 4096) throw bad();
      return tag;
    },
  });
  const parsed: unknown = parser.parse(xml);
  if (!Array.isArray(parsed) || parsed.length !== 1) throw bad();
  const ids = new Map<string, Node>();
  const root = readNode(parsed[0], ids, true);
  const { width, height } = dimensions(root.attrs, limit);
  root.attrs.set("xmlns", namespace);
  // Preserve explicit absolute dimensions, including fractions and units, for the original viewport.
  // Only percentages and dimensions inferred from viewBox need to be made independent of the host.
  for (const [name, px] of [["width", width], ["height", height]] as const) {
    const original = root.attrs.get(name);
    if (!original || original.endsWith("%")) root.attrs.set(name, String(px));
  }
  checkReferences(root, ids);
  return { bytes: Buffer.from(render(root)), width: Math.ceil(width), height: Math.ceil(height) };
}
