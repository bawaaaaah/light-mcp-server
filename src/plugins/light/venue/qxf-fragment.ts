/** Targeted edits of one QXF element. The scanner supplies the byte-preserving source slices;
 * moving a row moves its whole element, including children or attributes the editor does not know. */
import { decodeXmlReferences } from "./definition-files.js";
import { childrenNamed, escapeAttr, setAttr, type Edit, type XmlElement } from "./qxf-xml.js";

interface TextPart {
  start: number;
  end: number;
  value: string;
}

export class QxfFragment {
  private readonly edits: Edit[] = [];
  private readonly inserted: string[] = [];
  constructor(
    readonly tag: string,
    private readonly xml: string,
    readonly node: XmlElement | undefined,
    private readonly entities: Readonly<Record<string, string>>,
  ) {}

  children(tag: string): QxfFragment[] {
    return this.node ? childrenNamed(this.node, tag).map((node) => new QxfFragment(tag, this.xml, node, this.entities)) : [];
  }

  attr(name: string, trim = true): string | undefined {
    const found = this.node?.attrs.find((attribute) => attribute.name === name);
    return found && decodeXmlReferences(trim ? found.raw.trim() : found.raw, this.entities);
  }

  setAttr(name: string, value: string | undefined, trim = true): void {
    if (this.attr(name, trim) === value) return;
    if (!this.node) {
      if (value !== undefined) this.edits.push({ at: 0, end: 0, text: ` ${name}="${escapeAttr(value)}"` });
      return;
    }
    if (value !== undefined) this.edits.push(setAttr(this.node, name, value));
    else {
      const old = this.node.attrs.find((attribute) => attribute.name === name);
      if (old) this.edits.push({ at: old.start, end: old.valueEnd + 1, text: "" });
    }
  }

  instructions(target: string): string[] {
    return (this.node?.instructions ?? []).filter((i) => i.target === target).map((i) => this.xml.slice(i.start, i.end));
  }

  setInstruction(target: string, content: string): void {
    const found = this.node?.instructions?.find((i) => i.target === target);
    if (found) this.edits.push({ at: found.start, end: found.end, text: content });
    else this.append(content);
  }

  /** Direct text only. Comments, processing instructions and nested vendor elements retain their own slots. */
  private textParts(): TextPart[] {
    if (!this.node || this.node.selfClosing) return [];
    const parts: TextPart[] = [];
    let start = this.node.openEnd;
    const gap = (end: number) => {
      const content = this.xml.slice(start, end);
      for (const match of content.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|[^<]+/g)) {
        const raw = match[0];
        if (raw.startsWith("<!--") || raw.startsWith("<?")) continue;
        parts.push({ start: start + match.index, end: start + match.index + raw.length, value: match[1] ?? decodeXmlReferences(raw, this.entities) });
      }
    };
    for (const child of this.node.children) {
      gap(child.start);
      start = child.end;
    }
    gap(this.node.closeStart);
    return parts;
  }

  text(): string {
    return this.textParts().map((part) => part.value).join("").trim();
  }

  setText(value: string): void {
    if (this.text() === value) return;
    const parts = this.textParts();
    // Escaping > also protects a literal CDATA terminator if a user enters one in a label.
    const escaped = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;");
    if (!parts.length) this.append(escaped);
    for (const [index, part] of parts.entries()) this.edits.push({ at: part.start, end: part.end, text: index === 0 ? escaped : "" });
  }

  private append(text: string, before: string[] = []): void {
    const next = this.node?.children.find((child) => before.includes(child.name));
    if (next) this.edits.push({ at: next.start, end: next.start, text });
    else this.inserted.push(text);
  }

  /** Replace the old slots of one tag in order; leave all XML between those slots exactly where it was. */
  rows<T>(
    tag: string, rows: readonly T[], source: (row: T) => number | undefined,
    edit: (node: QxfFragment, row: T, index: number) => void, before: string[] = [],
  ): void {
    const originals = this.children(tag);
    const output = rows.map((row, index) => {
      const origin = source(row);
      const fragment = new QxfFragment(tag, this.xml, origin === undefined ? undefined : originals[origin]?.node, this.entities);
      edit(fragment, row, index);
      return fragment.render();
    });
    for (const [index, old] of originals.entries()) {
      const node = old.node!;
      const text = output[index] ?? "";
      if (this.xml.slice(node.start, node.end) !== text) this.edits.push({ at: node.start, end: node.end, text });
    }
    if (output.length > originals.length) {
      const extra = output.slice(originals.length).join("");
      const last = originals.at(-1)?.node;
      if (last) this.edits.push({ at: last.end, end: last.end, text: extra });
      else this.append(extra, before);
    }
  }

  /** Edit a singleton without erasing further vendor occurrences, even if the standard only permits one. */
  child(tag: string, needed: boolean, edit: (child: QxfFragment) => void, before: string[] = [], template?: QxfFragment): void {
    const existing = this.children(tag)[0];
    if (!existing && !needed) return;
    const child = existing ?? new QxfFragment(tag, this.xml, template?.node, this.entities);
    edit(child);
    let text = child.render();
    // Removing a field removes its empty standard element. Keep even a comment or a single vendor attribute.
    if (existing?.node && !needed && text !== this.xml.slice(existing.node.start, existing.node.end) &&
      new RegExp(`^<${tag}\\s*(?:/>|>\\s*</${tag}>)$`).test(text)) text = "";
    if (!existing?.node) this.append(text, before);
    else if (this.xml.slice(existing.node.start, existing.node.end) !== text) {
      this.edits.push({ at: existing.node.start, end: existing.node.end, text });
    }
  }

  render(): string {
    const added = this.inserted.join("");
    if (!this.node) {
      const open = `<${this.tag}${this.edits.map((edit) => edit.text).join("")}`;
      return added ? `${open}>${added}</${this.tag}>` : `${open}/>`;
    }
    const edits = this.edits.slice();
    if (added) {
      if (this.node.selfClosing) edits.push({ at: this.node.openEnd - 2, end: this.node.openEnd, text: `>${added}</${this.tag}>` });
      else edits.push({ at: this.node.closeStart, end: this.node.closeStart, text: added });
    }
    // Stable sort keeps multiple insertions at the same position in their requested order.
    edits.sort((a, b) => a.at - b.at || a.end - b.end);
    let start = this.node.start;
    const chunks: string[] = [];
    for (const edit of edits) {
      chunks.push(this.xml.slice(start, edit.at), edit.text);
      start = edit.end;
    }
    chunks.push(this.xml.slice(start, this.node.end));
    return chunks.join("");
  }
}

export function numberAttr(node: QxfFragment, key: string, value: number | undefined): void {
  const old = node.attr(key);
  if (value !== undefined && old !== undefined && Number(old) === value) return;
  node.setAttr(key, value?.toString());
}
