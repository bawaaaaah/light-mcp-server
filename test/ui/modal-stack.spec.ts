import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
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
type Setup = { outer: "quick" | "editor"; inner: "quick" | "editor"; strict: boolean; /** « Ouvrir » is in a menu that closes when the windows open: the outer one's `returnFocus` is the row « Ligne » */ menu?: boolean; /** the inner window is opened later, by « Ouvrir enfant » in the outer one */ successive?: boolean };

/** `window.mount(setup)`: a button « Ouvrir » that opens both windows at once; `window.closeOuter()` closes the outer one
 * (and so the inner one with it) from outside, as a page that drops its editor; `window.spoilParentField(how)` makes the
 * outer one's first button unable to take the focus (`disabled`, `hidden`: visibility hidden, `inert`: under an inert
 * element); `window.disableInnerOpener()` disables « Ouvrir enfant». `window.keysSeen` lists the keys that reached the page (a listener on the window). */
const harness = `
import { createElement as h, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal, useModalBack } from ${JSON.stringify(modal)};
window.shut = [];
window.keysSeen = [];
window.addEventListener("keydown", (e) => window.keysSeen.push(e.key));
function Back({ name, done }) {
  useModalBack(() => { window.shut.push(name); done(); });
  return null;
}
function Window({ name, kind, done, returnFocus, spoiled, extra, children }) {
  const editor = kind === "editor";
  const field = h("button", { type: "button", disabled: spoiled === "disabled", style: spoiled === "hidden" ? { visibility: "hidden" } : undefined }, "Champ " + name);
  return h(Modal, { label: name, returnFocus, onClose: editor ? undefined : () => { window.shut.push(name); done(); } },
    editor ? h(Back, { name, done }) : null,
    h("h2", null, name),
    spoiled === "inert" ? h("div", { inert: true }, field) : field,
    h("button", { type: "button" }, "Autre " + name),
    extra,
    children);
}
function App({ outer, inner, menu, successive }) {
  const [open, setOpen] = useState(false);
  const [innerOpen, setInner] = useState(true);
  const [spoiled, spoil] = useState(undefined);
  const [openerDisabled, setOpenerDisabled] = useState(false);
  window.closeOuter = () => setOpen(false);
  window.spoilParentField = (how) => spoil(how);
  window.disableInnerOpener = () => setOpenerDisabled(true);
  const extra = successive ? h("button", { type: "button", disabled: openerDisabled, onClick: () => setInner(true) }, "Ouvrir enfant") : null;
  return h("main", null,
    h("button", { type: "button", id: "row" }, "Ligne"),
    menu && open ? null : h("button", { type: "button", onClick: () => { setInner(!successive); spoil(undefined); setOpenerDisabled(false); setOpen(true); } }, "Ouvrir"),
    open ? h(Window, { name: "parent", kind: outer, spoiled, extra, done: () => setOpen(false), returnFocus: menu ? () => document.getElementById("row") : undefined },
      innerOpen ? h(Window, { name: "enfant", kind: inner, done: () => setInner(false) }) : null) : null);
}
window.mount = ({ outer, inner, strict, menu, successive }) => {
  const app = h(App, { outer, inner, menu, successive });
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
/**
 * What is painted at the centre of `name`: the element there must be inside it, not the backdrop of the window `under`; and
 * that backdrop must cover the point too (laid out by the app's stylesheet, not one after the other in the page), else the
 * check would prove nothing.
 */
const paintedOver = (page: Page, name: string, under: string) => page.getByRole("button", { name }).evaluate((el, label) => {
  const box = el.getBoundingClientRect();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const backdrop = document.querySelector(`[role="dialog"][aria-label="${label}"]`)?.closest(".modal-backdrop")?.getBoundingClientRect();
  return { covered: !!backdrop && x >= backdrop.left && x <= backdrop.right && y >= backdrop.top && y <= backdrop.bottom, onTop: el.contains(document.elementFromPoint(x, y)) };
}, under);
const keysSeen = (page: Page) => page.evaluate(() => (window as unknown as { keysSeen: string[] }).keysSeen);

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
    expect(await paintedOver(page, "Champ enfant", "parent"), "the inner window is painted over the outer one").toEqual({ covered: true, onTop: true });
    if (setup.outer === "quick") {
      // a quick choice keeps the keys of the window it holds from the page, all but that window's Escape
      await page.keyboard.press("2");
      expect(await keysSeen(page), "a digit from the inner window reached the page").not.toContain("2");
    }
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

/** Makes the outer window's first button unable to take the focus, and waits until React has drawn it so. */
async function spoilParentField(page: Page, how: string): Promise<void> {
  await page.evaluate((h) => (window as unknown as { spoilParentField: (how: string) => void }).spoilParentField(h), how);
  const field = page.getByRole("dialog", { name: "parent", exact: true }).locator("button", { hasText: "Champ parent" });
  if (how === "disabled") await expect(field).toBeDisabled();
  else if (how === "hidden") await expect(field).toHaveCSS("visibility", "hidden");
  else await expect(page.locator("[inert] button", { hasText: "Champ parent" })).toHaveCount(1);
}

for (const how of ["disabled", "hidden", "inert"]) {
  test(`two windows opened in one render, the outer one's first control ${how} since: the focus goes back to its next one`, async ({ page }) => {
    await open(page, { outer: "quick", inner: "quick", strict: false });
    await page.getByRole("button", { name: "Ouvrir" }).click();
    const parent = page.getByRole("dialog", { name: "parent", exact: true });
    await expect(page.getByRole("button", { name: "Champ enfant" })).toBeFocused();
    await spoilParentField(page, how);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "enfant", exact: true })).toHaveCount(0);
    await expect(parent.getByRole("button", { name: "Autre parent" })).toBeFocused();
  });
}

