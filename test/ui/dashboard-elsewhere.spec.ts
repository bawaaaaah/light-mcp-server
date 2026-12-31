import type { Page } from "@playwright/test";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { onceDialog } from "./dialogs.js";
import { expect, test } from "./fixtures.js";

/** A dashboard changed elsewhere is signalled on the Live, and shown only when asked for (ui-dashboards.md). */

type Widget = { id: string; kind: string; x: number; y: number; w: number; h: number; label?: string };
type Dashboard = { id: string; name: string; columns: number; widgets: Widget[] };

const DASH = "elsewhere";
const label = (id: string, text: string, y = 0): Widget => ({ id, kind: "label", label: text, x: 0, y, w: 3, h: 1 });

/** « Recharger » pressed by someone who saw it: not within the moment it has just appeared. */
async function press(page: Page): Promise<void> {
  await expect(reload(page)).toBeVisible();
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await reload(page).click();
}

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** A command from another device (the master token). */
async function desk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { result: unknown }).result;
}

const saved = async (page: Page) => ((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === DASH);
const put = (page: Page, name: string, widgets: Widget[]) => desk(page, "dashboard.put", { dashboard: { id: DASH, name, columns: 12, widgets } });
const tab = (page: Page, name: string) => page.locator(".dash-top .bar .tab", { hasText: name });
const cell = (page: Page, text: string) => page.locator(".dgrid .cell", { hasText: text });
const reload = (page: Page) => page.locator(".dash-newer .reload");

/** Edit mode with its tools open (they may start folded, edit-tools.ts): the dashboard's name field. */
async function editName(page: Page) {
  await page.evaluate("localStorage.setItem('dashboardToolsOpen', 'true')");
  await page.reload();
  await tab(page, "Ailleurs").click();
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  return page.locator(".dash-manage input").first();
}

async function open(page: Page): Promise<void> {
  await login(page);
  await tab(page, "Ailleurs").click();
  await expect(cell(page, "Premier")).toBeVisible();
}

/** Runs `body` on a dashboard of its own, then puts the server's dashboards back. */
async function withOwnDashboard(page: Page, body: () => Promise<void>): Promise<void> {
  const before = (await desk(page, "dashboard.list")) as Dashboard[];
  try {
    for (const d of before) await desk(page, "dashboard.put", { dashboard: d });
    await put(page, "Ailleurs", [label("one", "Premier")]);
    await body();
  } finally {
    for (const d of (await desk(page, "dashboard.list")) as Dashboard[]) if (!before.some((b) => b.id === d.id)) await desk(page, "dashboard.delete", { id: d.id });
    for (const d of before) await desk(page, "dashboard.put", { dashboard: d });
  }
}

test("a change from another device is signalled, shown on « Recharger » only, and never signalled to its author", async ({ page, browser, baseURL }) => {
  await withOwnDashboard(page, async () => {
    const other = await (await browser.newContext({ baseURL: baseURL!, locale: "fr-FR" })).newPage();
    try {
      await open(page);
      await open(other);
      await expect(reload(other)).toBeHidden();

      // the author renames the tab in edit mode and saves
      await (await editName(page)).fill("Renommé");
      await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(tab(page, "Renommé")).toBeVisible();

      await expect(reload(other)).toBeVisible();
      await expect(tab(other, "Ailleurs")).toBeVisible(); // nothing changed by itself
      await expect(reload(page)).toBeHidden();

      await press(other);
      await expect(tab(other, "Renommé")).toBeVisible();
      await expect(reload(other)).toBeHidden();
    } finally {
      await other.context().close();
    }
  });
});

test("« Recharger » while editing keeps the draft of the tab being edited", async ({ page }) => {
  await withOwnDashboard(page, async () => {
    await open(page);
    await (await editName(page)).fill("Brouillon");
    await desk(page, "dashboard.put", { dashboard: { id: "elsewhere-2", name: "Nouveau", columns: 12, widgets: [] } });
    try {
      await expect(reload(page)).toBeVisible();
      await expect(tab(page, "Nouveau")).toHaveCount(0);
      await press(page);
      await expect(tab(page, "Nouveau")).toBeVisible();
      await expect(tab(page, "Brouillon")).toBeVisible();
      await expect(reload(page)).toBeHidden();
    } finally {
      await desk(page, "dashboard.delete", { id: "elsewhere-2" });
    }
  });
});

test("a widget's menu on a tab behind the server writes onto the server's version", async ({ page }) => {
  await withOwnDashboard(page, async () => {
    await open(page);
    await put(page, "Ailleurs", [label("one", "Premier"), label("two", "Second", 1)]);
    await expect(reload(page)).toBeVisible();
    await expect(cell(page, "Second")).toHaveCount(0);
    await cell(page, "Premier").click({ button: "right" });
    await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: /Retirer du dashboard/ }).click();
    await expect.poll(async () => (await saved(page))!.widgets.map((w) => w.id)).toEqual(["two"]); // the other device's widget is kept
    await expect(cell(page, "Second")).toBeVisible();
    await expect(reload(page)).toBeHidden();
  });
});

