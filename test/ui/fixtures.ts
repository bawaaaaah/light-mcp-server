import { expect, test as base, type BrowserContext, type Dialog } from "@playwright/test";

/**
 * The `test` of every UI spec. The browser's own `confirm`, `alert` and `prompt` are gone from the interface (every question
 * goes through `askConfirm`, components/AskConfirm.tsx, and ESLint forbids the native ones in web/src): a native dialog that
 * appears is a regression. The automatic fixture `nativeDialogs` dismisses it at once (the page must not hang), records it,
 * and fails the test at teardown. It watches every context of the test's browser: the default one and the ones a test
 * opens itself (`browser.newContext`, `browser.newPage`). A browser a spec launches on its own is not watched.
 *
 * A test that provokes a native dialog on purpose reads `nativeDialogs` and empties it once it has checked it.
 */
export const test = base.extend<{ nativeDialogs: string[] }>({
  nativeDialogs: [
    async ({ browser }, provide) => {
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
      try {
        await provide(natives);
      } finally {
        browser.off("context", watch);
        // a context made before the test (a `beforeAll`) outlives it: the next test watches it again
        for (const ctx of watched) ctx.off("dialog", record);
      }
      expect(natives, "native dialogs appeared (dismissed); use askConfirm instead").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
