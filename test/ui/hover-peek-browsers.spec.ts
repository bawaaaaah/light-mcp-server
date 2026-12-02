/**
 * The look preview on hover (components/HoverPeek.tsx), in Chromium and in Firefox, windowed and in full screen (the
 * Live's kiosk). Reported on Firefox for Windows in full screen: no preview on hover. Not reproduced on macOS, headless
 * or not; these tests play the two things that browser may do there and that the preview must survive:
 * - the pointer comes over a look button without the browser reporting it (no pointerover, so React never calls
 *   onPointerEnter): its stale hover state after the full screen transition (Firefox's Win32 widget loses and finds
 *   the mouse again around its transition window), while every move over the button is still reported;
 * - a scroll event that moves nothing under the mouse (another scroller, or a scroll position put back), which used to
 *   close the preview as a real scroll does.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** Collects page errors and console errors; every test asserts there are none. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  return errors;
}

/** Into the Live's full screen (kiosk), and the page really is in the browser's full screen. */
async function fullScreen(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Plein écran" }).click();
  await expect(page.locator(".sidebar")).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true);
}

/** The real mouse, from the page's left edge to the middle of `button`, in a few moves. */
async function mouseOnto(page: Page, button: Locator): Promise<void> {
  await page.mouse.move(2, 300);
  const b = (await button.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
}

const lookButton = (page: Page) => page.locator(".dgrid .cell button", { hasText: "checker" }).first();

for (const screen of ["windowed", "full screen"] as const) {
  test.describe(screen, () => {
    test("a mouse resting on a look button shows its colours, even when the browser never said it came over", async ({ page }) => {
      const errors = watchErrors(page);
      await login(page);
      if (screen === "full screen") await fullScreen(page);
      // the plain case first
      const button = lookButton(page);
      const tip = page.locator(".hover-peek");
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      await expect(tip.locator(".preview.plain .cell")).toHaveCount(8);
      await page.mouse.move(2, 300);
      await expect(tip).toHaveCount(0);
      // then without any pointerover or pointerout reaching the page (React builds onPointerEnter from them): the moves over the button are enough
      await page.evaluate(() => {
        for (const type of ["pointerover", "pointerout", "mouseover", "mouseout"]) window.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
      });
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      await expect(button).not.toHaveAttribute("title"); // one bubble only
      await page.mouse.move(2, 300);
      await expect(tip).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("a scroll that moves nothing leaves the preview open, a real one closes it", async ({ page }) => {
      const errors = watchErrors(page);
      await login(page);
      if (screen === "full screen") await fullScreen(page);
      const button = lookButton(page);
      const tip = page.locator(".hover-peek");
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      // scroll events that move no button: the document's, and another scroller's
      await page.evaluate(() => {
        document.dispatchEvent(new Event("scroll"));
        document.querySelector(".dgrid-scroll")?.dispatchEvent(new Event("scroll"));
      });
      await page.waitForTimeout(150);
      await expect(tip).toBeVisible();
      // a real scroll moves the button away from where the preview hangs: closed (room added under the page, for a full screen it fits in)
      await page.evaluate(() => {
        document.body.style.paddingBottom = "2000px";
        window.scrollBy(0, 120);
      });
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await expect(tip).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("a click closes the preview, and moving on the same button does not bring it back", async ({ page }) => {
      const errors = watchErrors(page);
      await login(page);
      if (screen === "full screen") await fullScreen(page);
      const button = lookButton(page);
      const tip = page.locator(".hover-peek");
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      const b = (await button.boundingBox())!;
      await page.mouse.down();
      await page.mouse.up();
      await expect(tip).toHaveCount(0);
      await page.mouse.move(b.x + b.width / 2 + 4, b.y + b.height / 2 + 2, { steps: 3 });
      await page.waitForTimeout(700); // longer than the hover delay
      await expect(tip).toHaveCount(0);
      // out and back: shown again
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      await page.mouse.move(2, 300);
      await page.evaluate(async () => {
        await fetch("/api/plugins/light/commands/look.stopall", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: "{}" });
      });
      expect(errors).toEqual([]);
    });

    test("a finger moving elsewhere is not the mouse leaving: a closed preview stays closed", async ({ page }) => {
      const errors = watchErrors(page);
      await login(page);
      if (screen === "full screen") await fullScreen(page);
      const button = lookButton(page);
      const tip = page.locator(".hover-peek");
      await mouseOnto(page, button);
      await expect(tip).toBeVisible();
      // closed by a click (Escape would also leave the browser's full screen)
      await page.mouse.down();
      await page.mouse.up();
      await expect(tip).toHaveCount(0);
      // a touch move far from the button (a hybrid laptop's screen), then the mouse moves a little on the same button
      await page.evaluate(() => {
        const target = document.querySelector("header.top") ?? document.body;
        target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 }));
      });
      const b = (await button.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2 + 3, b.y + b.height / 2 + 1, { steps: 2 });
      await page.waitForTimeout(700); // longer than the hover delay
      await expect(tip).toHaveCount(0);
      await page.mouse.move(2, 300);
      await page.evaluate(async () => {
        await fetch("/api/plugins/light/commands/look.stopall", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: "{}" });
      });
      expect(errors).toEqual([]);
    });

    test("a finger touching and lifting off another button does not bring a closed preview back", async ({ page }) => {
      const errors = watchErrors(page);
      await login(page);
      if (screen === "full screen") await fullScreen(page);
      const a = lookButton(page);
      const other = page.locator(".dgrid .cell button.look", { hasNotText: "checker" }).first(); // B: another look button
      await expect(other).toBeVisible();
      const tip = page.locator(".hover-peek");
      await mouseOnto(page, a);
      await expect(tip).toBeVisible();
      // closed by a click on A; the mouse stays on A
      await page.mouse.down();
      await page.mouse.up();
      await expect(tip).toHaveCount(0);
      // a finger touches then lifts off B: pointerover/down/up/out/leave of a touch pointer, as a hybrid device reports them
      await other.evaluate((el) => {
        const init = { bubbles: true, pointerType: "touch", pointerId: 7, isPrimary: true };
        el.dispatchEvent(new PointerEvent("pointerover", init));
        el.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
        el.dispatchEvent(new PointerEvent("pointerdown", init));
        el.dispatchEvent(new PointerEvent("pointerup", init));
        el.dispatchEvent(new PointerEvent("pointerout", init));
        el.dispatchEvent(new PointerEvent("pointerleave", { ...init, bubbles: false }));
      });
      // a little mouse move on A: still closed
      const b = (await a.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2 + 3, b.y + b.height / 2 + 1, { steps: 2 });
      await page.waitForTimeout(700); // longer than the hover delay
      await expect(tip).toHaveCount(0);
      await page.mouse.move(2, 300);
      await page.evaluate(async () => {
        await fetch("/api/plugins/light/commands/look.stopall", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: "{}" });
      });
      expect(errors).toEqual([]);
    });
  });
}
