import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";

describe("light:parked topic", () => {
  let root: string;
  let plugin: LightPlugin;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-parked-"));
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("says what is forced, per universe, on every change and once per subscription", async () => {
    const run = (command: string, args: unknown) => plugin.commands.invoke(command, args, systemContext());
    const topic = plugin.liveTopics().parked!;
    const send = () => topic.encode!({}, {});
    topic.subscribe!(undefined);
    expect(send()).to.deep.equal({ universes: {} }); // the new subscriber hears the state, even an empty one
    expect(send()).to.equal(null); // unchanged: nothing
    await run("dmx.set", { universe: 1, values: { "10": 200, "11": 90 } });
    expect(send()).to.deep.equal({ universes: { 1: { 10: 200, 11: 90 } } });
    await run("dmx.set", { universe: 1, channel: 10, value: 200 });
    expect(send()).to.equal(null); // the same value: no news
    await run("dmx.release", { universe: 1, channels: [10] });
    expect(send()).to.deep.equal({ universes: { 1: { 11: 90 } } });
    await run("dmx.release", {});
    expect(send()).to.deep.equal({ universes: {} });
    topic.subscribe!(undefined);
    expect(send()).to.deep.equal({ universes: {} }); // a second subscriber is told too
  });
});
