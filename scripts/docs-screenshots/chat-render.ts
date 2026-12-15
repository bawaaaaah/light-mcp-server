/**
 * Draws a conversation step as an image: a neutral chat layout (it imitates no product), in a light and a dark variant.
 * The page is plain HTML rendered by the Chromium already installed; nothing here knows how the steps were produced.
 */
import type { Badge, Block, Step, ToolRow } from "./transcript.js";

export type Theme = "light" | "dark";

export const NOTE = "Illustration. The person's messages and the assistant's comments are written by hand. Every tool call shown really ran against the server, which drives a simulated Art-Net node; the figures in the comments come from the replies and from the node.";

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** A colour written as #rrggbb gets a small swatch before it, so the reader sees the colour and not only its code. */
const withSwatches = (escaped: string): string => escaped.replace(/#([0-9a-fA-F]{6})\b/g, (code, hex: string) => `<span class="sw" style="background:#${hex}"></span>${code}`);

const BADGES: Record<Badge, { label: string; cls: string }> = {
  verified: { label: "written · read back ✓", cls: "verified" },
  read: { label: "read only", cls: "read" },
  set: { label: "set (not read back)", cls: "set" },
  "dry-run": { label: "dry run · nothing written", cls: "dry" },
};

const CSS = `
:root { --bg:#f3f4f7; --card:#ffffff; --ink:#1b1f27; --muted:#5d6676; --line:#d9dde5; --user:#dfe5f1; --code:#eef0f5; --ok:#17643a; --okbg:#dff3e6; --fix:#9b1c1c; --fixbg:#fbe4e4; --miss:#8a5a00; --missbg:#fdf0d0; --dry:#1d4f91; --drybg:#e0ecfb; --setbg:#f6e6c8; --set:#7a4b00; --readbg:#e8eaef; --node:#4b3a8a; --nodebg:#ece6fa; }
.dark { --bg:#14171c; --card:#1c2027; --ink:#e7eaf0; --muted:#98a1b3; --line:#2f3541; --user:#2a3142; --code:#242934; --ok:#7bd9a0; --okbg:#173a27; --fix:#ff9b9b; --fixbg:#46201f; --miss:#f0c36b; --missbg:#46371a; --dry:#8ec1ff; --drybg:#1b3350; --setbg:#4a3a1a; --set:#f0c36b; --readbg:#2a303b; --node:#c3b3ff; --nodebg:#2f2850; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 "Inter","Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif; }
main { width:880px; padding:24px 28px 28px; }
.note { font-size:12.5px; color:var(--muted); border:1px solid var(--line); border-radius:8px; padding:8px 12px; background:var(--card); margin-bottom:18px; }
.step { font-size:12px; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); margin:0 0 12px; }
.user { display:flex; justify-content:flex-end; margin:0 0 16px; }
.bubble { max-width:84%; background:var(--user); border-radius:14px 14px 4px 14px; padding:10px 14px; }
.bubble p { margin:0; }
.quote { margin-top:10px; border-left:3px solid var(--muted); padding:4px 0 4px 12px; font-size:14px; color:var(--ink); background:transparent; }
.quote .tag { display:block; font-size:11.5px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); margin-bottom:2px; }
.quote div { margin:0; }
.who { font-size:12px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); margin:0 0 6px; }
.assistant { margin:0 0 16px; }
.assistant p { margin:0 0 8px; }
.tools { background:var(--card); border:1px solid var(--line); border-radius:10px; margin:0 0 12px; }
.row { display:grid; grid-template-columns:230px 1fr; gap:4px 12px; padding:8px 12px; border-top:1px solid var(--line); align-items:start; }
.row:first-child { border-top:0; }
.name { font:600 12.5px/1.4 "JetBrains Mono","DejaVu Sans Mono",ui-monospace,Menlo,Consolas,monospace; overflow-wrap:anywhere; }
.count { color:var(--muted); font-weight:400; }
.sw { display:inline-block; width:12px; height:12px; border-radius:3px; margin-right:5px; vertical-align:-1px; border:1px solid rgba(128,128,128,.5); }
.summary { font-size:13.5px; color:var(--ink); overflow-wrap:anywhere; }
.badge { display:inline-block; font:600 11px/1 system-ui,sans-serif; padding:3px 7px; border-radius:999px; margin-right:8px; vertical-align:1px; white-space:nowrap; }
.verified { background:var(--okbg); color:var(--ok); } .read { background:var(--readbg); color:var(--muted); } .set { background:var(--setbg); color:var(--set); } .dry { background:var(--drybg); color:var(--dry); } .nodeb { background:var(--nodebg); color:var(--node); }
ul.findings { list-style:none; padding:0; margin:0 0 10px; }
ul.findings li { display:grid; grid-template-columns:76px 1fr; gap:10px; padding:5px 0; align-items:start; }
.mark { font:700 11px/1 system-ui,sans-serif; text-transform:uppercase; letter-spacing:.04em; padding:4px 0; border-radius:6px; text-align:center; }
.mark.ok { background:var(--okbg); color:var(--ok); } .mark.fix { background:var(--fixbg); color:var(--fix); } .mark.missing { background:var(--missbg); color:var(--miss); }
.doc { background:var(--card); border:1px solid var(--line); border-radius:10px; margin:0 0 14px; overflow:hidden; }
.doc h4 { margin:0; padding:8px 14px; font-size:12.5px; color:var(--muted); background:var(--code); border-bottom:1px solid var(--line); font-weight:600; }
.doc .body { padding:12px 14px; font-size:13.5px; }
.doc table { border-collapse:collapse; width:100%; font-size:13px; margin:4px 0 6px; }
.doc th, .doc td { border:1px solid var(--line); padding:4px 8px; text-align:left; vertical-align:top; }
.doc th { background:var(--code); }
.doc td.r, .doc th.r { text-align:right; }
.doc h2 { font-size:16px; margin:10px 0 6px; } .doc h2:first-child { margin-top:0; }
.doc img { max-width:100%; display:block; background:#fff; border-radius:6px; }
`;

function inline(text: string): string {
  return withSwatches(escapeHtml(text)).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/** A small Markdown reader for what the exports contain: headings, tables, lists, plain lines. */
export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\|/.test(line)) {
      const table: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        table.push(lines[i].trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()));
        i++;
      }
      i--;
      const align = table[1]?.every((c) => /^:?-+:?$/.test(c)) ? table[1].map((c) => (c.endsWith(":") ? "r" : "")) : [];
      const head = table[0];
      const bodyRows = align.length ? table.slice(2) : table.slice(1);
      out.push(`<table><thead><tr>${head.map((c, k) => `<th class="${align[k] ?? ""}">${inline(c)}</th>`).join("")}</tr></thead><tbody>${bodyRows.map((r) => `<tr>${r.map((c, k) => `<td class="${align[k] ?? ""}">${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
    } else if (line.startsWith("## ")) out.push(`<h2>${inline(line.slice(3))}</h2>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  return out.join("\n");
}

function toolRow(row: ToolRow): string {
  const badge = row.node ? { label: "node readout", cls: "nodeb" } : BADGES[row.badge];
  const name = row.tool;
  return `<div class="row"><div class="name">${escapeHtml(name)}${row.count > 1 ? ` <span class="count">×${row.count}</span>` : ""}</div><div class="summary"><span class="badge ${badge.cls}">${badge.label}</span>${withSwatches(escapeHtml(row.summary))}</div></div>`;
}

function block(item: Block): string {
  if (item.kind === "tools") return `<div class="tools">${item.rows.map(toolRow).join("")}</div>`;
  const text = item.paragraphs.map((p) => `<p>${inline(p)}</p>`).join("");
  const list = item.list ? `<ul class="findings">${item.list.map((l) => `<li><span class="mark ${l.mark}">${{ ok: "OK", fix: "To fix", missing: "Missing", plain: "" }[l.mark]}</span><span>${inline(l.text)}</span></li>`).join("")}</ul>` : "";
  return `${text}${list}`;
}

export function stepHtml(step: Step, number: number, total: number, theme: Theme): string {
  const quote = step.pasted ? `<div class="quote"><span class="tag">Pasted message</span>${step.pasted.map((l) => `<div>${inline(l)}</div>`).join("")}</div>` : "";
  const docs = (step.document ?? []).map((d) => `<div class="doc"><h4>${escapeHtml(d.title)}</h4><div class="body">${d.kind === "svg" ? `<img alt="" src="data:image/svg+xml;base64,${Buffer.from(d.content).toString("base64")}">` : markdownToHtml(d.content)}</div></div>`).join("");
  return `<!doctype html><html lang="en" class="${theme}"><head><meta charset="utf-8"><style>${CSS}</style></head><body><main>
<div class="note">${escapeHtml(NOTE)}</div>
<p class="step">Step ${number} of ${total} · ${escapeHtml(step.title)}</p>
<div class="user"><div class="bubble"><p>${inline(step.user)}</p>${quote}</div></div>
<div class="assistant"><p class="who">Assistant</p>${step.blocks.map(block).join("")}${docs}</div>
</main></body></html>`;
}
