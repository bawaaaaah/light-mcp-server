import type { Dialog, Page } from "@playwright/test";

/**
 * What a test answers a question with: the built-in window of `askConfirm` (components/AskConfirm.tsx), through the same
 * handler shape as a Playwright Dialog. The browser's own `confirm`, `alert` and `prompt` are gone from the interface: one that
 * appears is dismissed and fails the test (an unhandled rejection), see `refuseNative`.
 */
export type Asked = Pick<Dialog, "type" | "message" | "accept" | "dismiss">;

function builtIn(page: Page, handler: (d: Asked) => unknown, once: boolean): void {
  let closed = false;
  page.once("close", () => { closed = true; });
  // a failure that is not the page going away fails the test, instead of silencing the watcher
  const fail = (e: unknown): void => { if (!closed) void Promise.reject(e instanceof Error ? e : new Error(String(e))); };
  void (async () => {
    while (!closed) {
      const fresh = page.locator(".ask-confirm:not([data-answered])").first();
      try {
        await fresh.waitFor({ state: "visible", timeout: 0 });
      } catch {
        return; // the page closed
      }
      const handle = await fresh.elementHandle({ timeout: 2000 }).catch(() => null);
      if (!handle) continue;
      let message: string;
      let buttons: Awaited<ReturnType<typeof handle.$$>>;
      try {
        // the question is claimed in one evaluation: of two watchers on the same window, only one gets it, the other waits for the next
        const claimed = await handle.evaluate((el) => (el.hasAttribute("data-answered") ? false : (el.setAttribute("data-answered", ""), true)));
        if (!claimed) continue;
        message = await handle.$eval(".ask-confirm-text", (el) => (el as HTMLElement).innerText);
        buttons = await handle.$$("button");
      } catch {
        if (closed) return; // the page went away while the question was read
        continue; // the window closed under us: the next question is still ours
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
      } catch (e) {
        fail(e);
        if (once) return;
        continue;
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
  builtIn(page, handler, true);
}

/** Answers every question until the page closes. */
export function onDialog(page: Page, handler: (d: Asked) => unknown): void {
  refuseNative(page);
  builtIn(page, handler, false);
}
