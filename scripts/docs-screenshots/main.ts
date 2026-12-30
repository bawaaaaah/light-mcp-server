/**
 * Regenerates the documentation images: `npm run docs:screenshots [name ...]` (no name: everything; `--list`: the names).
 *
 * It starts a simulated Art-Net node and the real server routed to it, plays the example conversation through a real MCP client,
 * then photographs the dashboard on the state the conversation left. It also rewrites docs/examples/conversation.md and
 * docs/screenshots/manifest.json, and checks that every image of the documentation exists and carries its exact alternative text.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { stepHtml, type Theme } from "./chat-render.js";
import { McpSession } from "./mcp-session.js";
import { PAGE_SHOTS, takeShots } from "./pages.js";
import { Runtime, TOKEN, REPO, chromiumPath, checkPrerequisites } from "./runtime.js";
import { playConversation, prepare } from "./scenario.js";
import type { Conversation, Step } from "./transcript.js";
import { conversationMarkdown, stepAlt, stepImage } from "./conversation-doc.js";

const OUT = join(REPO, "docs", "screenshots");
const THEMES: Theme[] = ["light", "dark"];

/** Every name the command accepts: `conversation`, `conversation-<step>`, `ui`, `ui-<page>`. */
function allNames(steps?: Step[]): string[] {
  const stepIds = steps?.map((s) => s.id) ?? ["setup", "opening", "front-level", "songs", "check", "fix", "sheet", "doors", "stage"];
  return ["conversation", ...stepIds.map((id) => `conversation-${id}`), "ui", ...PAGE_SHOTS.map((p) => `ui-${p.name}`)];
}

async function renderChat(conversation: Conversation, wanted: (id: string) => boolean): Promise<Record<string, string>> {
  const alts: Record<string, string> = {};
  const browser = await chromium.launch({ executablePath: chromiumPath(), args: ["--no-sandbox"] });
  try {
    const context = await browser.newContext({ viewport: { width: 880, height: 600 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const total = conversation.steps.length;
    for (const [index, step] of conversation.steps.entries()) {
      for (const theme of THEMES) {
        const file = stepImage(index, step, theme);
        alts[file] = stepAlt(index, step, theme);
        if (!wanted(step.id)) continue;
        await page.setContent(stepHtml(step, index + 1, total, theme), { waitUntil: "load" });
        const height = await page.evaluate(() => Math.ceil(document.querySelector("main")!.getBoundingClientRect().height));
        await page.setViewportSize({ width: 880, height });
        await page.screenshot({ path: join(OUT, file), clip: { x: 0, y: 0, width: 880, height } });
        console.log(`  ${file} (${height} px high)`);
      }
    }
  } finally {
    await browser.close();
  }
  return alts;
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name.startsWith(".") || name.startsWith("__NO_COMMIT__")) return [];
    return statSync(path).isDirectory() ? markdownFiles(path) : name.endsWith(".md") ? [path] : [];
  });
}

/** The alternative text as a reader gets it: the entities an HTML attribute needs are undone. */
function unescapeAttribute(text: string): string {
  return text.replace(/&quot;/g, "\"").replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Every image of the documentation that points into docs/screenshots must exist and say exactly what the manifest says. */
function checkDocs(manifest: Record<string, string>): void {
  const problems: string[] = [];
  const image = /!\[([^\]]*)\]\(([^)\s]+screenshots\/([^)\s/]+\.png))\)/g;
  for (const file of [join(REPO, "README.md"), ...markdownFiles(join(REPO, "docs"))]) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(image)) {
      const [, alt, link, name] = m;
      const where = relative(REPO, file);
      const target = resolve(file, "..", link);
      try { statSync(target); } catch { problems.push(`${where}: ${link} does not exist`); continue; }
      if (!(name in manifest)) problems.push(`${where}: ${name} is not in the manifest`);
      else if (manifest[name] !== alt) problems.push(`${where}: the alternative text of ${name} differs from the manifest (${JSON.stringify(manifest[name])})`);
    }
  }
  const html = /<img alt="([^"]*)" src="([^"]+screenshots\/([^"/]+\.png))"/g;
  const srcset = /srcset="([^"]+screenshots\/([^"/]+\.png))"/g;
  for (const file of [join(REPO, "README.md"), ...markdownFiles(join(REPO, "docs"))]) {
    const text = readFileSync(file, "utf8");
    const where = relative(REPO, file);
    for (const m of text.matchAll(html)) {
      const [, rawAlt, link, name] = m;
      const alt = unescapeAttribute(rawAlt);
      try { statSync(resolve(file, "..", link)); } catch { problems.push(`${where}: ${link} does not exist`); continue; }
      if (manifest[name] !== alt) problems.push(`${where}: the alternative text of ${name} differs from the manifest`);
    }
    for (const m of text.matchAll(srcset)) {
      try { statSync(resolve(file, "..", m[1])); } catch { problems.push(`${where}: ${m[1]} does not exist`); }
    }
  }
  if (problems.length) throw new Error(`Documentation images out of step:\n- ${problems.join("\n- ")}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--list")) { console.log(allNames().join("\n")); return; }
  const unknown = args.filter((a) => !allNames().includes(a));
  if (unknown.length) throw new Error(`Unknown name(s): ${unknown.join(", ")}. Run with --list to see them.`);
  const wants = (name: string, group: string): boolean => args.length === 0 || args.includes(name) || args.includes(group);

  checkPrerequisites();
  mkdirSync(OUT, { recursive: true });
  const runtime = new Runtime();
  let session: McpSession | undefined;
  try {
    console.log("Starting the simulated node and the server…");
    await runtime.start(join(REPO, "scripts", "docs-screenshots", "fixtures"));
    session = new McpSession(`${runtime.baseUrl}/mcp`, TOKEN);
    await session.connect();
    const node = runtime.node!;
    await prepare({ s: session, node });
    console.log("Playing the conversation…");
    const conversation = await playConversation({ s: session, node });
    console.log(`  ${conversation.facts.listedCalls} listed tool calls (${conversation.facts.toolCalls} sent), ${conversation.facts.verifiedWrites} verified writes, ${conversation.facts.tools} tools on the server`);

    console.log("Drawing the conversation…");
    const alts = await renderChat(conversation, (id) => wants(`conversation-${id}`, "conversation"));
    const shots = PAGE_SHOTS.filter((p) => wants(`ui-${p.name}`, "ui"));
    if (shots.length) {
      console.log("Photographing the dashboard…");
      await takeShots(runtime.baseUrl, shots, OUT);
      for (const shot of shots) console.log(`  ui-${shot.name}.png`);
    }
    const manifest: Record<string, string> = { ...alts };
    for (const shot of PAGE_SHOTS) manifest[`ui-${shot.name}.png`] = shot.alt;
    writeFileSync(join(OUT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(REPO, "docs", "examples", "conversation.md"), conversationMarkdown(conversation));
    checkDocs(manifest);
    console.log("Done.");
  } finally {
    await session?.close().catch(() => undefined);
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
