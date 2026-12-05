import { expect } from "chai";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";

describe("midi.learn: the next message as a mapping input", () => {
  const plugin = (): LightPlugin => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-learn-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, os2l: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    return new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
  };
  /** Starts learning, plays the bytes, and gives what was learnt. */
  const learn = async (bytes: number[]): Promise<unknown> => {
    const p = plugin();
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    const learnt = run("midi.learn", { timeoutMs: 2000 });
    await run("midi.in", { port: "Web MIDI · test", bytes });
    return learnt;
  };

  it("learns a pitch bend as the channel's wheel: number 0, whatever its value", async () => {
    expect(await learn([0xe2, 0x00, 0x7f])).to.deep.equal({ input: { type: "pitchbend", channel: 3, number: 0, port: "Web MIDI · test" } });
  });

  it("still learns a note, a CC and a program change with their number", async () => {
    expect(await learn([0x90, 50, 100])).to.deep.equal({ input: { type: "note", channel: 1, number: 50, port: "Web MIDI · test" } });
    expect(await learn([0xb1, 7, 64])).to.deep.equal({ input: { type: "cc", channel: 2, number: 7, port: "Web MIDI · test" } });
    expect(await learn([0xc0, 5])).to.deep.equal({ input: { type: "programchange", channel: 1, number: 5, port: "Web MIDI · test" } });
  });
  it("can wait for a controller CC and ignore notes and OS2L commands", async () => {
    const p = plugin();
    const run = (name: string, args: unknown) => p.commands.invoke(name, args, systemContext());
    const learnt = run("midi.learn", { timeoutMs: 2000, inputType: "cc" });
    await run("midi.in", { port: "Web MIDI · test", bytes: [0x90, 50, 100] });
    p.hub.dispatch("os2l", "OS2L", [0xb0, 71, 127]);
    await run("midi.in", { port: "Web MIDI · test", bytes: [0xb1, 17, 0] });
    expect(await learnt).to.deep.equal({ input: { type: "cc", channel: 2, number: 17, port: "Web MIDI · test" } });
  });

  it("keeps one listening per client: a new one replaces the one before, and none stays registered", async () => {
    const p = plugin();
    const base = p.hub.listenerCount("message");
    const as = (connection: string) => ({ ...systemContext(), connection });
    const listen = (connection: string) => p.commands.invoke("midi.learn", { timeoutMs: 60000 }, as(connection));
    // a client gives up and listens again, ten times: each replaces the previous one, which is refused
    const refused: unknown[] = [];
    for (let k = 0; k < 10; k++) listen("tab-1").catch((e: Error) => refused.push(e.message));
    expect(p.hub.listenerCount("message")).to.equal(base + 1);
    await new Promise((r) => setImmediate(r));
    expect(refused).to.have.length(9);
    // another client's listening is its own
    const other = listen("tab-2");
    expect(p.hub.listenerCount("message")).to.equal(base + 2);
    await p.commands.invoke("midi.in", { port: "Web MIDI · test", bytes: [0x90, 50, 100] }, systemContext());
    expect(await other).to.deep.equal({ input: { type: "note", channel: 1, number: 50, port: "Web MIDI · test" } });
    // both heard, and gone from the hub
    expect(p.hub.listenerCount("message")).to.equal(base);
  });

  it("requires the movement right to save a MIDI action that sets a position", async () => {
    const p = plugin();
    const mapping = { id: "pan", input: { type: "cc", channel: 1, number: 7 }, on: { command: "position.set", args: { fixtures: ["spot"] } }, levelArg: "pan" };
    try {
      await p.commands.invoke("midi.mapping.put", { mapping }, { origin: "ui", can: (right) => right === "midi:configure" });
      expect.fail("expected the movement right to be required");
    } catch (e) {
      expect(e).to.be.instanceOf(CommandError);
      expect(e).to.have.property("code", "forbidden");
    }
  });

});