/** Notes every time the signal shows, however briefly. */
async function watchSignal(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(`
    window.__shown = 0;
    new MutationObserver(() => {
      if (document.querySelector(".dash-newer .reload")) window.__shown++;
    }).observe(document.querySelector(".dash-top"), { subtree: true, childList: true });
  `);
  return () => page.evaluate<number>("window.__shown");
}

test("the author is never told of their own changes: menu, duplicate, version put back, delete", async ({ page }) => {
  await withOwnDashboard(page, async () => {
    await put(page, "Ailleurs", [label("one", "Premier"), label("two", "Second", 1), label("three", "Troisième", 2)]);
    await open(page);
    const shown = await watchSignal(page);
    const remove = async (text: string) => {
      await cell(page, text).click({ button: "right" });
      await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: /Retirer du dashboard/ }).click();
    };
    // two changes one after the other, without waiting for the server
    await remove("Second");
    await remove("Troisième");
    await expect.poll(async () => (await saved(page))!.widgets.map((w) => w.id)).toEqual(["one"]);

    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    if ((await page.getByRole("button", { name: /Outils/ }).getAttribute("aria-expanded")) === "false") await page.getByRole("button", { name: /Outils/ }).click();
    const tabs = page.locator(".dash-top .bar .tab");
    const count = await tabs.count();
    await page.getByRole("button", { name: "Dupliquer" }).click();
    await expect(tabs).toHaveCount(count + 1);
    onceDialog(page, (d) => void d.accept());
    await page.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(tabs).toHaveCount(count);

    await tab(page, "Ailleurs").click();
    await page.locator(".dash-history").getByText("Versions précédentes").click();
    onceDialog(page, (d) => void d.accept());
    await page.locator(".dash-history").getByRole("button", { name: /Remettre|Restaurer/ }).first().click();
    await expect.poll(async () => (await saved(page))!.widgets.length).toBeGreaterThan(1);
    await expect(page.locator(".dgrid .cell")).not.toHaveCount(1);
    await page.waitForTimeout(500);
    expect(await shown()).toBe(0);
  });
});

test("✎ on a tab behind the server starts from the server's version", async ({ page }) => {
  await withOwnDashboard(page, async () => {
    await open(page);
    await put(page, "Ailleurs", [label("one", "Premier"), label("two", "Second", 1)]);
    await expect(reload(page)).toBeVisible();
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect(cell(page, "Second")).toBeVisible();
    await expect(reload(page)).toBeHidden();
  });
});

