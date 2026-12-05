import { onceDialog } from "../dialogs.js";
import { test } from "../fixtures.js";

// fails only through the watcher reporting a window without its text (a silent skip would let it pass)
test("a window that cannot be read", async ({ page }) => {
  await page.setContent("<body></body>");
  onceDialog(page, (d) => d.accept());
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.className = "ask-confirm";
    box.textContent = "no text element";
    document.body.appendChild(box);
  });
  await new Promise((resolve) => setTimeout(resolve, 1500)); // a Node timer: the end of the test does not cut it with an error of its own
});
