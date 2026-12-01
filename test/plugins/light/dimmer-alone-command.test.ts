import { expect } from "chai";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * look.put carries the dimmer-alone option (docs/specs/engine-effects-timing.md, « Looks partiels »): « white » or
 * « dark », kept as given; a look without the field stays without it (it lights white), and any other value is refused.
 * MCP, HTTP and the CLI are thin adapters on this command.
 */
describe("look.put: the dimmer-alone option", () => {
  let plugin: LightPlugin;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const look = (extra: object = {}) => ({ id: "d", name: "Dimmer only", canvas: "c", technique: { kind: "aucune" }, ...extra });

  beforeEach(() => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-dimmer-alone-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    plugin.runtime.venue.canvases.put({ id: "c", name: "c", topology: "line", cells: 1, render: [] });
  });

  it("stores « dark » and « white », and leaves a look without the field without it", async () => {
    for (const value of ["dark", "white"] as const) {
      await run("look.put", { look: look({ dimmerAlone: value }) });
      expect(((await run("look.get", { id: "d" })) as { dimmerAlone?: string }).dimmerAlone).to.equal(value);
    }
    await run("look.put", { look: look() });
    expect((await run("look.get", { id: "d" })) as object).to.not.have.property("dimmerAlone");
  });

  it("refuses any other value", async () => {
    let message = "";
    try {
      await run("look.put", { look: look({ dimmerAlone: "black" }) });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).to.match(/dimmerAlone/);
  });
});
