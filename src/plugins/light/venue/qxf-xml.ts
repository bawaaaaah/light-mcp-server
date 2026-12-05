import { decodeXmlReferences } from "./definition-files.js";

// ---- a minimal XML scanner: element positions, enough to edit a .qxf in place

export interface XmlAttr {
  name: string;
  /** Raw value (entities not decoded) and where it sits, quotes excluded. */
  start: number;
  raw: string;
  valueStart: number;
  valueEnd: number;
}

export interface XmlElement {
  name: string;
  attrs: XmlAttr[];
  /** `<` of the start tag; just after the last attribute; just after the start tag's `>`. */
  start: number;
  attrsEnd: number;
  openEnd: number;
  /** `<` of the end tag (= openEnd for a self-closing one); just after the element. */
  closeStart: number;
  end: number;
  /** Written `<X/>`: no end tag, no content. */
  selfClosing: boolean;
  children: XmlElement[];
  instructions?: { target: string; start: number; end: number }[];
}

/**
 * An attribute's value as the import reads it (qxf-import.ts): trimmed, the five predefined entities and the numeric
 * character references decoded in one pass by the import's own function (`decodeXmlReferences`; HTML's named
 * entities stay as written on both sides). Names compared through this match those of the parsed definition; a
 * DOCTYPE's own entities do not, and what is then not written is caught when the file is read again.
 */
const decode = (s: string): string => decodeXmlReferences(s.trim());
export const escapeAttr = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");

const NAME_RE = /[^\s/>=]+/y;
const ATTR_RE = /\s+([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/y;

/** The elements of an XML text, nested; comments, CDATA, processing instructions and the DOCTYPE skipped. Throws on a broken nesting. */
export function scan(xml: string, instruction?: (start: number, end: number) => void): XmlElement[] {
  const roots: XmlElement[] = [];
  const stack: XmlElement[] = [];
  let i = xml.indexOf("<");
  const skipTo = (marker: string, from: number) => {
    const at = xml.indexOf(marker, from);
    if (at < 0) throw new Error("unterminated markup");
    return at + marker.length;
  };
  while (i >= 0 && i < xml.length) {
    let next: number;
    if (xml.startsWith("<!--", i)) next = skipTo("-->", i + 4);
    else if (xml.startsWith("<![CDATA[", i)) next = skipTo("]]>", i + 9);
    else if (xml.startsWith("<?", i)) {
      next = skipTo("?>", i + 2);
      const parent = stack.at(-1);
      if (parent) {
        const target = /^<\?([^?\s]+)/.exec(xml.slice(i, next))?.[1];
        if (target) (parent.instructions ??= []).push({ target, start: i, end: next });
      } else instruction?.(i, next);
    }
    else if (xml.startsWith("<!", i)) {
      // a DOCTYPE with an internal subset (`[ <!ENTITY …> ]`) ends at the `>` after its `]`
      const gt = skipTo(">", i + 2);
      const bracket = xml.indexOf("[", i);
      next = bracket >= 0 && bracket < gt ? skipTo(">", skipTo("]", bracket + 1)) : gt;
    }
    else if (xml[i + 1] === "/") {
      next = skipTo(">", i + 2);
      const name = xml.slice(i + 2, next - 1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new Error(`unexpected </${name}>`);
      open.closeStart = i;
      open.end = next;
    } else {
      NAME_RE.lastIndex = i + 1;
      const name = NAME_RE.exec(xml)?.[0];
      if (!name) throw new Error("bad tag");
      let at = NAME_RE.lastIndex;
      const attrs: XmlAttr[] = [];
      for (;;) {
        ATTR_RE.lastIndex = at;
        const m = ATTR_RE.exec(xml);
        if (!m) break;
        const quoted = m[2]!;
        const valueEnd = ATTR_RE.lastIndex - 1;
        attrs.push({ start: at, name: m[1]!, raw: quoted.slice(1, -1), valueStart: valueEnd - (quoted.length - 2), valueEnd });
        at = ATTR_RE.lastIndex;
      }
      const attrsEnd = at;
      const close = /\s*(\/?)>/y;
      close.lastIndex = at;
      const c = close.exec(xml);
      if (!c) throw new Error(`bad tag <${name}>`);
      next = close.lastIndex;
      const el: XmlElement = { name, attrs, start: i, attrsEnd, openEnd: next, closeStart: next, end: next, selfClosing: !!c[1], children: [] };
      (stack.at(-1)?.children ?? roots).push(el);
      if (!c[1]) stack.push(el);
    }
    i = xml.indexOf("<", next);
  }
  if (stack.length) throw new Error(`unclosed <${stack.at(-1)!.name}>`);
  return roots;
}

export const attr = (el: XmlElement, name: string): string | undefined => {
  const a = el.attrs.find((x) => x.name === name);
  return a ? decode(a.raw) : undefined;
};
export const childrenNamed = (el: XmlElement, name: string): XmlElement[] => el.children.filter((c) => c.name === name);

export interface Edit {
  at: number;
  end: number;
  text: string;
}

/** Sets an attribute: its value replaced where it is, or appended after the last attribute. */
export function setAttr(el: XmlElement, name: string, value: string): Edit {
  const a = el.attrs.find((x) => x.name === name);
  return a ? { at: a.valueStart, end: a.valueEnd, text: escapeAttr(value) } : { at: el.attrsEnd, end: el.attrsEnd, text: ` ${name}="${escapeAttr(value)}"` };
}
