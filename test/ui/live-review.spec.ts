import { dismissQuestion, onceDialog } from "./dialogs.js";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";

/**
 * Findings of the Live review (widgets, menu, edit mode). Everything changed on the shared server is put back in a
 * `finally`, the state being saved before the first change.
 */

const PORT = Number(process.env.UI_PORT ?? 8799);

type Widget = { id: string; kind: string; x: number; y: number; w: number; h: number; target?: string; label?: string; mode?: string; color?: string };
type Dashboard = { id: string; name: string; columns: number; widgets: Widget[] };

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}${/Failed to load resource/.test(m.text()) ? ` (${m.location().url})` : ""}`);
  });
  return errors;
}

async function login(page: Page, user = "regisseur", pin = "1234"): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** A command as the desk (the master token): the set-up of a test, never what the page under test does. */
async function desk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: unknown }).result;
}

/** Runs `body`, then puts the dashboards back as they were (saved before anything changes). */
async function withDashboards<T>(page: Page, body: () => Promise<T>): Promise<T> {
  const saved = (await desk(page, "dashboard.list")) as Dashboard[];
  try {
    return await body();
  } finally {
    for (const d of (await desk(page, "dashboard.list")) as Dashboard[]) if (!saved.some((s) => s.id === d.id)) await desk(page, "dashboard.delete", { id: d.id });
    for (const d of saved) await desk(page, "dashboard.put", { dashboard: d });
  }
}

/** The calls to `group.flash` the page makes, in order: over its live connection, or over HTTP while it is down. */
function recordFlash(page: Page): boolean[] {
  const calls: boolean[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/commands/group.flash")) calls.push((r.postDataJSON() as { on: boolean }).on);
  });
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") return; // the stream connection speaks msgpack, the control one JSON
      const frame = JSON.parse(String(payload)) as { path?: string; body?: { on: boolean } };
      if (frame.path?.endsWith("/commands/group.flash")) calls.push(frame.body!.on);
    }),
  );
  return calls;
}

test("B1: the DCA's Flash is released when the pointer leaves the button, and by the keyboard", async ({ page }) => {
  const errors = watchErrors(page);
  const calls = recordFlash(page);
  await login(page);
  const flash = page.locator(".dgrid .fader button.flash").first();
  await expect(flash).toBeVisible();
  const box = (await flash.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(flash).toHaveAttribute("aria-pressed", "true"); // lit while held
  await page.mouse.move(box.x + box.width / 2, box.y - 150); // dragged out of the button
  await page.mouse.up();
  await expect.poll(() => calls).toEqual([true, false]);
  await expect(flash).toHaveAttribute("aria-pressed", "false");
  calls.length = 0;
  await flash.focus();
  await page.keyboard.down("Space");
  await expect.poll(() => calls).toEqual([true]);
  await page.keyboard.up("Space");
  await expect.poll(() => calls).toEqual([true, false]);
  expect(errors).toEqual([]);
});

test("B2: the touch that ends a long press does not click what the menu opened under the finger", async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await login(page);
  await withDashboards(page, async () => {
    const [dash] = (await desk(page, "dashboard.list")) as Dashboard[];
    const button = page.locator(".dgrid .cell button", { hasText: "masks" }).first();
    await button.scrollIntoViewIfNeeded();
    const box = (await button.boundingBox())!;
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await page.waitForTimeout(900);
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
    // the finger lifts on the menu's own entries, whatever sits there
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(400);
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible(); // still the menu: nothing was clicked
    await expect(page.locator(".look-editor")).toHaveCount(0);
    expect(((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.length).toBe(dash!.widgets.length); // nothing removed
  });
  expect(errors).toEqual([]);
  await ctx.close();
});

// ---- helpers for the following tests

/** A dashboard of the given widgets, named « Revue », put on the server; the page then opens it. */
async function reviewDashboard(page: Page, widgets: Omit<Widget, "id">[], columns = 12): Promise<void> {
  await desk(page, "dashboard.put", { dashboard: { id: "revue", name: "Revue", columns, widgets: widgets.map((w, i) => ({ id: `w${i}`, ...w })) } });
}
async function openReview(page: Page): Promise<void> {
  await page.locator(".dashboards .bar .tab", { hasText: "Revue" }).click();
}
const contrast = (fg: string, bg: string): number => {
  const lum = (c: string) => {
    const [r, g, b] = c
      .match(/\d+(\.\d+)?/g)!
      .slice(0, 3)
      .map((v) => {
        const x = Number(v) / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [lf, lb] = [lum(fg), lum(bg)];
  return (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05);
};
const colours = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => ({ fg: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor }));

test("I8, I12: the active look and Panic read at 4.5:1 or more", async ({ page }) => {
  await login(page);
  await desk(page, "look.stopall");
  await page.locator(".dgrid .cell button.look", { hasText: "masks" }).first().click();
  await expect(page.locator(".dgrid button.look.on").first()).toBeVisible();
  const on = await colours(page, ".dgrid button.look.on");
  expect(contrast(on.fg, on.bg)).toBeGreaterThanOrEqual(4.5);
  const panic = await colours(page, ".dgrid button.panic");
  expect(contrast(panic.fg, panic.bg)).toBeGreaterThanOrEqual(4.5);
  await desk(page, "look.stopall");
});

test("I1, I2: the song navigation steps through sections, says titles, and is greyed where it can do nothing", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "song-nav", x: 0, y: 0, w: 4, h: 1 }]);
    await login(page);
    await openReview(page);
    const nav = page.locator(".dgrid .song-nav");
    const [prev, next] = [nav.getByRole("button", { name: "Section précédente" }), nav.getByRole("button", { name: "Section suivante" })];
    await desk(page, "song.section.go", { song: "chant", section: "intro" });
    await expect(nav).toContainText("Chant test · Intro"); // titles, not identifiers
    await expect(prev).toBeDisabled();
    await expect(next).toBeEnabled();
    await next.click();
    await expect(nav).toContainText("Chant test · Refrain");
    await expect(next).toBeDisabled(); // the last section: nowhere to go
    await expect(prev).toBeEnabled();
  });
});

test("I2: a command's error goes to a status line under the bar, that can be closed", async ({ page }) => {
  await login(page);
  await page.route("**/api/plugins/light/commands/look.go", (route) => route.fulfill({ status: 422, json: { ok: false, error: "refus pour le test" } }));
  await page.locator(".dgrid .cell button.look", { hasText: "masks" }).first().click();
  const status = page.locator(".live-status[role=status]");
  await expect(status).toContainText("refus pour le test");
  await status.getByRole("button", { name: "Fermer le message" }).click();
  await expect(status).toBeEmpty(); // the region stays, empty
});

test("I3: a section widget is bound from its menu, and is greyed until it is", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "section", x: 0, y: 0, w: 3, h: 1 }]);
    await login(page);
    await openReview(page);
    const button = page.locator(".dgrid .cell button").first();
    await expect(button).toBeDisabled();
    await expect(button).toHaveText("Section à choisir");
    await page.locator(".dgrid .cell").first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await menu.locator("select").first().selectOption({ label: "Chant test : Refrain" });
    await expect(button).toBeEnabled();
    await expect(button).toHaveText("Refrain");
    await button.click();
    await expect.poll(async () => ((await desk(page, "song.state")) as { section?: string }).section).toBe("refrain");
  });
});

test("I4, m10: a widget with nothing to bind says so in its menu, and the sentence stays in its cell; a viewer is not told to right-click", async ({ page, browser }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "position", x: 0, y: 0, w: 2, h: 1 },
      { kind: "snapshot", x: 2, y: 0, w: 2, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    const cell = page.locator(".dgrid .cell").first();
    const missing = cell.locator(".missing");
    await expect(missing).toHaveText("Cible à choisir");
    await expect(missing).toHaveAttribute("title", /clic droit/);
    const fit = await missing.evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1);
    expect(fit).toBe(true);
    await cell.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu.getByText(/Aucune position nommée à lier/)).toBeVisible();
    await page.keyboard.press("Escape");
    // a viewer cannot choose anything: no « clic droit »
    const viewer = await browser.newContext({ baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const other = await viewer.newPage();
    await login(other, "lecture", "1357");
    await openReview(other);
    await expect(other.locator(".dgrid .cell .missing").first()).toHaveText("Pas de cible");
    await viewer.close();
  });
});

test("I5: editing a dashboard with wide widgets keeps the grid at the width shown", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "target", x: 0, y: 0, w: 6, h: 6 },
      { kind: "preview", x: 6, y: 0, w: 6, h: 4 },
      { kind: "colours", x: 0, y: 6, w: 6, h: 3 },
      { kind: "panic", x: 6, y: 4, w: 3, h: 2 },
    ]);
    await login(page);
    await openReview(page);
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const widths = await page.evaluate(() => {
      const scroll = document.querySelector(".dgrid-scroll")!;
      return { shown: scroll.clientWidth, grid: document.querySelector(".dgrid")!.getBoundingClientRect().width };
    });
    expect(widths.grid).toBeLessThanOrEqual(widths.shown + 1);
  });
});

test("I6: a widget removed from its menu is said, and given back by « Annuler »", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "label", label: "Garde-moi", x: 0, y: 0, w: 3, h: 1 }]);
    await login(page);
    await openReview(page);
    await page.locator(".dgrid .cell").first().click({ button: "right" });
    await page.getByRole("button", { name: "Retirer du dashboard" }).click();
    const status = page.locator(".live-status[role=status]");
    await expect(status).toContainText("Widget retiré");
    await expect.poll(async () => ((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets.length).toBe(0);
    await status.getByRole("button", { name: "Annuler" }).click();
    await expect.poll(async () => ((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets.length).toBe(1);
    await expect(page.locator(".dgrid .cell", { hasText: "Garde-moi" })).toBeVisible();
  });
});

test("I7, m5: leaving the edit mode with changes asks first; its buttons have names", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "label", label: "Un", x: 0, y: 0, w: 3, h: 1 }]);
    await login(page);
    await openReview(page);
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect(page.getByRole("button", { name: "Enregistrer", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Défaire", exact: true })).toBeDisabled();
    await page.locator(".dgrid .cell").first().click();
    await expect(page.getByRole("button", { name: "Déplacer à gauche" })).toBeVisible();
    await page.getByRole("button", { name: "Déplacer vers le bas" }).click();
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    await dismissQuestion(page);
    await expect(page.getByRole("button", { name: "Enregistrer", exact: true })).toBeVisible(); // still editing
    onceDialog(page, (d) => d.accept());
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    await expect(page.getByRole("button", { name: "Modifier la disposition" })).toBeVisible();
    expect(((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets[0]!.y).toBe(0); // nothing saved
  });
});

test("m3, m4, m1: a tempo out of range is said; the Live's names say what they do", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "tap", x: 0, y: 0, w: 4, h: 1 },
      { kind: "stop-all", x: 4, y: 0, w: 2, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    await expect(page.getByRole("button", { name: "■ Tout arrêter" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Plan de scène", exact: true })).toBeVisible();
    const bpm = page.getByRole("textbox", { name: "Tempo (BPM)" });
    await bpm.fill("999");
    await bpm.press("Enter");
    await expect(page.locator(".live-status[role=status]")).toContainText("entre 20 et 400 BPM");
    // a switch that is on says so by more than an outline
    const toggle = page.getByRole("button", { name: "Voir avant de lancer" });
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    expect(await toggle.evaluate((el) => getComputedStyle(el, "::before").content)).toContain("✓");
    await toggle.click();
  });
});

test("m8: a viewer is told the controls are greyed because the account is read only", async ({ page }) => {
  await login(page, "lecture", "1357");
  await expect(page.locator(".read-only-note")).toContainText("Lecture seule");
});

test("m9: while the looks cannot be read, a look button is not a red frame with its identifier", async ({ page }) => {
  await page.route("**/api/plugins/light/commands/look.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "panne pour le test" } }));
  await login(page);
  await expect(page.locator(".dgrid .missing.pending").first()).toBeVisible();
  await expect(page.locator(".dgrid .missing:not(.pending)").filter({ hasText: /masks|hole/ })).toHaveCount(0);
  await expect(page.locator(".dashboards .bar .read-error")).toBeVisible();
});

test.describe("on a finger", () => {
  for (const [name, viewport] of [
    ["tablet", { width: 1024, height: 768 }],
    ["phone", { width: 390, height: 844 }],
  ] as const) {
    test(`I9, m6 (${name}): a DCA's buttons and rail, and a menu's choices, are 44 px or more`, async ({ browser }) => {
      const ctx = await browser.newContext({ hasTouch: true, isMobile: name === "phone", viewport, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
      const page = await ctx.newPage();
      await login(page);
      const small = await page.evaluate(() => {
        const bad: string[] = [];
        for (const el of document.querySelectorAll<HTMLElement>(".dgrid .fader .row button, .dgrid .fader .track")) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.width < 43.5 || (!el.classList.contains("track") && r.height < 43.5))) bad.push(`${el.className || el.textContent}: ${r.width}x${r.height}`);
        }
        return bad;
      });
      expect(small).toEqual([]);
      await page.locator(".dgrid .cell button.look", { hasText: "masks" }).first().click({ button: "right" });
      const menuSmall = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".widget-menu .swatch, .widget-menu input[type=checkbox]")]
          .map((el) => ({ w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height, label: el.parentElement?.getBoundingClientRect().height ?? 0, kind: el.tagName }))
          .filter((s) => (s.kind === "BUTTON" ? s.w < 43.5 || s.h < 43.5 : s.label < 43.5)),
      );
      expect(menuSmall).toEqual([]);
      await ctx.close();
    });
  }

  test("I10: on a phone the edit tools are not pinned until asked to", async ({ browser }) => {
    const ctx = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const page = await ctx.newPage();
    await login(page);
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect(page.locator(".dash-top.editing")).toBeVisible();
    await expect(page.locator(".dash-top.pinned")).toHaveCount(0);
    await ctx.close();
  });

  test("I11: on a phone the stage plan's names are 11 px or more", async ({ browser }) => {
    const ctx = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const page = await ctx.newPage();
    await login(page);
    await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
    const name = page.locator(".stage-plan .fixture-name").first();
    await expect(name).toBeVisible();
    expect((await name.boundingBox())!.height).toBeGreaterThanOrEqual(11);
    await page.getByRole("button", { name: "Plan de scène", exact: true }).click(); // hidden again (remembered by the browser)
    await ctx.close();
  });

  test("m7: a long press beside a DCA's track opens its menu", async ({ browser }) => {
    const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 1024, height: 768 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const page = await ctx.newPage();
    await login(page);
    // beside the rail, in the cell's margin: off the track (a finger there drags it) and off the buttons, which a touch
    // near them would snap to
    const cell = page.locator(".dgrid .cell:has(.fader)").first();
    await cell.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const box = (await cell.boundingBox())!;
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 4, y: box.y + box.height / 2 }] });
    await page.waitForTimeout(800);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
    await ctx.close();
  });
});

// ---- second round (review of the first fixes)

/** A touch context at the given size, as a tablet or a phone. */
async function touchPage(browser: Browser, width: number, height: number): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ hasTouch: true, isMobile: width < 600, viewport: { width, height }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  return { ctx, page: await ctx.newPage() };
}

/** A finger held on `at` for `ms`, then lifted. */
async function hold(ctx: BrowserContext, page: Page, at: { x: number; y: number }, ms: number): Promise<void> {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
const centre = async (page: Page, selector: string, nth = 0) => {
  const box = (await page.locator(selector).nth(nth).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

for (const [name, width, height] of [
  ["tablet", 1024, 768],
  ["phone", 390, 844],
] as const) {
  test(`R1 (${name}): a DCA's rail is 100 px or more long and a finger drags it`, async ({ browser }) => {
    const { ctx, page } = await touchPage(browser, width, height);
    const levels: number[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/commands/group.level")) levels.push((r.postDataJSON() as { level: number }).level);
    });
    await login(page);
    const track = page.locator(".dgrid .cell .fader .track").first();
    await track.scrollIntoViewIfNeeded();
    const box = (await track.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(100);
    const from = { x: box.x + box.width / 2, y: box.y + box.height - 8 };
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x, y: from.y - i * 10 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => levels.length).toBeGreaterThan(0);
    expect(Math.max(...levels) - Math.min(...levels)).toBeGreaterThan(0.2); // 60 px of a 100 px rail
    await desk(page, "group.level", { id: ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader")!.target, level: 1 });
    await ctx.close();
  });

  test(`R3, R13 (${name}): holding F on a finger flashes and opens no menu; the song buttons are 44 px`, async ({ browser }) => {
    const { ctx, page } = await touchPage(browser, width, height);
    const calls = recordFlash(page);
    await login(page);
    await page.locator(".dgrid .fader button.flash").first().scrollIntoViewIfNeeded();
    await hold(ctx, page, await centre(page, ".dgrid .fader button.flash"), 900);
    await expect.poll(() => calls).toEqual([true, false]);
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toHaveCount(0);
    for (const label of ["Section précédente", "Section suivante"]) {
      const b = (await page.getByRole("button", { name: label }).boundingBox())!;
      expect([b.width >= 43.5, b.height >= 43.5]).toEqual([true, true]);
    }
    await ctx.close();
  });
}

