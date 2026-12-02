import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { onceDialog, onDialog } from "./dialogs.js";

/** A page with the markup of `askConfirm`'s window: one question, answered by removing the window. */
async function ask(page: Page, text: string): Promise<void> {
  await page.evaluate((message) => {
    const box = document.createElement("div");
    box.className = "ask-confirm";
    const p = document.createElement("p");
    p.className = "ask-confirm-text";
    p.textContent = message;
    box.appendChild(p);
    for (const label of ["Annuler", "Confirmer"]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => box.remove());
      box.appendChild(b);
    }
    document.body.appendChild(box);
  }, text);
}

test.describe("the dialog watchers", () => {
  test("two watchers on one window: only one answers a question", async ({ page }) => {
    await page.setContent("<body></body>");
    const seen: string[] = [];
    onDialog(page, (d) => { seen.push(`a:${d.message()}`); return d.accept(); });
    onDialog(page, (d) => { seen.push(`b:${d.message()}`); return d.accept(); });
    await ask(page, "Une question");
    await expect(page.locator(".ask-confirm")).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(seen).toHaveLength(1);
  });

  test("a permanent watcher answers every question, a once watcher only the next one", async ({ page }) => {
    await page.setContent("<body></body>");
    const all: string[] = [];
    const first: string[] = [];
    onDialog(page, (d) => { all.push(d.message()); return d.accept(); });
    onceDialog(page, (d) => { first.push(d.message()); return d.accept(); });
    for (const q of ["un", "deux", "trois"]) {
      await ask(page, q);
      await expect(page.locator(".ask-confirm")).toHaveCount(0);
    }
    await page.waitForTimeout(300);
    expect(all.length + first.length).toBe(3);
    expect(first.length).toBeLessThanOrEqual(1);
  });

  test("a window that cannot be read fails the test instead of being skipped", async ({ page }) => {
    test.fail(); // expected to fail: the watcher reports the unreadable window (a silent skip would make this test pass, and so fail)
    await page.setContent("<body></body>");
    onceDialog(page, (d) => d.accept());
    await page.evaluate(() => {
      const box = document.createElement("div");
      box.className = "ask-confirm";
      box.textContent = "no text element";
      document.body.appendChild(box);
    });
    await page.waitForTimeout(1500);
  });

  test("a watcher cancelled while it fetches the window does not claim it", async ({ page }) => {
    await page.setContent("<body></body>");
    // the fetch of the window's handle is slowed down, so that the cancel lands exactly between the fetch and the claim
    const slow = new Proxy(page, {
      get(target, prop) {
        if (prop === "locator") {
          return (selector: string) => {
            const first = target.locator(selector).first();
            return { first: () => ({ waitFor: (o?: Parameters<typeof first.waitFor>[0]) => first.waitFor(o), elementHandle: async (o?: Parameters<typeof first.elementHandle>[0]) => { await new Promise((r) => setTimeout(r, 400)); return first.elementHandle(o); } }) };
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const seen: string[] = [];
    const cancel = onceDialog(slow, (d) => { seen.push(d.message()); return d.accept(); });
    await ask(page, "Pour personne");
    await page.waitForTimeout(150); // the watcher has seen the window and waits for its handle
    cancel();
    await page.waitForTimeout(1200);
    await expect(page.locator(".ask-confirm")).toHaveCount(1);
    expect(seen).toEqual([]);
  });

  test("a cancelled watcher leaves the next question alone", async ({ page }) => {
    await page.setContent("<body></body>");
    const seen: string[] = [];
    const cancel = onceDialog(page, (d) => { seen.push(d.message()); return d.accept(); });
    cancel();
    await ask(page, "Pour personne");
    await page.waitForTimeout(400);
    await expect(page.locator(".ask-confirm")).toHaveCount(1);
    expect(seen).toEqual([]);
  });
});

test.describe("the native dialog fixture", () => {
  test("records a native confirm, dismisses it, and lets a test that expects it empty the record", async ({ page, nativeDialogs }) => {
    await page.setContent("<body></body>");
    expect(await page.evaluate(() => confirm("Vraiment ?"))).toBe(false);
    expect(nativeDialogs).toEqual(["confirm: Vraiment ?"]);
    nativeDialogs.length = 0;
  });

  test("a native confirm on the test's page fails the test", async ({ page }) => {
    test.fail(); // expected to fail: the fixture's teardown reports the dialog (without the check this test would pass, and so fail)
    await page.setContent("<body></body>");
    expect(await page.evaluate(() => confirm("Vraiment ?"))).toBe(false);
  });

  test("a native alert in a context the test opens itself fails the test", async ({ browser }) => {
    test.fail(); // expected to fail, as above: the contexts a test makes are watched too
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.setContent("<body></body>");
      await page.evaluate(() => alert("Bonjour"));
    } finally {
      await context.close();
    }
  });
});