for (const [device, width, height] of [["a phone", 390, 844], ["a tablet upright", 820, 1180], ["a tablet on its side", 1180, 820], ["a computer", 1280, 720]] as const) {
  test(`the signal moves and covers nothing on ${device}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await withOwnDashboard(page, async () => {
      // a dashboard down to the bottom of the window, and beyond
      const full = Array.from({ length: 30 }, (_, y) => label(`l${y}`, `Ligne ${y}`, y));
      await put(page, "Ailleurs", full.map((w) => ({ ...w, w: 12 })));
      await login(page);
      await tab(page, "Ailleurs").click();
      await expect(cell(page, "Ligne 0")).toBeVisible();
      const measure = () =>
        page.evaluate<string>(`JSON.stringify([...document.querySelectorAll(".dash-top, .dash-top .bar button:not(.reload), .dgrid .cell")].map((e) => {
          const r = e.getBoundingClientRect();
          const hit = e.matches(".cell") && r.bottom <= innerHeight ? e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) : null;
          return [r.x, r.y, r.width, r.height, hit];
        }))`);
      const before = await measure();
      await put(page, "Renommé", full);
      await expect(reload(page)).toBeVisible();
      expect(await measure()).toEqual(before);
      const box = (await reload(page).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.height).toBeGreaterThanOrEqual(30);
    });
  });
}

test("a press that lands as the signal appears was aimed at the setting under it: nothing reloads", async ({ page }) => {
  await withOwnDashboard(page, async () => {
    await open(page);
    await page.evaluate(`new MutationObserver((_, o) => {
      const b = document.querySelector(".dash-newer .reload");
      if (b) { o.disconnect(); b.click(); window.__pressed = true; }
    }).observe(document.querySelector(".dash-top"), { subtree: true, childList: true })`);
    await put(page, "Renommé", [label("one", "Premier")]);
    await expect.poll(() => page.evaluate("window.__pressed")).toBe(true);
    await page.waitForTimeout(500);
    await expect(tab(page, "Ailleurs")).toBeVisible();
    await press(page);
    await expect(tab(page, "Renommé")).toBeVisible();
  });
});

test("in full screen on a tablet the signal is there, finger-sized, and nothing moves", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL: baseURL!, locale: "fr-FR", hasTouch: true, viewport: { width: 820, height: 1180 } });
  const page = await context.newPage();
  try {
    await withOwnDashboard(page, async () => {
      await open(page);
      await page.getByRole("button", { name: "Plein écran" }).click();
      await expect(page.locator("header.top")).toBeHidden();
      const before = (await cell(page, "Premier").boundingBox())!;
      await put(page, "Renommé", [label("one", "Premier")]);
      await expect(reload(page)).toBeVisible();
      const box = (await reload(page).boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(38);
      expect(await cell(page, "Premier").boundingBox()).toEqual(before);
      await press(page);
      await expect(tab(page, "Renommé")).toBeVisible();
    });
  } finally {
    await context.close();
  }
});

for (const lang of ["fr", "en"]) test(`the signal's words fit the setting they cover, in ${lang}`, async ({ page }) => {
  const fits = () => page.evaluate<boolean>(`(() => { const b = document.querySelector(".dash-newer .reload"); return b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight; })()`);
  await withOwnDashboard(page, async () => {
    await login(page);
    await page.evaluate(`localStorage.setItem("lang", "${lang}")`);
    for (const [i, width] of [390, 820, 1180, 1280].entries()) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await tab(page, "Ailleurs").or(tab(page, "Renommé")).first().click();
      await put(page, `Ailleurs ${i}`, [label("one", "Premier")]);
      await expect(reload(page)).toBeVisible();
      expect(await fits(), `in play at ${width}`).toBe(true);
      await page.locator(".dash-top .bar").getByRole("button", { name: lang === "fr" ? "Modifier la disposition" : "Edit the layout" }).click();
      await expect(reload(page)).toBeHidden(); // ✎ read the server's version: the next change is a new one
      await put(page, `Renommé ${i}`, [label("one", "Premier")]);
      await expect(reload(page)).toBeVisible();
      expect(await fits(), `while editing at ${width}`).toBe(true);
    }
  });
});