test("R4, R11: a flash is let go on a lost focus, in the edit mode, and when the dashboard changes; a viewer sends none", async ({ page, browser }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "label", label: "Autre", x: 0, y: 0, w: 2, h: 1 }]);
    const calls = recordFlash(page);
    await login(page);
    const flash = page.locator(".dgrid .fader button.flash").first();
    // Space held, then Tab: the focus leaves, the flash goes
    await flash.focus();
    await page.keyboard.down("Space");
    await expect.poll(() => calls).toEqual([true]);
    await page.keyboard.press("Tab");
    await expect.poll(() => calls).toEqual([true, false]);
    await page.keyboard.up("Space");
    // held by the mouse, the edit mode starts (the keyboard shortcut of the Live is not one: the pencil is clicked while held)
    calls.length = 0;
    const box = (await flash.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect.poll(() => calls).toEqual([true]);
    await page.getByRole("button", { name: "Modifier la disposition" }).dispatchEvent("click");
    await expect.poll(() => calls).toEqual([true, false]);
    await page.mouse.up();
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    // held while another dashboard opens: the widget goes, the flash with it
    calls.length = 0;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect.poll(() => calls).toEqual([true]);
    await page.keyboard.press("2");
    await expect.poll(() => calls).toEqual([true, false]);
    await page.mouse.up();
  });
  // a role that may not trigger: the greyed button still gets the pointer's events, and sends nothing
  const viewer = await browser.newContext({ baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const other = await viewer.newPage();
  const sent = recordFlash(other);
  await login(other, "lecture", "1357");
  const f = other.locator(".dgrid .fader button.flash").first();
  await expect(f).toBeDisabled();
  // a real press with the mouse: the greyed button still receives the pointer's events
  const at = (await f.boundingBox())!;
  await other.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await other.mouse.down();
  await other.waitForTimeout(150);
  await other.mouse.up();
  await other.waitForTimeout(300);
  expect(sent).toEqual([]);
  await viewer.close();
});