for (const how of ["hidden", "inert"]) {
  test(`Tab goes round a window past a control ${how} in it`, async ({ page }) => {
    await open(page, { outer: "quick", inner: "quick", strict: false, successive: true });
    await page.getByRole("button", { name: "Ouvrir" }).click();
    const parent = page.getByRole("dialog", { name: "parent", exact: true });
    await spoilParentField(page, how);
    await parent.getByRole("button", { name: "Ouvrir enfant" }).focus();
    await page.keyboard.press("Tab");
    await expect(parent.getByRole("button", { name: "Autre parent" })).toBeFocused();
  });
}

test("a window opened from a button of another, both closed from outside: the focus goes back to what opened the outer one", async ({ page }) => {
  await open(page, { outer: "quick", inner: "quick", strict: false, successive: true });
  const opener = page.getByRole("button", { name: "Ouvrir" });
  await opener.click();
  await page.getByRole("button", { name: "Ouvrir enfant" }).click();
  await expect(page.getByRole("button", { name: "Champ enfant" })).toBeFocused();
  await page.evaluate(() => (window as unknown as { closeOuter: () => void }).closeOuter());
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("a window opened from a button of another, that button disabled since: the focus goes back into the outer window", async ({ page }) => {
  await open(page, { outer: "quick", inner: "quick", strict: false, successive: true });
  await page.getByRole("button", { name: "Ouvrir" }).click();
  await page.getByRole("button", { name: "Ouvrir enfant" }).click();
  await expect(page.getByRole("button", { name: "Champ enfant" })).toBeFocused();
  await page.evaluate(() => (window as unknown as { disableInnerOpener: () => void }).disableInnerOpener());
  const parent = page.getByRole("dialog", { name: "parent", exact: true });
  await expect(parent.getByRole("button", { name: "Ouvrir enfant" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "enfant", exact: true })).toHaveCount(0);
  await expect(parent.getByRole("button", { name: "Champ parent" })).toBeFocused();
});

test("an editor held by a quick choice, the focus left on the page by a press on its backdrop: a digit does not reach the page", async ({ page }) => {
  await open(page, { outer: "quick", inner: "editor", strict: false });
  await page.getByRole("button", { name: "Ouvrir" }).click();
  const child = page.getByRole("dialog", { name: "enfant", exact: true });
  await expect(child.getByRole("button", { name: "Champ enfant" })).toBeFocused();
  await page.mouse.click(3, 3); // the editor's backdrop: it takes no focus, the page gets it, and the editor stays
  await expect(child).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === document.body), "the focus is on the page").toBe(true);
  await page.keyboard.press("2");
  expect(await keysSeen(page), "a digit reached the page").not.toContain("2");
  // Escape still reaches the editor, wherever the focus is
  await page.keyboard.press("Escape");
  await expect(child).toHaveCount(0);
  expect(await closed(page)).toEqual(["enfant"]);
});

for (const strict of [false, true]) {
  test(`two windows opened in one render from a menu that closed: closed from outside, the focus goes to the outer one's fallback${strict ? " (StrictMode)" : ""}`, async ({ page }) => {
    await open(page, { outer: "quick", inner: "quick", strict, menu: true });
    await page.getByRole("button", { name: "Ouvrir" }).click();
    await expect(page.getByRole("button", { name: "Champ enfant" })).toBeFocused();
    await expect(page.getByRole("button", { name: "Ouvrir" })).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { closeOuter: () => void }).closeOuter());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Ligne" })).toBeFocused();
  });
}
