import { expect, test, type Page } from "@playwright/test";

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

/** The calls to `group.flash` the page makes, in order. */
function recordFlash(page: Page): boolean[] {
  const calls: boolean[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/commands/group.flash")) calls.push((r.postDataJSON() as { on: boolean }).on);
  });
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
  await expect(status).toHaveCount(0);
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
    await expect(missing).toContainText("clic droit");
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
    expect(((await desk(page, "dashboard.list")) as Dashboard[]).find((d) => d.id === "revue")!.widgets).toHaveLength(0);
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
    const asked: string[] = [];
    page.once("dialog", (d) => (asked.push(d.message()), void d.dismiss()));
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    await expect.poll(() => asked.length).toBe(1);
    await expect(page.getByRole("button", { name: "Enregistrer", exact: true })).toBeVisible(); // still editing
    page.once("dialog", (d) => void d.accept());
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
    const label = page.locator(".dgrid .fader label").first();
    const box = (await label.boundingBox())!;
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await page.waitForTimeout(800);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
    await ctx.close();
  });
});

test("m11: in full screen, the way out says what it does", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Plein écran", exact: true }).click();
  await expect(page.getByRole("button", { name: "Quitter le plein écran" })).toContainText("Quitter");
  await page.getByRole("button", { name: "Quitter le plein écran" }).click();
  await expect(page.getByRole("button", { name: "Plein écran", exact: true })).toBeVisible();
});