test("R2: in a long-press menu, a click on a label reaches its checkbox, with the mouse and after a touch opened it", async ({ page, browser }) => {
  await withDashboards(page, async () => {
    await login(page);
    await page.locator(".dgrid .cell button.look", { hasText: "masks" }).first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const box = menu.getByRole("checkbox", { name: /À confirmer/ });
    await menu.getByText("À confirmer (deux appuis)").click();
    await expect(box).toBeChecked();
    await menu.getByText("À confirmer (deux appuis)").click();
    await expect(box).not.toBeChecked();
    const { ctx, page: phone } = await touchPage(browser, 390, 844);
    await login(phone);
    await hold(ctx, phone, await centre(phone, ".dgrid .cell button.look"), 900);
    const touched = phone.getByRole("dialog", { name: "Réglages du widget" });
    await expect(touched).toBeVisible();
    await phone.waitForTimeout(500);
    const label = touched.getByText("À confirmer (deux appuis)");
    await label.scrollIntoViewIfNeeded();
    const at = (await label.boundingBox())!;
    await phone.touchscreen.tap(at.x + 4, at.y + at.height / 2);
    await expect(touched.getByRole("checkbox", { name: /À confirmer/ })).toBeChecked();
    await touched.getByRole("checkbox", { name: /À confirmer/ }).uncheck(); // the dashboard is put back as it was
    await ctx.close();
  });
});

test("R10: after a long press opened a menu, the next press on Panic goes through", async ({ browser }) => {
  const { ctx, page } = await touchPage(browser, 1024, 768);
  const panics: string[] = [];
  await page.route("**/api/plugins/light/commands/panic", (route) => (panics.push("panic"), route.fulfill({ json: { ok: true, result: {} } })));
  await login(page);
  await hold(ctx, page, await centre(page, ".dgrid .cell button.look", 1), 900);
  await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "Fermer" }).click();
  await page.locator(".dgrid button.panic").scrollIntoViewIfNeeded();
  await page.touchscreen.tap(...(Object.values(await centre(page, ".dgrid button.panic")) as [number, number]));
  await expect.poll(() => panics.length).toBe(1);
  await ctx.close();
});

test("R8, R9: « Annuler » puts back only the widget removed, takes the focus, and the message region is always there", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "label", label: "Premier", x: 0, y: 0, w: 3, h: 1 },
      { kind: "label", label: "Second", x: 3, y: 0, w: 3, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    await expect(page.locator(".bar .live-status[role=status]")).toHaveCount(1); // there before it says anything
    await page.locator(".dgrid .cell", { hasText: "Premier" }).click({ button: "right" });
    await page.getByRole("button", { name: "Retirer du dashboard" }).click();
    const undo = page.locator(".live-status").getByRole("button", { name: "Annuler" });
    await expect(undo).toBeFocused();
    // something else changes meanwhile
    await page.locator(".dgrid .cell", { hasText: "Second" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const label = menu.locator("label.field input").first();
    await label.fill("Modifié");
    await label.blur();
    await menu.getByRole("button", { name: "Fermer" }).click();
    await undo.click();
    await expect(page.locator(".dgrid .cell", { hasText: "Premier" })).toBeVisible();
    await expect(page.locator(".dgrid .cell", { hasText: "Modifié" })).toBeVisible(); // not given up with the undo
    await expect.poll(async () => ((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets.map((w) => w.label).sort()).toEqual(["Modifié", "Premier"]);
  });
});

test("R6: full screen the browser refuses is left by Escape", async ({ page }) => {
  await page.addInitScript("Element.prototype.requestFullscreen = () => Promise.reject(new Error('refused'));");
  await login(page);
  await page.getByRole("button", { name: "Plein écran", exact: true }).click();
  await expect(page.getByRole("button", { name: "Quitter le plein écran" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Plein écran", exact: true })).toBeVisible();
});

test("R5 (phone): the stage pinned on the Live is not cut short", async ({ browser }) => {
  const { ctx, page } = await touchPage(browser, 390, 844);
  await login(page);
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  const pin = page.getByRole("button", { name: "Épingler la scène" });
  if ((await pin.getAttribute("aria-pressed")) !== "true") await pin.click();
  expect(await page.locator(".dash-top.pinned").evaluate((el) => getComputedStyle(el).maxHeight)).toBe("none");
  await pin.click(); // as it was
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  await ctx.close();
});

test("R12, R14 (tablet): an empty frame fits its 2 x 1 cell and an unbound 3D target opens its menu on a long press", async ({ browser }) => {
  const { ctx, page } = await touchPage(browser, 1024, 768);
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "position", x: 0, y: 0, w: 2, h: 1 },
      { kind: "target", x: 2, y: 0, w: 2, h: 1 },
      { kind: "tap", x: 4, y: 0, w: 4, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    for (const i of [0, 1]) {
      const fits = await page.locator(".dgrid .cell .missing").nth(i).evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1);
      expect(fits).toBe(true);
    }
    await expect(page.locator(".dgrid .cell .missing").first()).toHaveText("Cible à choisir");
    await hold(ctx, page, await centre(page, ".dgrid .cell .missing", 1), 900);
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
  });
  await ctx.close();
});

test("R15: the active position button reads at 4.5:1 or more", async ({ page }) => {
  await login(page);
  const ratio = await page.evaluate(() => {
    const b = document.createElement("button");
    b.className = "fill position-button on";
    document.body.append(b);
    const { color, backgroundColor } = getComputedStyle(b);
    b.remove();
    return { fg: color, bg: backgroundColor };
  });
  expect(contrast(ratio.fg, ratio.bg)).toBeGreaterThanOrEqual(4.5);
});

test("R-minor: the section picker says why when the songs cannot be read, and the bar fits one row on a tablet", async ({ page, browser }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "section", x: 0, y: 0, w: 3, h: 1 }]);
    await page.route("**/api/plugins/light/commands/song.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "panne pour le test" } }));
    await login(page);
    await openReview(page);
    await page.locator(".dgrid .cell").first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu).toContainText("Chants illisibles : panne pour le test.");
    await expect(menu.getByRole("button", { name: "Relire" })).toBeVisible();
    await page.unroute("**/api/plugins/light/commands/song.list");
  });
  const { ctx, page: tablet } = await touchPage(browser, 820, 1180);
  await login(tablet);
  expect((await tablet.locator(".dash-top .bar").boundingBox())!.height).toBeLessThan(80);
  await ctx.close();
});

// ---- third round (mutation-held)

test("S1: the finger that opened a menu, slid ~30 px (the browser cancels it), leaves nothing armed: « Fermer » closes at once; a quick tap and Enter after a lift work", async ({ page: deskPage, browser }) => {
  // the menu's checkbox is saved on the dashboard, and the context closes without waiting for it: put back from outside
  await withDashboards(deskPage, async () => {
    const { ctx, page } = await touchPage(browser, 390, 844);
    await login(page);
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const cdp = await ctx.newCDPSession(page);
    const look = await centre(page, ".dgrid .cell button.look");
    // slid: held until the menu opens, then 30 px down in steps before the lift
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [look] });
    await page.waitForTimeout(800);
    for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: look.x, y: look.y + i * 5 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(menu).toBeVisible();
    const close = menu.getByRole("button", { name: "Fermer" });
    await close.scrollIntoViewIfNeeded();
    const at = (await close.boundingBox())!;
    await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
    await expect(menu).toHaveCount(0); // the first real press is not swallowed
    // lifted without a slide, a real tap at once after (inside the ghost window), on a label
    await page.evaluate("window.scrollTo(0, 0)");
    await hold(ctx, page, await centre(page, ".dgrid .cell button.look"), 800);
    const label = menu.getByText("À confirmer (deux appuis)");
    await label.scrollIntoViewIfNeeded();
    const l = (await label.boundingBox())!;
    await page.touchscreen.tap(l.x + 4, l.y + l.height / 2);
    const box = menu.getByRole("checkbox", { name: /À confirmer/ });
    await expect(box).toBeChecked();
    await box.uncheck();
    // Enter on a focused button, right after the lift: a key is never the ghost
    await close.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await ctx.close();
  });
});

