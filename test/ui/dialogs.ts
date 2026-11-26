import type { Dialog, Page } from "@playwright/test";

/**
 * What a test answers a question with: the browser's own dialog (`window.confirm`, still used on pages not yet moved) or the
 * built-in window of `askConfirm` (components/AskConfirm.tsx). Both reach the same handler, as a Dialog would.
 */
export type Asked = Pick<Dialog, "type" | "message" | "accept" | "dismiss">;

function builtIn(page: Page, handler: (d: Asked) => unknown, once: boolean, taken: { value: boolean }): void {
  let closed = false;
  page.once("close", () => { closed = true; });
  void (async () => {
    while (!closed) {
      // a question already answered (its window still closing) is never answered twice
      const fresh = page.locator(".ask-confirm:not([data-answered])").first();
      try {
        await fresh.waitFor({ state: "visible", timeout: 0 });
      } catch {
        return;
      }
      if (taken.value) return;
      const handle = await fresh.elementHandle({ timeout: 2000 }).catch(() => null);
      if (!handle) continue;
      if (once) taken.value = true;
      await handle.evaluate((el) => el.setAttribute("data-answered", ""));
      const message = await handle.$eval(".ask-confirm-text", (el) => (el as HTMLElement).innerText);
      const buttons = await handle.$$("button");
      let answered = false;
      const asked: Asked = {
        type: () => "confirm",
        message: () => message,
        accept: async () => { answered = true; await buttons[buttons.length - 1]!.click(); },
        dismiss: async () => { answered = true; await buttons[0]!.click(); },
      };
      try {
        await handler(asked);
        if (!answered) await asked.dismiss();
        await handle.waitForElementState("hidden");
      } catch {
        return;
      }
      if (once) return;
    }
  })();
}

/** Answers the next question, native or built-in. */
export function onceDialog(page: Page, handler: (d: Asked) => unknown): void {
  const taken = { value: false };
  page.once("dialog", (d) => {
    if (taken.value) return void d.dismiss();
    taken.value = true;
    return handler(d);
  });
  builtIn(page, handler, true, taken);
}

/** Answers every question until the page closes, native or built-in. */
export function onDialog(page: Page, handler: (d: Asked) => unknown): void {
  page.on("dialog", (d) => void handler(d));
  builtIn(page, handler, false, { value: false });
}
