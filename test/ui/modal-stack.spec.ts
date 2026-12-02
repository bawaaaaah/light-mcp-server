import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { build } from "vite";

/**
 * Two windows (components/Modal.tsx) mounted in the same render, one inside the other: no page of the app opens two at
 * once, so a small page built here from the real Modal mounts them. The window inside is the one on top, whatever the
 * order React runs their effects in (the child's first): it gets the focus, the keys, and is painted over the other one.
 */
const web = fileURLToPath(new URL("../../web/", import.meta.url));
const modal = fileURLToPath(new URL("../../web/src/components/Modal.tsx", import.meta.url));

/** How the two windows are made: a quick choice (`onClose`: Escape closes it) or an editor (no `onClose`: it answers back and
 * Escape with `useModalBack`, as one that holds a draft); `strict` mounts them under React's StrictMode, as the app does
 * (web/src/main.tsx), which takes every effect down and up again once. */
type Setup = { outer: "quick" | "editor"; inner: "quick" | "editor"; strict: boolean };

/** `window.mount(setup)`: a button « Ouvrir » that opens both windows at once; `window.closeOuter()` closes the outer one
 * (and so the inner one with it) from outside, as a page that drops its editor. */
const harness = `
import { createElement as h, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal, useModalBack } from ${JSON.stringify(modal)};
window.shut = [];
function Back({ name, done }) {
  useModalBack(() => { window.shut.push(name); done(); });
  return null;
}
function Window({ name, kind, done, children }) {
  const editor = kind === "editor";
  return h(Modal, { label: name, onClose: editor ? undefined : () => { window.shut.push(name); done(); } },
    editor ? h(Back, { name, done }) : null,
    h("h2", null, name),
    h("button", { type: "button" }, "Champ " + name),
    h("button", { type: "button" }, "Autre " + name),
    children);
}
function App({ outer, inner }) {
  const [open, setOpen] = useState(false);
  const [innerOpen, setInner] = useState(true);
  window.closeOuter = () => setOpen(false);
  return h("main", null,
    h("button", { type: "button", onClick: () => { setInner(true); setOpen(true); } }, "Ouvrir"),
    open ? h(Window, { name: "parent", kind: outer, done: () => setOpen(false) },
      innerOpen ? h(Window, { name: "enfant", kind: inner, done: () => setInner(false) }) : null) : null);
}
window.mount = ({ outer, inner, strict }) => {
  const app = h(App, { outer, inner });
  createRoot(document.getElementById("app")).render(strict ? h(StrictMode, null, app) : app);
};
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
  const result = Array.isArray(out) ? out[0] : out;
  if (!result || !("output" in result)) throw new Error("the harness build gave no output");
  const chunk = result.output.find((c) => c.type === "chunk");
  if (!chunk) throw new Error("the harness was not built");
  return (script = chunk.code);
}

/** The harness page, served on the app's origin with the app's own stylesheet (the windows' real layout and layers). */
async function open(page: Page, setup: Setup): Promise<void> {
  const index = await (await page.request.get("/")).text();
  const styles = [...index.matchAll(/<link rel="stylesheet"[^>]*>/g)].map(([link]) => link).join("");
  // without it nothing is laid out as in the app, and the painted-over check would pass on nothing
  expect(styles, "the app's stylesheet").not.toBe("");
  const code = await bundle();
  await page.route("**/__modal-stack.html", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="fr"><head><meta charset="utf-8">${styles}</head><body><div id="app"></div><script>${code.replace(/<\/script/g, "<\\/script")}</script></body></html>` }));
  await page.goto("/__modal-stack.html");
  await page.evaluate((s) => (window as unknown as { mount: (setup: Setup) => void }).mount(s), setup);
}

const closed = (page: Page) => page.evaluate(() => (window as unknown as { shut: string[] }).shut);
/** What is painted at the centre of `name`: the element there must be inside it (not the other window's backdrop). */
const paintedOver = (page: Page, name: string) => page.getByRole("button", { name }).evaluate((el) => {
  const box = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
});

const setups: Setup[] = [
  { outer: "quick", inner: "quick", strict: false },
  { outer: "editor", inner: "editor", strict: false },
  // an editor opened from a quick choice: the quick one must not keep the editor's Escape from it
  { outer: "quick", inner: "editor", strict: false },
  { outer: "quick", inner: "quick", strict: true },
  { outer: "editor", inner: "editor", strict: true },
];
const named = ({ outer, inner, strict }: Setup) => `${outer} holding ${inner}${strict ? ", StrictMode" : ""}`;

for (const setup of setups) {
  test(`two windows opened in one render: the inner one is on top (${named(setup)})`, async ({ page }) => {
    await open(page, setup);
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

for (const strict of [false, true]) {
  test(`two windows opened in one render, the outer one closed from outside: the focus goes back to the opener${strict ? " (StrictMode)" : ""}`, async ({ page }) => {
    await open(page, { outer: "quick", inner: "quick", strict });
    const opener = page.getByRole("button", { name: "Ouvrir" });
    await opener.click();
    const child = page.getByRole("dialog", { name: "enfant", exact: true });
    await expect(child.getByRole("button", { name: "Champ enfant" })).toBeFocused();
    await page.evaluate(() => (window as unknown as { closeOuter: () => void }).closeOuter());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
}