test("S1b: right after the finger that opened a menu lifts, one click is swallowed; a click later, one that follows a new press, and a key are not", async ({ page: deskPage, browser }) => {
  await withDashboards(deskPage, async () => {
    const { ctx, page } = await touchPage(browser, 390, 844);
    await login(page);
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const cdp = await ctx.newCDPSession(page);
    const box = menu.getByRole("checkbox", { name: /À confirmer/ });
    /** The finger holds a look until its menu is open, and stays down: the lift is made by hand, when the case wants it. */
    const open = async () => {
      await page.evaluate("window.scrollTo(0, 0)");
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await centre(page, ".dgrid .cell button.look")] });
      await expect(menu).toBeVisible();
    };
    const finish = async () => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      // the lift was already made by hand: this real one may click what the menu put under the finger, a select with some
      // fonts, which keeps Escape for itself
      await page.evaluate("document.activeElement?.blur()");
      if (await menu.count()) await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    };
    // the lift made by hand names the finger really down (another finger's lift leaves the press alone); the press made by
    // hand is another finger's
    await page.evaluate("window.addEventListener('pointerdown', (e) => { if (e.isTrusted) window.__down = e.pointerId; }, true)");
    const lift = () => page.evaluate("window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: window.__down }))");
    const press = () => page.evaluate("window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: window.__down + 100 }))");
    /** A click with a finger's detail and no press of its own, as a <label> hands one to its checkbox. */
    const click = () => page.evaluate(`[...document.querySelectorAll(".widget-menu label")].find((l) => l.textContent.includes("À confirmer")).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))`);
    // each case starts from whatever the box holds (the dashboard keeps it): « toggled » is the other one
    // swallowed once, right after the lift, then it counts again
    await open();
    let was = await box.isChecked();
    await lift();
    await click();
    await expect(box).toBeChecked({ checked: was });
    await click();
    await expect(box).toBeChecked({ checked: !was });
    await finish();
    // later than the ghost window: it counts
    await open();
    was = await box.isChecked();
    await lift();
    await page.waitForTimeout(600);
    await click();
    await expect(box).toBeChecked({ checked: !was });
    await finish();
    // a new press comes first: it counts at once
    await open();
    was = await box.isChecked();
    await lift();
    await press();
    await click();
    await expect(box).toBeChecked({ checked: !was });
    await finish();
    // a key (Enter on a focused button) is never the ghost
    await open();
    await lift();
    await menu.getByRole("button", { name: "Fermer" }).focus();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await ctx.close();
  });
});

test("S2: Escape that a menu or a field uses does not also leave the full screen the browser refused", async ({ page }) => {
  await page.addInitScript("Element.prototype.requestFullscreen = () => Promise.reject(new Error('refused'));");
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "tap", x: 0, y: 0, w: 4, h: 1 },
      { kind: "stop-all", x: 4, y: 0, w: 2, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    await page.getByRole("button", { name: "Plein écran", exact: true }).click();
    const exit = page.getByRole("button", { name: "Quitter le plein écran" });
    await expect(exit).toBeVisible();
    await page.locator(".dgrid .cell").nth(1).click({ button: "right" });
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toHaveCount(0);
    await expect(exit).toBeVisible(); // the menu took that Escape
    const bpm = page.getByRole("textbox", { name: "Tempo (BPM)" });
    await bpm.focus();
    await page.keyboard.press("Escape");
    await expect(exit).toBeVisible(); // so did the field
    await page.evaluate("document.activeElement.blur()");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Plein écran", exact: true })).toBeVisible(); // nothing else wanted it
  });
});

test("S2b: an Escape another listener already handled does not leave the refused full screen", async ({ page }) => {
  await page.addInitScript("Element.prototype.requestFullscreen = () => Promise.reject(new Error('refused'));");
  await login(page);
  await page.getByRole("button", { name: "Plein écran", exact: true }).click();
  const exit = page.getByRole("button", { name: "Quitter le plein écran" });
  await expect(exit).toBeVisible();
  await page.evaluate("window.addEventListener('keydown', (e) => e.key === 'Escape' && e.preventDefault(), true)");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await expect(exit).toBeVisible(); // handled elsewhere first: not ours
});

test("S3: « Annuler » runs down on its own unless the user holds it; the widget gets the focus back", async ({ page }) => {
  await page.clock.install();
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "stop-all", x: 0, y: 0, w: 2, h: 1 },
      { kind: "stop-all", x: 2, y: 0, w: 2, h: 1 },
      { kind: "stop-all", x: 4, y: 0, w: 2, h: 1 },
      { kind: "label", label: "Reste", x: 6, y: 0, w: 2, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    const remove = async () => {
      await page.locator(".dgrid .cell").first().click({ button: "right" });
      await page.getByRole("button", { name: "Retirer du dashboard" }).click();
    };
    const undo = page.locator(".live-status").getByRole("button", { name: "Annuler" });
    // the focus the page puts there is not a hold: the message goes when its time is up
    await remove();
    await expect(undo).toBeFocused();
    await page.clock.fastForward(11_000);
    await expect(undo).toHaveCount(0);
    // the pointer on it holds it; away, it runs down
    await remove();
    await undo.hover();
    await page.clock.fastForward(11_000);
    await expect(undo).toBeVisible();
    await page.mouse.move(700, 700);
    await page.clock.fastForward(11_000);
    await expect(undo).toHaveCount(0);
    // a focus the user gives holds it too
    await remove();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(undo).toBeFocused();
    await page.clock.fastForward(11_000);
    await expect(undo).toBeVisible();
    // given back: only that widget, once even if pressed twice, and the focus on it
    await undo.evaluate((b) => {
      (b as HTMLButtonElement).click();
      (b as HTMLButtonElement).click();
    });
    await expect.poll(async () => ((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets.map((w) => w.id).sort()).toEqual(["w2", "w3"]);
    await expect(page.locator('[data-widget="w2"] button')).toBeFocused();
  });
});

