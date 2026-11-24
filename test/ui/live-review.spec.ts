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
