import { expect, test as base, type Browser, type BrowserContext, type Dialog, type Page } from "@playwright/test";

/** What `watchNativeDialogs` gives back: the dialogs seen so far (« type: message »), and how to stop watching. */
export interface NativeDialogWatch {
  natives: string[];
  /** How many contexts are watched now (a closed one is let go). */
  contexts: () => number;
  stop: () => void;
}

/**
 * Watches every context of a browser, the ones it already has and the ones made later, until each closes: a native dialog
 * is dismissed at once (the page must not hang) and recorded. Nothing fails here: the caller checks `natives`.
 */
export function watchNativeDialogs(browser: Browser): NativeDialogWatch {
  const natives: string[] = [];
  const record = (d: Dialog): void => {
    natives.push(`${d.type()}: ${d.message()}`);
    // another listener (a test's own) may have answered it already, or the page may be closing
    void d.dismiss().catch(() => {});
  };
  const watched = new Map<BrowserContext, () => void>();
  const unwatch = (ctx: BrowserContext): void => {
    const off = watched.get(ctx);
    if (!off) return;
    watched.delete(ctx);
    off();
  };
  const watch = (ctx: BrowserContext): void => {
    if (watched.has(ctx)) return;
    const closed = (): void => unwatch(ctx);
    ctx.on("dialog", record);
    ctx.on("close", closed);
    watched.set(ctx, () => {
      ctx.off("dialog", record);
      ctx.off("close", closed);
    });
  };
  for (const ctx of browser.contexts()) watch(ctx);
  browser.on("context", watch);
  return {
    natives,
    contexts: () => watched.size,
    stop: () => {
      browser.off("context", watch);
      for (const ctx of [...watched.keys()]) unwatch(ctx);
    },
  };
}

/** The message of the check that no native dialog appeared. */
export const NO_NATIVE_DIALOG = "native dialogs appeared (dismissed); use askConfirm instead";

/** Fails with NO_NATIVE_DIALOG and the dialogs seen when there is any. */
export function expectNoNativeDialog(natives: readonly string[]): void {
  expect(natives, NO_NATIVE_DIALOG).toEqual([]);
}

/**
 * The `test` of every UI spec. The browser's own `confirm`, `alert` and `prompt` are gone from the interface (every question
 * goes through `askConfirm`, components/AskConfirm.tsx, and ESLint forbids the native ones in web/src): a native dialog that
 * appears is a regression.
 *
 * The worker's browser is watched from the start of the worker, before any `beforeAll`, to its end (`dialogWatch`): every
 * context, the default one of a test, the ones a test or a hook opens itself (`browser.newContext`, `browser.newPage`), even
 * opened and closed within a `beforeAll`. A native dialog is dismissed at once and recorded. Each test fails at its teardown
 * when the record is not empty, with what it holds: its own dialogs and those of the hooks before it (a `beforeAll`), then
 * the record is emptied. A dialog after the last test (an `afterAll`) fails the worker's teardown.
 *
 * A test that provokes a native dialog on purpose reads `nativeDialogs` and empties it once it has checked it. A spec that
 * needs another engine asks for it with `test.use({ browserName })` (nav-drawer.spec.ts) rather than launching a browser of
 * its own, which nothing would watch.
 */
export const test = base.extend<{ nativeDialogs: string[] }, { dialogWatch: NativeDialogWatch }>({
  dialogWatch: [
    async ({ browser }, provide) => {
      const watch = watchNativeDialogs(browser);
      try {
        await provide(watch);
      } finally {
        watch.stop();
      }
      expectNoNativeDialog(watch.natives);
    },
    { scope: "worker", auto: true },
  ],
  nativeDialogs: [
    async ({ dialogWatch }, provide) => {
      await provide(dialogWatch.natives);
      // emptied whatever the outcome: one test's dialogs fail that test only
      expectNoNativeDialog(dialogWatch.natives.splice(0));
    },
    { auto: true },
  ],
});

/** Freeze an installed clock before the gesture. Its target stays ahead even if the worker is descheduled. */
export async function pauseClock(page: Page): Promise<void> {
  await page.clock.pauseAt(new Date(Date.now() + test.info().timeout));
}

export { expect };
