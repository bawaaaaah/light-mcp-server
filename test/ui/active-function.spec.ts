import type { APIRequestContext, Locator, Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command, trackLibrary, type LibraryScenario } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * The function a value is in (web/src/components/ActiveFunction.tsx; docs/specs/groups-masters.md, « Fonction active »), at its three
 * places: the raw channels grid of the look editor, the channel faders of the Live and the DMX console. One synthetic model, no brand:
 * « Function Probe » (test/ui/active-function.spec.ts writes its definition), a dimmer, a red, a gobo wheel that stops at 49 and a strobe.
 */
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Manufacturer>Test</Manufacturer>
 <Model>Function Probe</Model>
 <Type>Moving Head</Type>
 <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
 <Channel Name="Red" Preset="IntensityRed"/>
 <Channel Name="Gobo Wheel">
  <Group Byte="0">Gobo</Group>
  <Capability Min="0" Max="9">Open</Capability>
  <Capability Min="10" Max="19">Gobo 1</Capability>
  <Capability Min="20" Max="29">Gobo 2</Capability>
  <Capability Min="30" Max="39">Gobo 3</Capability>
  <Capability Min="40" Max="49">Gobo 4</Capability>
 </Channel>
 <Channel Name="Strobe">
  <Group Byte="0">Shutter</Group>
  <Capability Min="0" Max="9">No strobe</Capability>
  <Capability Min="10" Max="99">Strobe slow</Capability>
  <Capability Min="100" Max="255">Strobe fast</Capability>
 </Channel>
 <Mode Name="Standard">
  <Channel Number="0">Dimmer</Channel>
  <Channel Number="1">Red</Channel>
  <Channel Number="2">Gobo Wheel</Channel>
  <Channel Number="3">Strobe</Channel>
 </Mode>