test.describe("on the finger (css held)", () => {
  test("S4: a narrow DCA drops its small print, the menu's fields are 44 px, the empty status region is out of the flow, the rows of a touch tablet are tall and a 4-row DCA keeps its 100 px rail", async ({ browser }) => {
    const { ctx, page } = await touchPage(browser, 1024, 768);
    // a DCA with limits, so that its small print line exists to be hidden (put back at the end)
    const dca = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!;
    const group = ((await desk(page, "group.list")) as { id: string }[]).find((g) => g.id === dca.target)!;
    try {
      await desk(page, "group.put", { group: { ...group, limits: { min: 0.1, max: 0.9 } } });
      await runCss(page);
    } finally {
      await desk(page, "group.put", { group });
      await ctx.close();
    }
  });
  async function runCss(page: Page): Promise<void> {
    await login(page);
    await page.locator(".dgrid .fader .track").first().scrollIntoViewIfNeeded();
    await expect(page.locator(".dgrid .fader.narrow .limits:not(.empty)").first()).toBeAttached();
    const small = await page.locator(".dgrid .fader.narrow .value.dca > small").first().evaluate((el) => getComputedStyle(el).display);
    expect(small).toBe("none");
    expect(await page.locator(".bar .live-status:empty").evaluate((el) => getComputedStyle(el).position)).toBe("absolute");
    // the rows of a touch tablet are tall (decision of 2026-11-25): 78 px, and a 4-row DCA keeps a rail of 100 px
    const row = await page.locator(".dgrid").evaluate((el) => (Number.parseFloat(getComputedStyle(el).gridAutoRows) * 4));
    expect(row).toBeGreaterThanOrEqual(75);
    expect((await page.locator(".dgrid .fader .track").first().boundingBox())!.height).toBeGreaterThanOrEqual(100);
    await page.locator(".dgrid .cell button.look", { hasText: "masks" }).first().click({ button: "right" });
    const fields = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.widget-menu select, .widget-menu input:not([type="checkbox"]):not([type="radio"]), .widget-menu > button, .widget-menu .row button')].map((el) => ({ h: el.getBoundingClientRect().height, what: el.tagName })).filter((f) => f.h > 0 && f.h < 43.5),
    );
    expect(fields).toEqual([]);
  }

  test("S4b: a 3-row DCA on a tablet shows its name and everything else inside its cell", async ({ browser }) => {
    const { ctx, page } = await touchPage(browser, 1024, 768);
    await withDashboards(page, async () => {
      const target = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
      await reviewDashboard(page, [{ kind: "group-fader", target, x: 0, y: 0, w: 1, h: 3 }]);
      await login(page);
      await openReview(page);
      const cut = await page.locator(".dgrid .cell").first().evaluate((cell) => {
        const room = cell.getBoundingClientRect();
        return [...cell.querySelectorAll(".fader > *")].filter((el) => getComputedStyle(el).display !== "none").map((el) => ({ what: el.className || el.tagName, over: el.getBoundingClientRect().bottom - room.bottom })).filter((x) => x.over > 0.5);
      });
      expect(cut).toEqual([]);
      await expect(page.locator(".dgrid .cell label").first()).toBeVisible();
      expect((await page.locator(".dgrid .cell .fader .track").first().boundingBox())!.height).toBeGreaterThanOrEqual(39.5); // the rail's floor
    });
    await ctx.close();
  });

  test("S4c: a saved DCA of 2 rows is shown at 3 on a tablet, nothing cut, what follows pushed down", async ({ browser }) => {
    const { ctx, page } = await touchPage(browser, 1024, 768);
    await withDashboards(page, async () => {
      const target = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
      await reviewDashboard(page, [
        { kind: "group-fader", target, x: 0, y: 0, w: 1, h: 2 },
        { kind: "label", label: "Dessous", x: 0, y: 2, w: 2, h: 1 },
      ]);
      await login(page);
      await openReview(page);
      const [dca, below] = [(await page.locator(".dgrid .cell").nth(0).boundingBox())!, (await page.locator(".dgrid .cell").nth(1).boundingBox())!];
      const row = await page.locator(".dgrid").evaluate((el) => Number.parseFloat(getComputedStyle(el).gridAutoRows) * 4);
      expect(dca.height).toBeGreaterThanOrEqual(3 * row - 1); // 3 rows, not 2
      expect(below.y).toBeGreaterThanOrEqual(dca.y + dca.height - 1); // pushed under it, not over it
      const cut = await page.locator(".dgrid .cell").first().evaluate((cell) => {
        const room = cell.getBoundingClientRect();
        return [...cell.querySelectorAll(".fader > *")].filter((el) => getComputedStyle(el).display !== "none").map((el) => el.getBoundingClientRect().bottom - room.bottom).filter((over) => over > 0.5);
      });
      expect(cut).toEqual([]);
    });
    await ctx.close();
  });

  for (const [name, width, height] of [
    ["tablet", 1024, 768],
    ["phone", 390, 844],
  ] as const) {
    test(`S9 (${name}): the fader's thumb stays in its cell, and off the level, at 0 and at 100 %`, async ({ browser }) => {
      const { ctx, page } = await touchPage(browser, width, height);
      const id = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
      try {
        await login(page);
        const thumb = page.locator(".dgrid .cell .fader .fader-thumb").first();
        await thumb.scrollIntoViewIfNeeded();
        for (const level of [1, 0]) {
          await desk(page, "group.level", { id, level });
          await expect(page.locator(".dgrid .cell .fader .value.dca").first()).toContainText(`${level * 100}%`);
          const at = await page.locator(".dgrid .cell:has(.fader)").first().evaluate((cell) => {
            const t = cell.querySelector(".fader-thumb")!.getBoundingClientRect();
            const room = cell.getBoundingClientRect();
            const value = cell.querySelector(".value.dca")!.getBoundingClientRect();
            return { top: t.top - room.top, bottom: room.bottom - t.bottom, aboveValue: value.top - t.bottom };
          });
          expect(at.top).toBeGreaterThanOrEqual(-0.5); // not cut at the top, nor over the widget above
          expect(at.bottom).toBeGreaterThanOrEqual(-0.5);
          expect(at.aboveValue).toBeGreaterThanOrEqual(-0.5); // never over the « 0% »
        }
      } finally {
        await desk(page, "group.level", { id, level: 1 });
        await ctx.close();
      }
    });
  }

  test("S5: on a phone M and F sit side by side; ⛶ and ✎ are 44 x 44 and the bar is one row at 820 px", async ({ browser }) => {
    const phone = await touchPage(browser, 390, 844);
    await login(phone.page);
    const mute = phone.page.locator(".dgrid .fader button.mute").first();
    await mute.scrollIntoViewIfNeeded();
    const [m, f] = [(await mute.boundingBox())!, (await phone.page.locator(".dgrid .fader button.flash").first().boundingBox())!];
    expect(Math.abs(m.y - f.y)).toBeLessThan(2);
    expect([m.width >= 43.5, f.width >= 43.5]).toEqual([true, true]); // side by side AND as wide as a finger
    // the grid is no nearer the page's edges than the bar above it
    const edges = await phone.page.evaluate(() => ({ grid: document.querySelector(".dgrid")!.getBoundingClientRect().left, bar: document.querySelector(".dash-top .bar")!.getBoundingClientRect().left }));
    expect(edges.grid).toBeGreaterThanOrEqual(edges.bar - 0.5);
    await phone.ctx.close();
    // on a wide tablet M and F keep 44 px (the phone's shrinking basis is for phones only)
    const wide = await touchPage(browser, 1280, 800);
    await login(wide.page);
    for (const sel of ["button.mute", "button.flash"]) {
      const b = (await wide.page.locator(`.dgrid .fader ${sel}`).first().boundingBox())!;
      expect([b.width >= 43.5, b.height >= 43.5]).toEqual([true, true]);
    }
    await wide.ctx.close();
    const tablet = await touchPage(browser, 820, 1180);
    await login(tablet.page);
    for (const name of ["Plein écran", "Modifier la disposition"]) {
      const b = (await tablet.page.getByRole("button", { name, exact: true }).boundingBox())!;
      expect([b.width >= 43.5, b.height >= 43.5]).toEqual([true, true]);
    }
    expect((await tablet.page.locator(".dash-top .bar").boundingBox())!.height).toBeLessThan(80);
    await tablet.ctx.close();
  });
});

test("S6: « Relire » in a section's menu reads the songs again", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "section", x: 0, y: 0, w: 3, h: 1 }]);
    await page.route("**/api/plugins/light/commands/song.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "panne pour le test" } }));
    await login(page);
    await openReview(page);
    await page.locator(".dgrid .cell").first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu).toContainText("Chants illisibles");
    await page.unroute("**/api/plugins/light/commands/song.list");
    await menu.getByRole("button", { name: "Relire" }).click();
    await expect(menu.locator("select").first().locator("option", { hasText: "Chant test : Refrain" })).toHaveCount(1);
    await expect(menu).not.toContainText("Chants illisibles");
  });
});

test("S7: every widget kind that needs a target says « Cible à choisir » when it has none", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "look", x: 0, y: 0, w: 2, h: 1 },
      { kind: "snapshot", x: 2, y: 0, w: 2, h: 1 },
      { kind: "channel-fader", x: 4, y: 0, w: 1, h: 4 },
      { kind: "group-fader", x: 5, y: 0, w: 1, h: 4 },
    ]);
    await login(page);
    await openReview(page);
    await expect(page.locator(".dgrid .cell .missing")).toHaveText(["Cible à choisir", "Cible à choisir", "Cible à choisir", "Cible à choisir"]);
  });
});

test("S8: the Tap's ⚠ says the MIDI clock is missing, and goes with the state", async ({ page }) => {
  const before = (await desk(page, "tempo.get")) as { bpm: number; source: string; clockMissing: boolean };
  try {
    await desk(page, "tempo.set", { source: "midi" });
    expect(((await desk(page, "tempo.get")) as { clockMissing: boolean }).clockMissing).toBe(true); // set up here, never assumed
    await login(page);
    const warn = page.locator(".dgrid .tap").getByRole("img", { name: /Horloge MIDI absente/ });
    await expect(warn).toBeVisible();
    await expect(warn).toHaveAttribute("title", /Horloge MIDI absente/);
    await expect(warn).toHaveAttribute("aria-label", /Horloge MIDI absente/);
    await desk(page, "tempo.set", { bpm: 120, source: "manual" });
    await expect(page.locator(".dgrid .tap small.warn")).toHaveCount(0);
  } finally {
    await desk(page, "tempo.set", { bpm: before.bpm, source: before.source });
  }
});

