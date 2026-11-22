import { expect, test, type Page } from "@playwright/test";
import type { MappingDraft } from "../../web/src/mappingActions.js";

async function desk<T>(page: Page, name: string, data: unknown = {}): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), name).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

for (const { width, height } of [{ width: 1400, height: 900 }, { width: 390, height: 844 }]) {
  test(`the pad learns both MIDI axes at ${width} px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto("/#token=ui-test-token");
    await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
    await page.locator('.stage-plan g.fixture[data-fixture="spot"]').press("Enter");
    const panel = page.locator(".fixture-panel");
    const port = "Web MIDI · Test XY";
    const play = (number: number, value: number, controller = port) => desk(page, "midi.in", { port: controller, bytes: [0xb2, number, value] });
    const mappings = () => desk<MappingDraft[]>(page, "midi.mapping.list");
    const manual = async () => (await desk<{ manual: { pan: number; tilt: number } | null }[]>(page, "position.list", { fixtures: ["spot"] }))[0]?.manual;
    await desk(page, "position.set", { fixtures: ["spot"], pan: 0.35, tilt: 0.65 });
    try {
      for (const [label, number] of [["Pan MIDI", 20], ["Tilt MIDI", 21]] as const) {
        await panel.getByRole("button", { name: label }).click();
        const dialog = page.getByRole("dialog", { name: `Lyre · ${label}` });
        await expect(dialog.getByLabel("Cible")).toHaveValue("spot");
        const requested = page.waitForRequest((r) => r.url().endsWith("/midi.learn"));
        await dialog.getByRole("button", { name: "Apprendre" }).click();
        const learn = await requested;
        expect(learn.postDataJSON()).toEqual({ inputType: "cc", timeoutMs: 15000 });
        expect(learn.headers()["x-light-show-generation"]).toBeTruthy();
        // The browser sends the request asynchronously, so retransmit only while the editor is waiting.
        await expect(async () => {
          await play(number, 64);
          await expect(dialog.getByLabel("N° du CC")).toHaveValue(String(number), { timeout: 300 });
        }).toPass({ timeout: 4000 });
        await dialog.getByRole("button", { name: "Enregistrer" }).click();
        await expect(dialog).toBeHidden();
        await expect(panel.getByRole("button", { name: label })).toBeFocused();
      }
      const axes = (await mappings()).filter((m) => m.on.command === "position.set");
      expect(axes).toHaveLength(2);
      expect(axes.map(({ levelArg, input, on, feedback }) => ({ levelArg, input, on, feedback }))).toEqual(
        (["pan", "tilt"] as const).map((axis, i) => ({
          levelArg: axis, input: { channel: 3, number: 20 + i, port, type: "cc", exactPort: true },
          on: { command: "position.set", args: { fixtures: ["spot"] } }, feedback: "none",
        })),
      );
      await play(20, 127, `${port} 2`);
      expect(await manual()).toEqual({ pan: 0.35, tilt: 0.65 });
      await play(20, 0);
      expect(await manual()).toEqual({ pan: 0, tilt: 0.65 });
      await play(21, 127);
      expect(await manual()).toEqual({ pan: 0, tilt: 1 });
      await desk(page, "motion.freeze", { fixtures: ["spot"], level: "hard" });
      await play(20, 127);
      expect(await manual()).toEqual({ pan: 0, tilt: 1 });
      await expect.poll(async () => {
        const journal = await desk<{ calls: { command: string; ok: boolean }[] }[]>(page, "midi.journal");
        return journal[0]?.calls.at(-1);
      }).toMatchObject({ command: "position.set", ok: false });

      await page.locator("nav.pages").getByRole("button", { name: "MIDI", exact: true }).click();
      await page.getByRole("button", { name: "Modifier Lyre · Tilt MIDI" }).click();
      const editor = page.getByRole("dialog");
      await expect(editor.getByLabel("Action")).toHaveValue("tilt");
      await expect(editor.getByLabel("Cible")).toHaveValue("spot");
      await expect(editor.getByLabel("N° du CC")).toHaveValue("21");
      await editor.getByLabel("N° du CC").fill("22");
      await expect(editor.getByRole("combobox", { name: "Retour", exact: true })).toHaveValue("none");
      await editor.getByRole("combobox", { name: "Retour", exact: true }).selectOption("position-cc");
      await expect(editor.getByRole("combobox", { name: "Retour", exact: true })).toHaveAccessibleDescription(/position DMX/);
      await editor.getByRole("combobox", { name: "Retour", exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`midi-position-feedback-${width}.png`) });
      await editor.getByRole("button", { name: "Enregistrer" }).click();
      await expect(editor).toBeHidden();
      expect((await mappings()).find((m) => m.levelArg === "tilt")).toMatchObject({
        input: { number: 22 }, feedback: "position-cc",
      });
      await page.getByRole("button", { name: "Modifier Lyre · Tilt MIDI" }).click();
      await expect(editor.getByRole("combobox", { name: "Retour", exact: true })).toHaveValue("position-cc");
    } finally {
      for (const mapping of await mappings()) {
        if (mapping.label.startsWith("Lyre · ") && mapping.on.command === "position.set") {
          await desk(page, "midi.mapping.delete", { id: mapping.id });
        }
      }
      await desk(page, "motion.unfreeze", { fixtures: ["spot"] });
      await desk(page, "position.release", { fixtures: ["spot"] });
    }
  });
}

test("a delayed Pan mapping request cannot write into another show sharing its fixture ID", async ({ page }) => {
  const headers = { authorization: "Bearer ui-test-token" };
  const current = await page.request.get("/api/plugins/light/state", { headers });
  const { show, showGeneration, midiShowSession } = (await current.json()) as { show: { id: string }; showGeneration: string; midiShowSession: string };
  await page.goto("/#token=ui-test-token");
  await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
  await page.locator('.stage-plan g.fixture[data-fixture="spot"]').press("Enter");
  await page.locator(".fixture-panel").getByRole("button", { name: "Pan MIDI" }).click();
  const editor = page.getByRole("dialog", { name: "Lyre · Pan MIDI" });
  await expect(editor.getByLabel("Cible")).toHaveValue("spot");
  const held = page.waitForRequest((request) => request.url().endsWith("/midi.mapping.put"));
  await page.route("**/commands/midi.mapping.put", (route) => route.abort());
  await editor.getByRole("button", { name: "Enregistrer" }).click();
  const write = await held;
  expect(write.headers()["x-light-show-generation"]).toBe(showGeneration);
  const other = await desk<{ id: string }>(page, "show.create", { name: "T9 échange de show", venue: "current" });
  try {
    expect(await desk(page, "position.list", { fixtures: ["spot"] })).toHaveLength(1);
    const mapping: unknown = write.postDataJSON();
    const reply = await page.request.post(write.url(), { headers: { ...headers, "x-light-show-generation": showGeneration }, data: mapping });
    expect(reply.status()).toBe(409);
    expect(await desk(page, "midi.mapping.list")).toEqual([]);
    const input = { type: "cc", channel: 3, number: 56 };
    const id = "t9-fresh-pan";
    const movement = { id, input, on: { command: "position.set", args: { fixtures: ["spot"] } }, levelArg: "pan", feedback: "none" };
    await desk(page, "midi.mapping.put", { mapping: movement });
    await desk(page, "position.set", { fixtures: ["spot"], pan: 0.2 });
    const event = { bytes: [0xb2, 56, 65] };
    const late = await desk(page, "midi.in", { messages: [{ ...event, showSession: midiShowSession }] });
    expect(late).toMatchObject({ applied: 0, stale: 1 });
    const readPan = async () => (await desk<{ manual: { pan: number } }[]>(page, "position.list", { fixtures: ["spot"] }))[0]?.manual.pan;
    expect(await readPan()).toBe(0.2);
    await desk(page, "midi.mapping.put", { mapping: {
      ...movement, input: { ...input, encoding: "relative-offset" }, on: { ...movement.on, command: "position.nudge" }, scale: { step: 0.02 },
    } });
    const relative = { ...event, ccScope: "relative" };
    expect(await desk(page, "midi.in", { messages: [{ ...relative, showSession: midiShowSession }] })).toMatchObject({ applied: 0, stale: 1 });
    const fresh = await page.request.get("/api/plugins/light/state", { headers });
    const now = (await fresh.json()) as { midiShowSession: string };
    expect(await desk(page, "midi.in", { messages: [{ ...relative, showSession: now.midiShowSession }] })).toMatchObject({ applied: 1 });
    expect(await readPan()).toBeCloseTo(0.22);
    // Other MIDI clients still send their original unscoped messages.
    await desk(page, "midi.in", { bytes: relative.bytes });
    expect(await readPan()).toBeCloseTo(0.24);
  } finally {
    await desk(page, "show.open", { id: show.id });
    await desk(page, "show.delete", { id: other.id });
  }
});

test("a relative Pan encoder keeps its encoding, step and feedback when learned and reopened", async ({ page }, info) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/#token=ui-test-token");
  await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
  await page.locator('.stage-plan g.fixture[data-fixture="spot"]').press("Enter");
  await page.locator(".fixture-panel").getByRole("button", { name: "Pan MIDI" }).click();
  const dialog = page.getByRole("dialog", { name: "Lyre · Pan MIDI" });
  const encoding = dialog.getByLabel("Encodage du CC");
  const step = dialog.getByLabel("Course par cran (%)");
  await expect(encoding).toHaveValue("absolute");
  await expect(step).toHaveCount(0);
  await encoding.selectOption("relative-offset");
  await step.fill("2");
  const port = "Web MIDI · Test Encoder";
  const learn = page.waitForRequest((request) => request.url().endsWith("/midi.learn"));
  await dialog.getByRole("button", { name: "Apprendre" }).click();
  await learn;
  await expect(async () => {
    await desk(page, "midi.in", { port, bytes: [0xb2, 56, 65] });
    await expect(dialog.getByLabel("N° du CC")).toHaveValue("56", { timeout: 300 });
  }).toPass({ timeout: 4000 });
  await expect(encoding).toHaveValue("relative-offset");
  await dialog.getByRole("combobox", { name: "Retour", exact: true }).selectOption("position-cc");
  await page.screenshot({ path: info.outputPath("t9-encodeur-tablette.png") });

  const mappings = () => desk<MappingDraft[]>(page, "midi.mapping.list");
  try {
    await dialog.getByRole("button", { name: "Enregistrer" }).click();
    await expect(dialog).toBeHidden();
    const mapping = (await mappings()).find((m) => m.on.command === "position.nudge");
    expect(mapping).toMatchObject({
      input: { type: "cc", channel: 3, number: 56, port, exactPort: true, encoding: "relative-offset" },
      on: { command: "position.nudge", args: { fixtures: ["spot"] } },
      levelArg: "pan", scale: { step: 0.02 }, feedback: "position-cc",
    });
    await desk(page, "position.set", { fixtures: ["spot"], pan: 0.35, tilt: 0.65 });
    const play = (value: number) => ({ port, bytes: [0xb2, 56, value] });
    await desk(page, "midi.in", { messages: [play(64), play(65), { ...play(65), ccScope: "relative" }, play(63)] });
    const report = await desk<{ manual: { pan: number; tilt: number } }[]>(page, "position.list", { fixtures: ["spot"] });
    expect(report[0]?.manual.pan).toBeCloseTo(0.37);
    expect(report[0]?.manual.tilt).toBe(0.65);

    await page.locator("nav.pages").getByRole("button", { name: "MIDI", exact: true }).click();
    await page.getByRole("button", { name: "Modifier Lyre · Pan MIDI" }).click();
    const editor = page.getByRole("dialog");
    await expect(editor.getByLabel("Encodage du CC")).toHaveValue("relative-offset");
    await expect(editor.getByLabel("Course par cran (%)")).toHaveValue("2");
    await expect(editor.getByRole("combobox", { name: "Retour", exact: true })).toHaveValue("position-cc");
    await page.setViewportSize({ width: 390, height: 844 });
    await editor.getByLabel("Encodage du CC").scrollIntoViewIfNeeded();
    const mobileControl = await editor.getByLabel("Encodage du CC").boundingBox();
    expect(mobileControl?.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath("t9-encodeur-mobile.png") });
    await editor.getByLabel("Encodage du CC").selectOption("absolute");
    await expect(editor.getByLabel("Course par cran (%)")).toHaveCount(0);
    await editor.getByRole("button", { name: "Enregistrer" }).click();
    await expect(editor).toBeHidden();
    expect((await mappings()).find((m) => m.id === mapping?.id)).toMatchObject({
      input: { encoding: "absolute" }, on: { command: "position.set" }, feedback: "position-cc",
    });
  } finally {
    for (const mapping of await mappings()) {
      if (mapping.input.port === port) await desk(page, "midi.mapping.delete", { id: mapping.id });
    }
    await desk(page, "position.release", { fixtures: ["spot"] });
  }
});
