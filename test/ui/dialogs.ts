import type { Dialog, Locator, Page } from "@playwright/test";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";

/**
 * What a test answers a question with: the built-in window of `askConfirm` (components/AskConfirm.tsx), through the same
 * handler shape as a Playwright Dialog. The browser's own `confirm`, `alert` and `prompt` are gone from the interface: one that
 * appears is dismissed and fails the test, in every spec (the automatic fixture of `test/ui/fixtures.ts`).
 */
export type Asked = Pick<Dialog, "type" | "message" | "accept" | "dismiss">;

/** Stops a watcher that waits for a question (one already being answered is finished). */
export type Cancel = () => Promise<void>;

function builtIn(page: Page, handler: (d: Asked) => unknown, once: boolean): Cancel {
  let closed = false;
  let cancelled = false;
  let wake!: () => void;
  const woken = new Promise<void>((resolve) => { wake = resolve; });
  page.once("close", () => { closed = true; });
  // a failure that is not the page going away fails the test, instead of silencing the watcher
  const fail = (e: unknown): void => { if (!closed) void Promise.reject(e instanceof Error ? e : new Error(String(e))); };
  const finished = (async () => {
    while (!closed && !cancelled) {
      const fresh = page.locator(".ask-confirm:not([data-answered])").first();
      try {
        // never settles on its own when no question comes: `woken` ends the wait of a cancelled watcher
        await Promise.race([fresh.waitFor({ state: "visible", timeout: 0 }), woken]);
      } catch {
        return; // the page closed
      }
      if (cancelled) return;
      const handle = await fresh.elementHandle({ timeout: 2000 }).catch(() => null);
      if (!handle) continue;
      if (cancelled) return; // cancelled while the handle was fetched: the window is not ours to claim
      let message: string;
      let buttons: Awaited<ReturnType<typeof handle.$$>>;
      try {
        // the question is claimed in one evaluation: of two watchers on the same window, only one gets it, the other waits for the next
        const claimed = await handle.evaluate((el) => (el.hasAttribute("data-answered") ? false : (el.setAttribute("data-answered", ""), true)));
        if (!claimed) continue;
        message = await handle.$eval(".ask-confirm-text", (el) => (el as HTMLElement).innerText);
        buttons = await handle.$$("button");
      } catch (e) {
        if (closed) return; // the page went away while the question was read
        // the window was removed under us: the next question is still ours; any other error (a window without its text) is a failure
        if (e instanceof Error && /not attached/.test(e.message)) continue;
        fail(e);
        if (once) return;
        continue;
      }
      let answered = false;
      const seenAt = Date.now();
      const asked: Asked = {
        type: () => "confirm",
        message: () => message,
        // a « oui » in the guard time of the window is the second press of a double click, ignored: wait it out like a person
        accept: async () => {
          answered = true;
          await page.waitForTimeout(Math.max(0, SHEET_GUARD_MS + 100 - (Date.now() - seenAt)));
          await buttons[buttons.length - 1]!.click();
        },
        dismiss: async () => { answered = true; await buttons[0]!.click(); },
      };
      try {
        await handler(asked);
        if (!answered) await asked.dismiss();
        // a window that is already removed from the page is as closed as a hidden one
        await handle.waitForElementState("hidden").catch((e: Error) => { if (!/not attached/.test(e.message)) throw e; });
      } catch (e) {
        fail(e);
        if (once) return;
        continue;
      }
      if (once) return;
    }
  })();
  return () => { cancelled = true; wake(); return finished; };
}

/**
 * Presses the « oui » of a question like a person: after the guard time of the window, in which a press is the second one of
 * a double click and ignored (SHEET_GUARD_MS in web/src/preview-first.ts).
 */
export async function pressYes(yes: Locator): Promise<void> {
  await yes.waitFor();
  await yes.page().waitForTimeout(SHEET_GUARD_MS + 100);
  await yes.click();
}

/**
 * Answers « Abandonner » to the question an editor asks before a changed draft is lost (« Fermer », back or Escape:
 * docs/specs/ui-dashboards.md, « Fermeture et brouillon »), once its double-click guard is over.
 */
export async function discardDraft(page: Page): Promise<void> {
  await pressYes(page.getByRole("dialog", { name: /^Abandonner les modifications de ce/ }).getByRole("button", { name: "Abandonner", exact: true }));
}

/** Reads and declines a question that the test has triggered, returning once the window is gone. */
export async function dismissQuestion(page: Page): Promise<string> {
  const box = page.locator(".ask-confirm");
  const message = await box.locator(".ask-confirm-text").innerText({ timeout: 5000 });
  await box.getByRole("button").first().click({ timeout: 5000 });
  await box.waitFor({ state: "detached", timeout: 5000 });
  return message;
}

/** Answers the next question in the built-in window; the result stops the wait when no question was asked. */
export function onceDialog(page: Page, handler: (d: Asked) => unknown): Cancel {
  return builtIn(page, handler, true);
}

/** Answers every question until the page closes or the result is called. */
export function onDialog(page: Page, handler: (d: Asked) => unknown): Cancel {
  return builtIn(page, handler, false);
}
