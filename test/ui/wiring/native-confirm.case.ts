import { test } from "../fixtures.js";

// fails only through the fixture's check at teardown: nothing else here can fail
test("a native confirm on the test's page", async ({ page }) => {
  await page.setContent("<body></body>");
  await page.evaluate(() => void confirm("Vraiment ?"));
});
