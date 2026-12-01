import type { Dialog, Page } from "@playwright/test";

/**
 * What a test answers a question with: the built-in window of `askConfirm` (components/AskConfirm.tsx), through the same
 * handler shape as a Playwright Dialog. The browser's own `confirm`, `alert` and `prompt` are gone from the interface: one that
 * appears is dismissed and fails the test (an unhandled rejection), see `refuseNative`.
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
      let message: string;
      let buttons: Awaited<ReturnType<typeof handle.$$>>;
      try {
        await handle.evaluate((el) => el.setAttribute("data-answered", ""));
        message = await handle.$eval(".ask-confirm-text", (el) => (el as HTMLElement).innerText);
        buttons = await handle.$$("button");
      } catch {
        return; // the page went away while the question was read
      }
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

/** A browser dialog is a regression: it is dismissed (the page must not hang) and fails the test. */
function refuseNative(page: Page): void {
  page.on("dialog", (d) => {
    const message = `a native ${d.type()} dialog appeared: ${d.message()}`;
    void d.dismiss().finally(() => { void Promise.reject(new Error(message)); });
  });
}

/** Answers the next question in the built-in window. */
export function onceDialog(page: Page, handler: (d: Asked) => unknown): void {
  refuseNative(page);
  builtIn(page, handler, true, { value: false });
}

/** Answers every question until the page closes. */
export function onDialog(page: Page, handler: (d: Asked) => unknown): void {
  refuseNative(page);
  builtIn(page, handler, false, { value: false });
}