test("S10: closing an editor opened by « Avancé » (look, DCA, channel fader) gives the focus back to the widget it came from", async ({ page }) => {
  const dca = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
  await desk(page, "fader.put", { fader: { id: "revue-fader", name: "Fader revue", channels: [{ fixture: "bar-0", offset: 0 }], level: 0 } });
  try {
    await withDashboards(page, async () => {
      await reviewDashboard(page, [
        { kind: "look", target: "masks", x: 0, y: 0, w: 2, h: 1 },
        { kind: "group-fader", target: dca, x: 2, y: 0, w: 1, h: 4 },
        { kind: "channel-fader", target: "revue-fader", x: 3, y: 0, w: 1, h: 4 },
      ]);
      await login(page);
      await openReview(page);
      for (const id of ["w0", "w1", "w2"]) {
        await page.locator(`[data-widget="${id}"]`).click({ button: "right" });
        await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
        const editor = page.locator(".modal[role=dialog]");
        await expect(editor).toBeVisible();
        await editor.getByRole("button", { name: "Fermer" }).first().click();
        await expect(editor).toHaveCount(0);
        // the focus is on a control of that very widget, not lost on the page
        await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest("[data-widget]")?.getAttribute("data-widget") ?? "none")).toBe(id);
      }
    });
  } finally {
    await desk(page, "fader.delete", { id: "revue-fader" });
  }
});

// ---- fourth round

test("T1: closing an editor with Enter does not stop a momentary look, and a right-click on it plays nothing", async ({ page }) => {
  const sent: string[] = [];
  page.on("request", (r) => {
    const m = /\/commands\/(look\.go|look\.stop)$/.exec(r.url());
    if (m) sent.push(m[1]!);
  });
  await withDashboards(page, async () => {
    await reviewDashboard(page, [{ kind: "look", target: "masks", mode: "momentary", x: 0, y: 0, w: 2, h: 1 }]);
    await login(page);
    await openReview(page);
    // a right-click opens the menu: neither started nor stopped
    await page.locator('[data-widget="w0"]').click({ button: "right" });
    await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
    const editor = page.locator(".modal[role=dialog]");
    await expect(editor).toBeVisible();
    expect(sent).toEqual([]);
    // Enter on « Fermer » closes it on the key down: the key comes up on the look the focus went back to
    const close = editor.getByRole("button", { name: "Fermer" }).first();
    await close.focus();
    await page.keyboard.press("Enter");
    await expect(editor).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    // a real hold still plays and lets go
    await page.locator('[data-widget="w0"] button').focus();
    await page.keyboard.down("Space");
    await expect.poll(() => sent).toEqual(["look.go"]);
    await page.keyboard.up("Space");
    await expect.poll(() => sent).toEqual(["look.go", "look.stop"]);
  });
});

test("T2: an id with a quote does not take the page down when an editor closes", async ({ page }) => {
  const errors = watchErrors(page);
  await withDashboards(page, async () => {
    await desk(page, "dashboard.put", { dashboard: { id: "revue", name: "Revue", columns: 12, widgets: [{ id: 'w"5', kind: "look", target: "masks", x: 0, y: 0, w: 2, h: 1 }] } });
    await login(page);
    await openReview(page);
    await page.locator(".dgrid .cell").first().click({ button: "right" });
    await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
    const editor = page.locator(".modal[role=dialog]");
    await editor.getByRole("button", { name: "Fermer" }).first().click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator(".dgrid")).toBeVisible(); // the page is still there
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-widget]") !== null)).toBe(true);
  });
  expect(errors).toEqual([]);
});

test("T3: a DCA cannot be made shorter than 3 rows by its corner or by ⇡, and a limit pressed adds no step to undo", async ({ page }) => {
  await withDashboards(page, async () => {
    const target = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
    await reviewDashboard(page, [{ kind: "group-fader", target, x: 0, y: 0, w: 1, h: 4 }]);
    await login(page);
    await openReview(page);
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const cell = page.locator('[data-widget="w0"]');
    await cell.evaluate((e) => e.scrollIntoView({ block: "center" }));
    await cell.click();
    const place = page.locator(".editor .hint");
    await expect(place).toHaveText("0,0 · 1×4");
    const undo = page.getByRole("button", { name: "Défaire", exact: true });
    await expect(undo).toBeDisabled(); // the click that selected it changed nothing: no step to undo
    // the bottom corner pulled up out of the grid: 3 rows is where it stops
    const handle = (await cell.locator(".handle.se").boundingBox())!;
    const from = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x, from.y - 120, { steps: 6 });
    await page.mouse.move(from.x, from.y - 300, { steps: 6 });
    await page.mouse.up();
    await expect(place).toHaveText("0,0 · 1×3");
    // ⇡ at the limit changes nothing and leaves nothing to undo beyond the drag
    await undo.click(); // the drag undone: back to 4 rows, nothing left to undo
    await expect(place).toHaveText("0,0 · 1×4");
    await expect(undo).toBeDisabled();
    await page.getByRole("button", { name: "Raccourcir" }).click();
    await expect(place).toHaveText("0,0 · 1×3");
    await undo.click();
    await expect(undo).toBeDisabled(); // that ⇡ was one step, and only it
    await page.getByRole("button", { name: "Raccourcir" }).click();
    await page.getByRole("button", { name: "Raccourcir" }).click(); // already at 3: not a step
    await page.getByRole("button", { name: "Raccourcir" }).click();
    await expect(place).toHaveText("0,0 · 1×3");
    await undo.click();
    await expect(place).toHaveText("0,0 · 1×4");
    await expect(undo).toBeDisabled();
  });
});

