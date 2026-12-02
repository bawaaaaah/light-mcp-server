import { expect, test as base, type Browser, type BrowserContext, type Dialog } from "@playwright/test";

/** What `watchNativeDialogs` gives back: the dialogs seen so far (« type: message »), and how to stop watching. */
export interface NativeDialogWatch {
  natives: string[];
  stop: () => void;
}

/**
 * Watches every context of a browser, the ones it already has and the ones made later: a native dialog is dismissed at
 * once (the page must not hang) and recorded. Nothing fails here: the caller checks `natives`.
 */
export function watchNativeDialogs(browser: Browser): NativeDialogWatch {
  const natives: string[] = [];
  const record = (d: Dialog): void => {
    natives.push(`${d.type()}: ${d.message()}`);
    // another listener (a test's own) may have answered it already, or the page may be closing
    void d.dismiss().catch(() => {});
  };
  const watched = new Set<BrowserContext>();
  const watch = (ctx: BrowserContext): void => {
    if (watched.has(ctx)) return;
    watched.add(ctx);
    ctx.on("dialog", record);
  };
  for (const ctx of browser.contexts()) watch(ctx);
  browser.on("context", watch);
  return {
    natives,
    stop: () => {
      browser.off("context", watch);
      for (const ctx of watched) ctx.off("dialog", record);
    },
  };
}

/** The message of the check that no native dialog appeared. */
export const NO_NATIVE_DIALOG = "native dialogs appeared (dismissed); use askConfirm instead";

/**
 * The `test` of every UI spec. The browser's own `confirm`, `alert` and `prompt` are gone from the interface (every question
 * goes through `askConfirm`, components/AskConfirm.tsx, and ESLint forbids the native ones in web/src): a native dialog that
 * appears is a regression. The automatic fixture `nativeDialogs` dismisses it at once, records it, and fails the test at
 * teardown. It watches every context of the test's browser while the test runs: the default one, the ones a test opens
 * itself (`browser.newContext`, `browser.newPage`) and a context a `beforeAll` made, but only during the tests (a dialog
 * in a `beforeAll` or `afterAll` hook itself is not seen). A spec that launches a browser of its own watches it with
 * `watchNativeDialogs` (nav-drawer.spec.ts).
 *
 * A test that provokes a native dialog on purpose reads `nativeDialogs` and empties it once it has checked it.
 */
export const test = base.extend<{ nativeDialogs: string[] }>({
  nativeDialogs: [
    async ({ browser }, provide) => {
      const watch = watchNativeDialogs(browser);
      try {
        await provide(watch.natives);
      } finally {
        watch.stop();
      }
      expect(watch.natives, NO_NATIVE_DIALOG).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
