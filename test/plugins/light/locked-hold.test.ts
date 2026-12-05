import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * A locked duration bound (`hold`, docs/specs/rules-limits.md, « Durée bornée ») through the engine's own frame:
 * the show's render, the DMX console's forced channels, then the guard. One frame every 25 ms, time injected, no
 * output route. A bar at address 1: channel 4 is its first red, which nothing
 * drives on its own.
 */
describe("a locked duration bound over whole frames", () => {
  let plugin: LightPlugin;
  let now = 0;
  const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const frame = (): number => {
    (plugin.engine as unknown as { frame(now: number): void }).frame(now);
    now += 25;
    return (plugin.engine as unknown as { output: { buffers: Uint8Array[] } }).output.buffers[0]![3]!;
  };
  /** The red's value on each frame of the next `ms`. */
  const during = (ms: number): number[] => Array.from({ length: ms / 25 }, frame);

  beforeEach(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-locked-hold-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    now = 0;
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null, now: () => now });
    plugin.venue.fixtures.put({ id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 1 });
    await run("rule.put", { where: "venue", rule: { id: "blinder", level: "venue", locked: true, target: { channel: "R1" }, hold: { above: 204, seconds: 3 } } });
  });
  afterEach(async () => {
    await plugin.stop();
  });

  it("keeps the show's channel under its level once past its seconds, on every frame after", async () => {
    await run("fader.put", { fader: { id: "full", name: "Plein", channels: [{ fixture: "bar", offset: 3 }], level: 1 } });
    expect(new Set(during(3000))).to.deep.equal(new Set([255]));
    during(100);
    expect(new Set(during(7000))).to.deep.equal(new Set([203]));
  });

  it("holds a channel the DMX console forces above its level too, over a show that stays under it", async () => {
    await run("dmx.set", { universe: 1, channel: 4, value: 255 });
    expect(new Set(during(3000))).to.deep.equal(new Set([255]));
    during(100);
    expect(new Set(during(7000))).to.deep.equal(new Set([203]));
  });

  it("starts the count again once what drives the channel comes down", async () => {
    await run("dmx.set", { universe: 1, channel: 4, value: 255 });
    during(4000);
    await run("dmx.set", { universe: 1, channel: 4, value: 100 });
    during(100);
    await run("dmx.set", { universe: 1, channel: 4, value: 255 });
    expect(new Set(during(3000))).to.deep.equal(new Set([255]));
    during(100);
    expect(new Set(during(1000))).to.deep.equal(new Set([203]));
  });
});