/** [columns, rows] of the DCAs tried. */
const NAME_SIZES: Record<"touch" | "mouse", [number, number][]> = {
  touch: [[1, 3], [1, 4], [2, 3], [3, 3]],
  mouse: [[1, 3], [1, 4], [2, 3]],
};
const LIMITS = { none: undefined, clamp: { min: 0.1, max: 0.9 }, scale: { min: 0.1, max: 0.9, mode: "scale" } } as const;
/** What each DCA of the page shows, and whether each earlier way of showing it would have kept 40 px of rail without cutting. */
const READ_CELLS = `(() => {
  const choices = [[true, false, false], [false, false, false], [false, true, false], [false, true, true]];
  return [...document.querySelectorAll(".dgrid .cell")].map((cell) => {
    const fader = cell.querySelector(".fader");
    const parts = () => [fader.querySelector(".dca-label"), fader.querySelector(".level-line"), fader.querySelector(".limits"), fader.querySelector(".limits-inline")];
    const inside = (el) => {
      if (!el || getComputedStyle(el).display === "none") return true;
      const r = el.getBoundingClientRect(), c = cell.getBoundingClientRect();
      return r.left >= c.left && r.right <= c.right && r.bottom <= c.bottom;
    };
    const fits = () => parts().every(inside) && fader.querySelector(".track").getBoundingClientRect().height >= 40;
    const classes = [...fader.classList];
    const current = choices.findIndex(([two, inline, quiet]) => fader.classList.contains("two-lines") === two && fader.classList.contains("limits-inline-only") === inline && fader.classList.contains("limits-quiet") === quiet);
    const now = { fits: fits(), rail: fader.querySelector(".track").getBoundingClientRect().height };
    const earlierFit = [];
    for (let k = 0; k < current; k++) {
      fader.classList.toggle("two-lines", choices[k][0]);
      fader.classList.toggle("limits-inline-only", choices[k][1]);
      fader.classList.toggle("limits-quiet", choices[k][2]);
      earlierFit.push(fits());
    }
    fader.className = classes.join(" ");
    const visible = (el) => !!el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0 && inside(el);
    const shownLimits = [fader.querySelector(".limits"), fader.querySelector(".limits-inline")].find(visible);
    const name = fader.querySelector(".dca-name");
    const lines = Math.round(name.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(fader.querySelector(".dca-label")).lineHeight));
    const level = fader.querySelector(".level-line");
    const described = fader.querySelector("input[type=range]").getAttribute("aria-describedby");
    return { ...now, overflow: fader.hasAttribute("data-overflow"), lines, role: level.getAttribute("role"), hiddenDescription: described ? document.getElementById(described)?.hidden === true : null, current, earlierFit, shownText: shownLimits ? shownLimits.textContent.trim() : null, quiet: current === 3, describedText: described ? document.getElementById(described)?.textContent.trim() : null, level: fader.querySelector(".level-line").tabIndex, title: fader.querySelector(".dca-label").getAttribute("title") };
  });
})()`;
for (const [kind, width, height] of [
  ["touch", 820, 1180],
  ["touch", 1024, 768],
  ["touch", 1280, 800],
  ["mouse", 1440, 900],
] as const) {
  test(`T4 (${kind} ${width}): a DCA's name takes two lines exactly when the rail keeps 40 px with them, and its limits stay readable`, async ({ browser }) => {
    const ctx = await browser.newContext({ hasTouch: kind === "touch", viewport: { width, height }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const page = await ctx.newPage();
    const dash = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!;
    const target = dash.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
    const group = ((await desk(page, "group.list")) as { id: string; name: string }[]).find((g) => g.id === target)!;
    const long = "Contres bleus et rouges du fond et encore quelques mots pour le voir";
    const sizes = NAME_SIZES[kind];
    const check = async (mode: string, limits: unknown, at: string) => {
      const cells = (await page.evaluate(READ_CELLS)) as { overflow: boolean; lines: number; role: string | null; hiddenDescription: boolean | null; fits: boolean; current: number; earlierFit: boolean[]; shownText: string | null; quiet: boolean; describedText: string | null; level: number; title: string }[];
      for (const [i, [w, h]] of sizes.entries()) {
        const got = cells[i]!;
        const where = `${w}x${h}, limits ${mode}, ${at}`;
        expect(got.fits, `${where}: nothing past the cell's edges, a rail of 40 px`).toBe(true);
        // one state to hold since the level is never swapped for the range (decision of 2026-12-01): what fits is not an overflow
        expect(got.overflow, `${where}: the cell does not report an overflow`).toBe(false);
        expect(got.earlierFit.some(Boolean), `${where}: each earlier presentation would not have fit`).toBe(false);
        expect(got.title, where).toBe(long);
        // the name as drawn: two lines in the first presentation (a name long enough for them), one in the others
        expect(got.lines, `${where}: the lines of the name`).toBe(got.current === 0 ? 2 : 1);
        // never a group nor a stop of the keyboard, the last presentation included (decision of 2026-12-01)
        expect(got.role, `${where}: the level is never a group`).toBeNull();
        expect(got.level, `${where}: the level is not a stop of the keyboard`).toBe(-1);
        if (!limits) continue;
        expect(got.hiddenDescription, `${where}: the description is read by reference, not met in the reading order`).toBe(true);
        expect(got.describedText, `${where}: the fader is described by its range`).toBe(mode === "scale" ? "Limites : 10–90 %, course réduite" : "Limites : 10–90 %");
        const text = mode === "scale" ? "10–90 % ↕" : "10–90 %";
        if (got.quiet) expect(got.shownText, where).toBeNull();
        else expect(got.shownText, `${where}: the range as written, ↕ included`).toBe(text);
        // the last resort exists only where there is no room; at its full width a mouse's cell always shows the range
        if (kind === "mouse" && at.startsWith(String(width))) expect(got.quiet, where).toBe(false); // (narrower, the last resort is allowed)
      }
    };
    /** The last presentation keeps the level when it is touched or tabbed by: no range in its place, no stop of the keyboard. */
    const consult = async (mode: string, at: string) => {
      const quiets = page.locator(".dgrid .cell .fader.limits-quiet .level-line");
      const n = await quiets.count();
      if (mode === "scale" && kind === "mouse" && at === `${width - 180} px`) expect(n, "a narrowed mouse cell reaches the last presentation: the loop below runs").toBeGreaterThan(0);
      for (let q = 0; q < n; q++) {
        const level = quiets.nth(q);
        if (kind === "touch") await level.tap();
        else await level.click();
        await expect(level).not.toBeFocused();
        await expect(level.locator(".level-num"), `${at}: the level stays`).toBeVisible();
        await expect(level.locator(".limits-inline"), `${at}: no range in its place`).toBeHidden();
        // and by the keyboard: from the fader, Tab never comes to it
        const slider = level.locator("xpath=ancestor::*[contains(@class,'fader')][1]").locator("input[type=range]");
        await slider.focus();
        for (let k = 0; k < 3; k++) {
          await page.keyboard.press("Tab");
          expect(await level.evaluate((el) => el === document.activeElement), `${at}: Tab passes the level by`).toBe(false);
        }
        await page.evaluate("document.activeElement.blur()");
      }
    };
    try {
      await withDashboards(page, async () => {
        for (const [mode, limits] of Object.entries(LIMITS)) {
          await desk(page, "group.put", { group: { ...group, name: long, ...(limits ? { limits } : {}) } });
          await reviewDashboard(page, sizes.map(([w, h], k) => ({ kind: "group-fader", target, x: [0, 2, 4, 7][k]!, y: 0, w, h })));
          await page.goto("/");
          if (!(await page.locator("header.top").count())) await login(page);
          await openReview(page);
          await check(mode, limits, `${width} px`);
          await consult(mode, `${width} px`);
          // the same cells, the window made narrower: the observer measures again
          await page.setViewportSize({ width: width - 180, height });
          await page.waitForTimeout(250);
          await check(mode, limits, `${width - 180} px`);
          await consult(mode, `${width - 180} px`);
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(250);
          await check(mode, limits, `${width} px again`);
          // what the cell says changes while the page stays: the limits become wider (a ↕), the level gets more digits, the
          // lissage mark appears: each time the cell is measured again, though its size is the same
          if (mode === "clamp") {
            await desk(page, "group.put", { group: { ...group, name: long, limits: LIMITS.scale } });
            await page.waitForTimeout(400);
            await check("scale", LIMITS.scale, `${width} px, limits changed live`);
            for (const level of [0.09, 1]) {
              await desk(page, "group.level", { id: target, level });
              await page.waitForTimeout(400);
              await check("scale", LIMITS.scale, `${width} px, level ${level * 100} % live`);
            }
            await desk(page, "group.put", { group: { ...group, name: long, limits: LIMITS.scale, master: { ...(group as { master?: object }).master, smoothing: { curve: "linear", msPerStep: 20 } } } });
            await page.waitForTimeout(400);
            await check("scale", LIMITS.scale, `${width} px, smoothing live`);
            await desk(page, "group.put", { group: { ...group, name: long, limits } });
            await page.waitForTimeout(400);
          }
        }
      });
    } finally {
      await desk(page, "group.put", { group });
      await ctx.close();
    }
  });
}

/** A touch tablet page with one DCA of 1 x 3, its group named `name` (and given `limits`), the group put back at the end. */
async function oneDca(browser: Browser, name: string, limits: object | undefined, body: (page: Page, target: string, ctx: BrowserContext) => Promise<void>): Promise<void> {
  const { ctx, page } = await touchPage(browser, 1024, 768);
  const target = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target)!.target as string;
  const group = ((await desk(page, "group.list")) as { id: string; name: string }[]).find((g) => g.id === target)!;
  try {
    await withDashboards(page, async () => {
      await desk(page, "group.put", { group: { ...group, name, ...(limits ? { limits } : {}) } });
      await reviewDashboard(page, [{ kind: "group-fader", target, x: 0, y: 0, w: 1, h: 3 }]);
      await login(page);
      await openReview(page);
      await body(page, target, ctx);
    });
  } finally {
    await desk(page, "group.put", { group });
    await ctx.close();
  }
}
const FIT_NOW = `(() => { const f = document.querySelector(".dgrid .fader"); return { two: f.classList.contains("two-lines"), quiet: f.classList.contains("limits-quiet"), overflow: f.hasAttribute("data-overflow"), level: f.querySelector(".level-line").tabIndex, role: f.querySelector(".level-line").getAttribute("role") }; })()`;

test("T12: a drag of the level from 0 to 100 % measures the cell exactly when the digits change", async ({ browser }) => {
  await oneDca(browser, "Contres bleus et rouges du fond", undefined, async (page, target) => {
    await desk(page, "group.level", { id: target, level: 0 });
    await expect(page.locator(".dgrid .fader .level-num")).toHaveText("0%");
    await page.waitForTimeout(500);
    const runs = () => page.evaluate(() => Number(document.querySelector(".dgrid .fader")!.getAttribute("data-fits") ?? 0));
    const before = await runs();
    expect(before, "the cell was measured at least once: the counter counts").toBeGreaterThan(0);
    let percent = 0;
    // the steps of a drag, every one sent; the count read at 9, 10, 99 and 100 %, each shown before it is read
    for (const [stop, extra] of [[9, 0], [10, 1], [99, 1], [100, 2]] as const) {
      for (percent += 1; percent <= stop; percent++) await desk(page, "group.level", { id: target, level: percent / 100 });
      percent = stop;
      await expect(page.locator(".dgrid .fader .level-num")).toHaveText(`${stop}%`);
      await page.waitForTimeout(300);
      expect((await runs()) - before, `measures from 0 % to ${stop} %`).toBe(extra); // 9 -> 10 and 99 -> 100 widen the level
    }
  });
});

test("T9: a lissage mark that appears on the page changes the presentation when it makes the name wrap", async ({ browser }) => {
  await oneDca(browser, "i", undefined, async (page, target) => {
    // a name found by measure: one line without the ≈ mark, two with it
    const name = await page.evaluate(() => {
      const fader = document.querySelector(".dgrid .fader")!;
      const label = fader.querySelector(".dca-label")!;
      const ctx = document.createElement("canvas").getContext("2d")!;
      const cs = getComputedStyle(label);
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const room = (fader as HTMLElement).clientWidth;
      let text = "i";
      while (ctx.measureText(text + "i").width <= room) text += "i";
      return { text, spare: room - ctx.measureText(text).width };
    });
    expect(name.spare, "the name fills the line to within a few pixels").toBeLessThan(8);
    const group = ((await desk(page, "group.list")) as { id: string; name: string; master?: object }[]).find((g) => g.id === target)!;
    await desk(page, "group.put", { group: { ...group, name: name.text } });
    await page.waitForTimeout(400);
    expect(await page.evaluate(FIT_NOW), "one line, no mark: the first presentation").toMatchObject({ two: true });
    await desk(page, "group.put", { group: { ...group, name: name.text, master: { ...group.master, smoothing: { curve: "linear", msPerStep: 20 } } } });
    await page.waitForTimeout(400);
    await expect(page.locator(".dgrid .smoothed-mark")).toBeVisible();
    // the mark wraps the name onto a second line, which the rail cannot afford: one line
    expect(await page.evaluate(FIT_NOW), "the mark came: measured again").toMatchObject({ two: false, overflow: false });
  });
});

test("T10: leaving the edit mode takes the colour button back, and the cell is measured again", async ({ browser }) => {
  await oneDca(browser, "Contres bleus et rouges du fond et encore quelques mots", undefined, async (page) => {
    expect(await page.evaluate(FIT_NOW), "playing: the colour button is there, the rail has no room for two lines").toMatchObject({ two: false });
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect.poll(() => page.evaluate(FIT_NOW)).toMatchObject({ two: true }); // no colour button while editing
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    await expect.poll(() => page.evaluate(FIT_NOW)).toMatchObject({ two: false });
  });
});

test("T11: a DCA without limits that nothing fits keeps no focusable level, and says it overflows", async ({ browser }) => {
  await oneDca(browser, "Contres bleus et rouges du fond", undefined, async (page) => {
    // a cell too short for a rail of 40 px even with one line
    await page.addStyleTag({ content: ".dgrid .cell { height: 100px !important; }" });
    await expect.poll(() => page.evaluate(FIT_NOW)).toMatchObject({ overflow: true, quiet: false, role: null, level: -1 });
  });
});

test("T6: the smoothing mark stays beside a truncated DCA name", async ({ browser }) => {
  const { ctx, page } = await touchPage(browser, 1024, 768);
  const dash = ((await desk(page, "dashboard.list")) as Dashboard[])[0]!;
  const target = dash.widgets.find((w) => w.kind === "group-fader" && w.target)!.target;
  const group = ((await desk(page, "group.list")) as { id: string; name: string; master?: object }[]).find((g) => g.id === target)!;
  try {
    await desk(page, "group.put", { group: { ...group, name: "Un nom de groupe vraiment tres long pour le voir", master: { ...group.master, smoothing: { curve: "linear", msPerStep: 20 } } } });
    await withDashboards(page, async () => {
      await reviewDashboard(page, [
        { kind: "group-fader", target, x: 0, y: 0, w: 1, h: 3 },
        { kind: "group-fader", target, x: 2, y: 0, w: 1, h: 4 },
      ]);
      await login(page);
      await openReview(page);
      for (const i of [0, 1]) {
        const cell = page.locator(".dgrid .cell").nth(i);
        await expect(cell.locator(".smoothed-mark")).toBeVisible();
        // really seen: what is under the mark's centre is the mark, not the cell's edge or a cut line
        const seen = await cell.locator(".smoothed-mark").evaluate((el) => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(".smoothed-mark") === el && r.width > 0;
        });
        expect(seen).toBe(true);
      }
    });
  } finally {
    await desk(page, "group.put", { group });
    await ctx.close();
  }
});

