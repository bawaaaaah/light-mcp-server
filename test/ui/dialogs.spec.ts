import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, expectNoNativeDialog, NO_NATIVE_DIALOG, test, watchNativeDialogs } from "./fixtures.js";
import { onceDialog, onDialog } from "./dialogs.js";

/** What one test of a case run apart ended with: its status and its errors, without the terminal's colours. */
interface CaseResult {
  status: string;
  errors: string[];
}

interface ReportSuite {
  suites?: ReportSuite[];
  specs?: { tests: { results: { status: string; errors: { message?: string }[] }[] }[] }[];
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WIRING_CONFIG = fileURLToPath(new URL("wiring/playwright.config.ts", import.meta.url));

/**
 * Runs one case of test/ui/wiring in a Playwright of its own (its config: no server, its results out of the repository) and
 * gives back what each of its tests ended with, read from the JSON report. The variables of this worker are left out, so the
 * child is a runner of its own and not taken for a worker of this one.
 */
async function runCase(file: string): Promise<CaseResult[]> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(TEST_|PW_)/.test(key)) env[key] = value;
  env.WIRING_OUTPUT = process.env.UI_RUN_DIR;
  const child = spawn("npx", ["playwright", "test", "--config", WIRING_CONFIG, file], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  await new Promise<void>((resolve, reject) => { child.on("error", reject); child.on("close", () => resolve()); });
  let report: { suites: ReportSuite[]; errors: { message?: string }[] };
  try {
    report = JSON.parse(out) as typeof report;
  } catch {
    throw new Error(`the case run gave no JSON report: ${err || out}`);
  }
  expect(report.errors.map((e) => e.message), "errors of the case run outside its tests").toEqual([]);
  const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
  const results: CaseResult[] = [];
  const walk = (suite: ReportSuite): void => {
    for (const spec of suite.specs ?? []) for (const t of spec.tests) for (const r of t.results) results.push({ status: r.status, errors: r.errors.map((e) => plain(e.message ?? "")) });
    for (const inner of suite.suites ?? []) walk(inner);
  };
  for (const suite of report.suites) walk(suite);
  return results;
}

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

  test("a window that cannot be read fails the test instead of being skipped", async () => {
    test.setTimeout(60_000);
    // run apart (wiring/unreadable-window.case.ts), so that the error itself is read: the watcher's, and nothing else
    const [result] = await runCase("unreadable-window.case.ts");
    expect(result?.status).toBe("failed");
    expect(result?.errors).toHaveLength(1);
    expect(result?.errors[0]).toContain('Failed to find element matching selector ".ask-confirm-text"');
  });

  test("a watcher cancelled while it fetches the window does not claim it", async ({ page }) => {
    await page.setContent("<body></body>");
    let fetching!: () => void;
    let release!: () => void;
    const fetchingHandle = new Promise<void>((resolve) => { fetching = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const slow = new Proxy(page, {
      get(target, prop) {
        if (prop === "locator") {
          return (selector: string) => {
            const first = target.locator(selector).first();
            return { first: () => ({
              waitFor: (o?: Parameters<typeof first.waitFor>[0]) => first.waitFor(o),
              elementHandle: async (o?: Parameters<typeof first.elementHandle>[0]) => {
                const handle = await first.elementHandle(o);
                fetching();
                await resume;
                return handle;
              },
            }) };
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const seen: string[] = [];
    const cancel = onceDialog(slow, (d) => { seen.push(d.message()); return d.accept(); });
    await ask(page, "Pour personne");
    await fetchingHandle;
    const finished = cancel();
    release();
    await finished;
    await expect(page.locator(".ask-confirm")).toHaveCount(1);
    expect(seen).toEqual([]);
  });

  test("a cancelled watcher leaves the next question alone", async ({ page }) => {
    await page.setContent("<body></body>");
    const seen: string[] = [];
    const cancel = onceDialog(page, (d) => { seen.push(d.message()); return d.accept(); });
    await cancel();
    await ask(page, "Pour personne");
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

  test("records a native prompt, answered with nothing", async ({ page, nativeDialogs }) => {
    await page.setContent("<body></body>");
    expect(await page.evaluate(() => prompt("Nom ?"))).toBeNull();
    expect(nativeDialogs).toEqual(["prompt: Nom ?"]);
    nativeDialogs.length = 0;
  });

  test("records a native alert in a context the test opens itself", async ({ browser, nativeDialogs }) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.setContent("<body></body>");
      await page.evaluate(() => alert("Bonjour"));
    } finally {
      await context.close();
    }
    expect(nativeDialogs).toEqual(["alert: Bonjour"]);
    nativeDialogs.length = 0;
  });

  test("the check fails with its message and the dialogs seen, and only then", () => {
    expect(() => expectNoNativeDialog([])).not.toThrow();
    let error: unknown;
    try {
      expectNoNativeDialog(["confirm: Vraiment ?"]);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(NO_NATIVE_DIALOG);
    expect((error as Error).message).toContain("confirm: Vraiment ?");
  });

  test("a watch lets go of a context once it is closed", async ({ browser, nativeDialogs }) => {
    const watch = watchNativeDialogs(browser);
    try {
      const before = watch.contexts();
      const context = await browser.newContext();
      expect(watch.contexts()).toBe(before + 1);
      const page = await context.newPage();
      await page.setContent("<body></body>");
      await page.evaluate(() => alert("Une fois"));
      await context.close();
      expect(watch.contexts()).toBe(before);
      expect(watch.natives).toEqual(["alert: Une fois"]);
    } finally {
      watch.stop();
    }
    expect(watch.contexts()).toBe(0);
    nativeDialogs.length = 0; // the fixture saw it too
  });

  test("a native confirm on the test's page fails the test, by the fixture's check and nothing else", async () => {
    test.setTimeout(60_000);
    // run apart (wiring/native-confirm.case.ts): a test.fail() here would also accept any other failure
    const [result] = await runCase("native-confirm.case.ts");
    expect(result?.status).toBe("failed");
    expect(result?.errors).toHaveLength(1);
    expect(result?.errors[0]).toContain(NO_NATIVE_DIALOG);
    expect(result?.errors[0]).toContain('"confirm: Vraiment ?"');
  });

  test.describe("a dialog in a beforeAll", () => {
    test.beforeAll(async ({ browser }) => {
      // opened and closed within the hook, before any test of this group
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.setContent("<body></body>");
        await page.evaluate(() => void confirm("Avant les tests"));
      } finally {
        await context.close();
      }
    });

    test("is in the record of the first test", ({ nativeDialogs }) => {
      expect(nativeDialogs).toEqual(["confirm: Avant les tests"]);
      nativeDialogs.length = 0;
    });
  });
});
