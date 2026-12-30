import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { oscLevel, oscMay } from "../../../src/plugins/light/osc/access.js";
import { encodeOsc } from "../../../src/plugins/light/osc/codec.js";

describe("OSC rights", () => {
  it("gives everybody the same level, and the narrowest exception its own", () => {
    const config = { level: "play" as const, peers: [{ address: "192.0.2.0/24", level: "edit" as const }, { address: "192.0.2.7", level: "none" as const }] };
    expect(oscLevel(config, "198.51.100.1")).to.equal("play");
    expect(oscLevel(config, "192.0.2.5")).to.equal("edit");
    expect(oscLevel(config, "192.0.2.7")).to.equal("none");
  });

  it("lets « play » play, not change nor administer", () => {
    const play = oscMay("play");
    for (const right of ["commands:trigger", "commands:blackout", "commands:panic", "commands:level"]) expect(play(right), right).to.equal(true);
    for (const right of ["midi:input", "show:write", "show:admin", "commands:output", "midi:configure", "auth:admin"]) expect(play(right), right).to.equal(false);
    expect(oscMay("edit")("show:write")).to.equal(true);
    expect(oscMay("edit")("show:admin")).to.equal(false);
    expect(oscMay("edit")("midi:input"), "a mapping would run any command").to.equal(false);
    expect(oscMay("all")("show:admin")).to.equal(true);
    expect(oscMay("none")("dashboards:view")).to.equal(false);
  });

  it("lets « edit » wire only the commands it may run itself, never one that wires others", async () => {
    const root = mkdtempSync(join(tmpdir(), "light-osc-mapping-"));
    try {
      const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
      const plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot: root, midiNative: null });
      const put = (command: string) => plugin.commands.invoke("midi.mapping.put", { mapping: { id: "m", input: { type: "note", channel: 1, number: 40 }, on: { command, args: { id: "x" } } } }, { origin: "osc", can: oscMay("edit") }) as Promise<unknown>;
      const refused = async (command: string) => put(command).then(() => "accepted", (e: Error) => e.message);
      expect(await refused("show.reset")).to.contain("show:admin");
      expect(await refused("midi.mapping.put")).to.not.equal("accepted");
      expect(await refused("look.go")).to.equal("accepted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a change from a sender who may only play, until its address is let do it", async () => {
    const root = mkdtempSync(join(tmpdir(), "light-osc-access-"));
    try {
      const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
      const plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot: root, midiNative: null });
      const server = plugin.osc as unknown as { onMessage: (buf: Buffer, host: string, port: number) => Promise<void> };
      const put = () => server.onMessage(encodeOsc({ address: "/light/palette/put", args: [JSON.stringify({ palette: { id: "p", name: "P", colors: ["#ff0000"] } })] }), "192.0.2.9", 9);
      await put();
      expect(plugin.osc.log.at(-1)).to.include({ ok: false });
      await plugin.commands.invoke("osc.access.set", { level: "play", peers: [{ address: "192.0.2.9", level: "edit" }] }, { ...systemContext("ui") });
      await put();
      expect(plugin.osc.log.at(-1)).to.include({ ok: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