test("T7: a momentary look and Blackout let go when the key is held and the focus moves on", async ({ page }) => {
  const sent: string[] = [];
  page.on("request", (r) => {
    const m = /\/commands\/(look\.go|look\.stop|blackout)$/.exec(r.url());
    if (m) sent.push(`${m[1]}${m[1] === "blackout" ? (JSON.parse(r.postData() ?? "{}") as { on?: boolean }).on : ""}`);
  });
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "look", target: "masks", mode: "momentary", x: 0, y: 0, w: 2, h: 1 },
      { kind: "blackout", mode: "momentary", x: 2, y: 0, w: 2, h: 1 },
    ]);
    await login(page);
    await openReview(page);
    await page.locator('[data-widget="w0"] button').focus();
    await page.keyboard.down("Space");
    await expect.poll(() => sent).toEqual(["look.go"]);
    await page.keyboard.press("Tab"); // the key comes up on another control
    await expect.poll(() => sent).toEqual(["look.go", "look.stop"]);
    await page.keyboard.up("Space");
    await expect(page.locator('[data-widget="w0"] button')).not.toHaveAttribute("data-held", /.*/);
    sent.length = 0;
    await page.locator('[data-widget="w1"] button').focus();
    await page.keyboard.down("Space");
    await expect.poll(() => sent).toEqual(["blackouttrue"]);
    await page.keyboard.press("Tab");
    await expect.poll(() => sent).toEqual(["blackouttrue", "blackoutfalse"]);
    await page.keyboard.up("Space");
  });
});

test("T5: the Tap's microphone is 44 px wide on a finger", async ({ browser }) => {
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    const { ctx, page } = await touchPage(browser, width, height);
    await login(page);
    const mic = page.locator(".dgrid .tap-cell > .mic").first();
    await mic.scrollIntoViewIfNeeded();
    expect((await mic.boundingBox())!.width).toBeGreaterThanOrEqual(43.5);
    await ctx.close();
  }
});

test("m11: in full screen, the way out says what it does", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Plein écran", exact: true }).click();
  await expect(page.getByRole("button", { name: "Quitter le plein écran" })).toContainText("Quitter");
  await page.getByRole("button", { name: "Quitter le plein écran" }).click();
  await expect(page.getByRole("button", { name: "Plein écran", exact: true })).toBeVisible();
});

test.describe("a dashboard opened after the topic spoke", () => {
  // the blackout is released even when a test times out: through its own request context, not the page's
  test.afterEach(async ({ request }) => {
    await command(request, "blackout", { on: false });
  });

  test("the song widget shows the song chosen before the dashboard was opened, without a new event", async ({ page, request }) => {
    const before = await command<{ song?: string }>(request, "song.state");
    await withDashboards(page, async () => {
      await reviewDashboard(page, [{ kind: "song-nav", x: 0, y: 0, w: 4, h: 1 }]);
      try {
        // chosen before the page exists (the hub does not replay light:song to a late client), without starting its
        // first section: its look would otherwise keep playing after the test
        await desk(page, "song.stop");
        await desk(page, "song.select", { id: "chant", start: false });
        await login(page);
        await openReview(page);
        await expect(page.locator(".dgrid .song-nav")).toContainText("Chant test");
      } finally {
        // no command goes back to « no song »: when there was none, the chosen one stays current (the other tests choose their own).
        // The section that was playing before the test is not put back either: that would launch its look again.
        if (before.song) await desk(page, "song.select", { id: before.song, start: false });
      }
    });
  });

  test("the blackout widget shows a blackout engaged before the dashboard was opened, without a new event", async ({ page }) => {
    await withDashboards(page, async () => {
      await reviewDashboard(page, [{ kind: "blackout", x: 0, y: 0, w: 3, h: 1 }]);
      await desk(page, "blackout", { on: true });
      await login(page);
      await openReview(page);
      await expect(page.locator(".dgrid button.blackout.on")).toBeVisible();
    });
  });
});

test("a momentary look or Blackout button held is let go when its dashboard leaves, and in the edit mode", async ({ page }) => {
  await withDashboards(page, async () => {
    await reviewDashboard(page, [
      { kind: "look", target: "masks", mode: "momentary", x: 0, y: 0, w: 3, h: 2 },
      { kind: "blackout", mode: "momentary", x: 4, y: 0, w: 3, h: 2 },
    ]);
    await desk(page, "look.stopall");
    const calls: string[] = [];
    page.on("request", (r) => {
      const name = r.url().split("/commands/")[1];
      if (name === "look.go" || name === "look.stop") calls.push(name);
      if (name === "blackout") calls.push(`${name} ${String((r.postDataJSON() as { on: boolean }).on)}`);
    });
    try {
      await login(page);
      for (const [selector, on, off] of [["button.look", "look.go", "look.stop"], ["button.blackout", "blackout true", "blackout false"]] as const) {
        const press = async () => {
          await openReview(page);
          const box = (await page.locator(`.dgrid .cell ${selector}`).boundingBox())!;
          calls.length = 0;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await expect.poll(() => calls).toEqual([on]);
        };
        // held while another dashboard opens: the button goes, what it held with it, once
        await press();
        await page.keyboard.press("1");
        await expect.poll(() => calls).toEqual([on, off]);
        await page.mouse.up();
        // held while the edit mode starts (the pencil, clicked without the held pointer)
        await press();
        await page.getByRole("button", { name: "Modifier la disposition" }).dispatchEvent("click");
        await expect.poll(() => calls).toEqual([on, off]);
        await page.mouse.up();
        await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
        // an ordinary press and release still sends one of each, nothing more
        await press();
        await page.mouse.up();
        await expect.poll(() => calls).toEqual([on, off]);
        await page.waitForTimeout(300);
        expect(calls).toEqual([on, off]);
      }
    } finally {
      await desk(page, "blackout", { on: false });
      await desk(page, "look.stopall");
    }
  });
});
