import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
// vite is the web workspace's own build tool (web/package.json), hoisted at the root: no second bundler for one spec
// eslint-disable-next-line import-x/no-extraneous-dependencies
import { build } from "vite";

/**
 * Two windows (components/Modal.tsx) mounted in the same render, one inside the other: no page of the app opens two at
 * once, so a small page built here from the real Modal mounts them. The window inside is the one on top, whatever the
 * order React runs their effects in (the child's first): it gets the focus, the keys, and is painted over the other one.
 */
const web = fileURLToPath(new URL("../../web/", import.meta.url));
const modal = fileURLToPath(new URL("../../web/src/components/Modal.tsx", import.meta.url));

/** `window.mount(editors)`: a button « Ouvrir » that opens both windows at once; `editors` gives them no `onClose`, each
 * answering back and Escape with `useModalBack` (an editor that holds a draft), else both are quick choices. */
const harness = `
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal, useModalBack } from ${JSON.stringify(modal)};
window.shut = [];
function Back({ name, done }) {
  useModalBack(() => { window.shut.push(name); done(); });
  return null;
}
function Window({ name, editors, done, children }) {
  return h(Modal, { label: name, onClose: editors ? undefined : () => { window.shut.push(name); done(); } },
    editors ? h(Back, { name, done }) : null,
    h("h2", null, name),
    h("button", { type: "button" }, "Champ " + name),
    h("button", { type: "button" }, "Autre " + name),
    children);
}
function App({ editors }) {
  const [open, setOpen] = useState(false);
  const [inner, setInner] = useState(true);
  return h("main", null,
    h("button", { type: "button", onClick: () => { setInner(true); setOpen(true); } }, "Ouvrir"),
    open ? h(Window, { name: "parent", editors, done: () => setOpen(false) },
      inner ? h(Window, { name: "enfant", editors, done: () => setInner(false) }) : null) : null);
}
window.mount = (editors) => createRoot(document.getElementById("app")).render(h(App, { editors }));
`;

let script: string | undefined;
async function bundle(): Promise<string> {
  if (script) return script;
  const out = await build({
    root: web,
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [{ name: "modal-harness", resolveId: (id: string) => (id === "virtual:modal-harness" ? "\0modal-harness" : null), load: (id: string) => (id === "\0modal-harness" ? harness : null) }],
    build: { write: false, minify: false, rollupOptions: { input: "virtual:modal-harness", output: { format: "iife" } } },
  });
  const chunk = (Array.isArray(out) ? out[0]! : out as { output: unknown[] }).output.find((c): c is { type: "chunk"; code: string } => (c as { type: string }).type === "chunk");
  if (!chunk) throw new Error("the harness was not built");
  return (script = chunk.code);
}

/** The harness page, served on the app's origin with the app's own stylesheet (the windows' real layout and layers). */
async function open(page: Page, editors: boolean): Promise<void> {
  const index = await (await page.request.get("/")).text();
  const styles = [...index.matchAll(/<link rel="stylesheet"[^>]*>/g)].map(([link]) => link).join("");
  const code = await bundle();
  await page.route("**/__modal-stack.html", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="fr"><head><meta charset="utf-8">${styles}</head><body><div id="app"></div><script>${code.replace(/<\/script/g, "<\\/script")}</script></body></html>` }));
  await page.goto("/__modal-stack.html");
  await page.evaluate((e) => (window as unknown as { mount: (editors: boolean) => void }).mount(e), editors);
}

const closed = (page: Page) => page.evaluate(() => (window as unknown as { shut: string[] }).shut);
/** What is painted at the centre of `name`: the element there must be inside it (not the other window's backdrop). */
const paintedOver = (page: Page, name: string) => page.getByRole("button", { name }).evaluate((el) => {
  const box = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
});

for (const editors of [false, true]) {
  test(`two windows opened in one render: the inner one is on top (${editors ? "editors with useModalBack" : "quick choices"})`, async ({ page }) => {
    await open(page, editors);
    const opener = page.getByRole("button", { name: "Ouvrir" });
    await opener.click();
    const parent = page.getByRole("dialog", { name: "parent", exact: true });
    const child = page.getByRole("dialog", { name: "enfant", exact: true });
    await expect(child).toBeVisible();
    // the focus starts in the window on top, and Tab goes round inside it only
    await expect(child.getByRole("button", { name: "Champ enfant" })).toBeFocused();
    expect(await paintedOver(page, "Champ enfant"), "the inner window is painted over the outer one").toBe(true);
    await page.keyboard.press("Tab");
    await expect(child.getByRole("button", { name: "Autre enfant" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(child.getByRole("button", { name: "Champ enfant" })).toBeFocused();
    // Escape closes the inner window only, and the focus goes back into the outer one
    await page.keyboard.press("Escape");
    await expect(child).toHaveCount(0);
    await expect(parent).toBeVisible();
    expect(await closed(page)).toEqual(["enfant"]);
    await expect.poll(() => parent.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    // then the outer one, and the focus goes back to what opened them
    await page.keyboard.press("Escape");
    await expect(parent).toHaveCount(0);
    expect(await closed(page)).toEqual(["enfant", "parent"]);
    await expect(opener).toBeFocused();
  });
}