</FixtureDefinition>`;
const FILE = "af-probe.qxf";
const FIXTURE = "af-probe";
const NAME = "Sonde AF";
const [UNIVERSE, ADDRESS] = [2, 400];
const [RED, GOBO, STROBE] = [1, 2, 3];

async function snap(locator: Locator, name: string): Promise<void> {
  const folder = process.env.ACTFN_SHOTS;
  if (folder) await locator.screenshot({ path: `${folder}/${name}.png`, animations: "disabled" });
}
const below = async (upper: Locator, lower: Locator): Promise<boolean> => (await lower.boundingBox())!.y >= (await upper.boundingBox())!.y + (await upper.boundingBox())!.height - 1;

let library: LibraryScenario;
// the hooks share one request context of their own (the { request } of a hook cannot serve the next one), disposed with the last
let hooks: APIRequestContext;
test.beforeAll(async ({ playwright, baseURL, browser }) => {
  hooks = await playwright.request.newContext({ baseURL });
  const request = hooks;
  const page = await browser.newPage(); // only to give the scenario a page to watch: the definition is added by the scenario itself
  library = await trackLibrary(request, page);
  await page.close();
  await library.call("fixture.definition.add", { name: FILE, xml: XML });
  await command(request, "venue.fixture.put", { fixture: { id: FIXTURE, name: NAME, manufacturer: "Test", model: "Function Probe", mode: "Standard", universe: UNIVERSE, address: ADDRESS } });
});
test.afterAll(async () => {
  const request = hooks;
  await command(request, "dmx.release", { universe: UNIVERSE, channels: [ADDRESS, ADDRESS + RED, ADDRESS + GOBO, ADDRESS + STROBE] });
  await command(request, "venue.fixture.delete", { id: FIXTURE });
  // the definition goes to the trash, which is emptied of it: cleanup checks the library, its aliases and its trash are as they were
  await library.cleanup();
  expect((await command<{ id: string }[]>(request, "venue.fixture.list")).some((f) => f.id === FIXTURE)).toBe(false);
  await hooks.dispose();
});

test("1. raw channels grid: the function sits under the byte of a channel with functions, « — » past the last one, nothing for a level channel", async ({ page }) => {
  await loginWithPin(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Autres modèles de look" }).click();
  await page.getByRole("menuitem", { name: "Gobo / optique seul" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByRole("checkbox", { name: NAME }).check(); // the gobo wheel comes with it
  await editor.getByLabel("canal", { exact: true }).selectOption("Red");
  await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
  const wheel = editor.locator(".raw-steps tbody td", { has: page.getByLabel(`pas 1 · ${NAME} · Gobo Wheel`, { exact: true }) });
  const byte = editor.getByLabel(`pas 1 · ${NAME} · Gobo Wheel`, { exact: true });
  const shown = wheel.locator(".active-function-text");
  const outer = wheel.locator(".active-function");
  await byte.fill("37");
  await expect(shown).toHaveText("Gobo 3");
  await expect(outer).toHaveAttribute("title", "Gobo 3 (30–39)");
  await expect(wheel.locator(".sr-only").first()).toContainText("Gobo 3 (30–39)");
  expect(await below(byte, shown)).toBe(true);
  await snap(wheel, "grid-gobo-3");
  await byte.fill("39");
  await expect(shown).toHaveText("Gobo 3"); // the last byte of the range
  await byte.fill("40");
  await expect(shown).toHaveText("Gobo 4"); // the first of the next
  await byte.fill("100");
  await expect(shown).toHaveText("—");
  await expect(outer).toHaveAttribute("title", "Hors de toute fonction");
  await snap(wheel, "grid-outside");
  // a level channel has none: the red is typed in per cent, with no function to name
  const red = editor.locator(".raw-steps tbody td", { has: page.getByLabel(`pas 1 · ${NAME} · Red`, { exact: true }) });
  await expect(red).toBeVisible();
  await expect(red.locator(".active-function")).toHaveCount(0);
  await editor.getByRole("button", { name: "Fermer", exact: true }).click();
});

/** The Live with a dashboard of our own, put back afterwards. */
async function withBoard<T>(page: Page, widgets: object[], body: () => Promise<T>): Promise<T> {
  const desk = async (name: string, args: unknown = {}) => command(page.request, name, args);
  const saved = (await desk("dashboard.list")) as { id: string }[];
  await desk("dashboard.put", { dashboard: { id: "af-board", name: "AF", columns: 12, widgets: widgets.map((w, i) => ({ id: `w${i}`, ...w })) } });
  try {
    return await body();
  } finally {
    await desk("dashboard.delete", { id: "af-board" }).catch(() => undefined);
    expect(((await desk("dashboard.list")) as { id: string }[]).map((d) => d.id).sort()).toEqual(saved.map((d) => d.id).sort());
  }
}

test("2. channel faders: the function follows the fader as it moves, over its own travel, and a level channel shows none", async ({ page, request }) => {
  await command(request, "fader.put", { fader: { id: "af-strobe", name: "AF Strobe", channels: [{ fixture: FIXTURE, offset: STROBE }], level: 0 } });
  await command(request, "fader.put", { fader: { id: "af-narrow", name: "AF Etroit", channels: [{ fixture: FIXTURE, offset: STROBE }], level: 0, range: { min: 10, max: 99 } } });
  await command(request, "fader.put", { fader: { id: "af-red", name: "AF Rouge", channels: [{ fixture: FIXTURE, offset: RED }], level: 0 } });
  try {
    await withBoard(page, [
      { kind: "channel-fader", target: "af-strobe", x: 0, y: 0, w: 1, h: 4 },
      { kind: "channel-fader", target: "af-narrow", x: 1, y: 0, w: 1, h: 4 },
      { kind: "channel-fader", target: "af-red", x: 2, y: 0, w: 1, h: 4 },
    ], async () => {
      await loginWithPin(page);
      await page.locator(".dashboards .bar .tab", { hasText: "AF" }).click();
      const cell = (id: string) => page.locator(`[data-widget="${id}"]`);
      const strobe = cell("w0");
      const label = strobe.locator(".active-function-text");
      await expect(label).toHaveText("No strobe"); // level 0 is byte 0
      // a drag: the label changes with the pointer, before it is released
      const track = strobe.locator(".track");
      const box = (await track.boundingBox())!;
      const at = (part: number) => box.y + box.height * (1 - part);
      await page.mouse.move(box.x + box.width / 2, at(0.05));
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, at(0.2), { steps: 4 });
      await expect(label).toHaveText("Strobe slow"); // 0.2 of 255 is 51
      await page.mouse.move(box.x + box.width / 2, at(0.9), { steps: 6 });
      await expect(label).toHaveText("Strobe fast");
      // the slider says the function itself (aria-valuetext); the label adds no second announcement
      await expect(strobe.locator("input[type=range]")).toHaveAttribute("aria-valuetext", /Strobe fast/);
      await expect(strobe.locator("[aria-live]")).toHaveCount(0);
      await snap(strobe, "live-strobe-drag");
      await page.mouse.up();
      expect(await below(strobe.locator(".value"), label)).toBe(true);
      // the fader's own travel: its first byte is 10, not 0
      await expect(cell("w1").locator(".active-function-text")).toHaveText("Strobe slow");
      await cell("w1").locator("input[type=range]").fill("1000");
      await expect(cell("w1").locator(".active-function-text")).toHaveText("Strobe slow"); // 99, the end of that travel
      await snap(page.locator(".dgrid"), "live-faders");
      // the red has no function
      await expect(cell("w2").locator(".active-function")).toHaveCount(0);
    });
  } finally {
    for (const id of ["af-strobe", "af-narrow", "af-red"]) await command(request, "fader.delete", { id }).catch(() => undefined);
  }
});

test("3. DMX console: the function sits under each value of a channel with functions, and follows a slider, said once by the slider", async ({ page, request }) => {
  try {
    await loginWithPin(page);
    await openPage(page, "Console DMX");
    await page.getByRole("combobox", { name: "Univers" }).selectOption(String(UNIVERSE));
    const block = page.getByRole("region", { name: NAME });
    const channel = (offset: number) => block.locator(".ch").nth(offset);
    await command(request, "dmx.set", { universe: UNIVERSE, values: { [ADDRESS + GOBO]: 25, [ADDRESS + STROBE]: 100 } });
    await expect(channel(GOBO).locator(".val")).toHaveText("25");
    await expect(channel(GOBO).locator(".active-function-text")).toHaveText("Gobo 2");
    await expect(channel(STROBE).locator(".active-function-text")).toHaveText("Strobe fast");
    expect(await below(channel(GOBO).locator(".val"), channel(GOBO).locator(".active-function"))).toBe(true);
    await command(request, "dmx.set", { universe: UNIVERSE, values: { [ADDRESS + GOBO]: 200 } });
    await expect(channel(GOBO).locator(".active-function-text")).toHaveText("—"); // past the wheel's last slot
    // a dimmer and a colour: nothing
    await expect(channel(0).locator(".active-function")).toHaveCount(0);
    await expect(channel(RED).locator(".active-function")).toHaveCount(0);
    // a slider: the function follows the cursor at once, even before the output has moved (the command is held back), and is said while it moves
    let held: Route | undefined;
    let holding = true;
    await page.route("**/commands/dmx.set", (route) => (holding ? void (held = route) : void route.continue()));
    await channel(GOBO).locator("input[type=range]").fill("35");
    await expect(channel(GOBO).locator(".val")).toHaveText("200");
    await expect(channel(GOBO).locator(".active-function-text")).toHaveText("Gobo 3");
    await expect.poll(() => held).toBeDefined();
    holding = false;
    await held!.continue();
    await expect(channel(GOBO).locator(".val")).toHaveText("35");
    await expect(channel(GOBO).locator(".active-function-text")).toHaveText("Gobo 3");
    // read with the value by a screen reader moving the slider, and not announced a second time by the label
    await expect(channel(GOBO).locator("input[type=range]")).toHaveAttribute("aria-valuetext", "35 — Gobo 3 (30–39)");
    await expect(channel(0).locator("input[type=range]")).not.toHaveAttribute("aria-valuetext", /.+/);
    await expect(block.locator("[aria-live]")).toHaveCount(0);
    // the whole name stays in the channel's « why » panel
    await page.getByRole("button", { name: `Pourquoi ce canal ${ADDRESS + GOBO}`, exact: true }).click();
    await expect(page.getByRole("region", { name: `Pourquoi ce canal ${ADDRESS + GOBO}` })).toContainText("fonction : Gobo 3 (30–39)");
    await snap(block, "console-fixture");
  } finally {
    await command(request, "dmx.release", { universe: UNIVERSE, channels: [ADDRESS + GOBO, ADDRESS + STROBE] });
  }
});

test("4. DMX console by fixture: two fixtures on one address each keep their own channel, so the gobo wheel names its function and the dimmer shows none", async ({ page, request }) => {
  // the wheel of the first (offset 2) and the dimmer of the second (offset 0) are the same DMX address
  const [first, second, wheelAt] = [{ id: "af-ov-a", name: "Sonde Un", address: 440 }, { id: "af-ov-b", name: "Sonde Deux", address: 442 }, 442];
  for (const f of [first, second]) await command(request, "venue.fixture.put", { fixture: { ...f, manufacturer: "Test", model: "Function Probe", mode: "Standard", universe: UNIVERSE } });
  try {
    await command(request, "dmx.set", { universe: UNIVERSE, values: { [wheelAt]: 25 } });
    await loginWithPin(page);
    await openPage(page, "Console DMX");
    await page.getByRole("combobox", { name: "Univers" }).selectOption(String(UNIVERSE));
    const wheel = page.getByRole("region", { name: first.name }).locator(".ch").nth(GOBO);
    const dimmer = page.getByRole("region", { name: second.name }).locator(".ch").nth(0);
    await expect(wheel.locator(".val")).toHaveText("25");
    await expect(wheel.locator(".active-function-text")).toHaveText("Gobo 2");
    await expect(wheel.locator("input[type=range]")).toHaveAttribute("aria-label", `${wheelAt} ${first.name} Gobo Wheel`);
    await expect(dimmer.locator(".val")).toHaveText("25");
    await expect(dimmer.locator(".active-function")).toHaveCount(0);
    // the « why » panel opened from either section reads that section's channel: the wheel's function, then none for the dimmer
    await wheel.getByRole("button", { name: `Pourquoi ce canal ${wheelAt}`, exact: true }).click();
    const why = page.getByRole("region", { name: `Pourquoi ce canal ${wheelAt}` });
    await expect(why).toContainText("fonction : Gobo 2 (20–29)");
    const dimmerWhy = dimmer.getByRole("button", { name: `Pourquoi ce canal ${wheelAt}`, exact: true });
    await dimmerWhy.click(); // the same address, another channel: one click moves the panel there
    await expect(why).toContainText(`U${UNIVERSE}.${wheelAt} = 25`);
    await expect(why).not.toContainText("fonction :");
    await expect(dimmerWhy).toHaveAttribute("aria-pressed", "true");
    await expect(wheel.getByRole("button", { name: `Pourquoi ce canal ${wheelAt}`, exact: true })).toHaveAttribute("aria-pressed", "false");
    await dimmerWhy.click(); // the same channel closes it
    await expect(why).toHaveCount(0);
  } finally {
    await command(request, "dmx.release", { universe: UNIVERSE, channels: [wheelAt] });
    for (const f of [first, second]) await command(request, "venue.fixture.delete", { id: f.id });
  }
});
