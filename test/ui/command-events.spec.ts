import { expect, test } from "./fixtures.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * The lists of a page follow the commands (web/src/hooks/useTopic.ts, `useDomainEvents`). A page change must not drop
 * that subscription and take it again: the page reads at once, and a change made before the hub has taken it would be
 * neither read nor heard.
 */
test("the command events stay followed across page changes", async ({ page }) => {
  const sent: { t: string; topic?: string }[] = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") sent.push(JSON.parse(payload) as { t: string; topic?: string });
    });
  });
  await loginWithPin(page);
  const commands = () => sent.filter((m) => m.topic === "light:command").map((m) => m.t);
  await expect.poll(commands).toEqual(["sub"]);
  for (const [name, heading] of [["Show", /Show/], ["Live", /Live/], ["Show", /Show/]] as const) {
    await openPage(page, name);
    await expect(page.locator("nav.pages button[aria-current=page]")).toHaveText(heading);
  }
  await page.waitForTimeout(300); // the frames of the last page change
  expect(commands()).toEqual(["sub"]);
});
