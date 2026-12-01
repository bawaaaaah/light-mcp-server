import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * `position.aim` with `requireStandby`: the calibration panel aims without asking when it read the output on standby; the
 * server checks it when it applies the move, so an output that went live meanwhile refuses and nothing moves.
 */
describe("position.aim requireStandby", () => {
  let plugin: LightPlugin;
  let now = 0;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const frame = () => {
    (plugin.engine as unknown as { frame(now: number): void }).frame(now);
    now += 20;
  };
  const refusal = async (p: Promise<unknown>): Promise<CommandError> => {
    try {
      await p;
    } catch (err) {
      expect(err).to.be.instanceOf(CommandError);
      return err as CommandError;
    }
    throw new Error("expected a refusal");
  };
  const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
  const standby = (on: boolean) => (plugin as unknown as { router: { setStandby(on: boolean): void } }).router.setStandby(on);
  const held = (): unknown => plugin.runtime.manualPosition("spot");

  beforeEach(() => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-aim-standby-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
    now = 0;
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null, now: () => now });
    (plugin as unknown as { nextFrame: () => Promise<boolean> }).nextFrame = () => Promise.resolve((frame(), true));
    plugin.venue.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: -1, y: 2, z: 5 }, mount: "hung" });
    plugin.runtime.zones.put({ id: "front", name: "Front", type: "stage", polygon: [[-1, 4], [1, 4], [1, 6], [-1, 6]], floorHeight: 0 } as never);
    for (let i = 0; i < 5; i++) frame();
  });
  afterEach(async () => {
    await plugin.stop();
  });

  it("is refused while the output is live, with a recognisable reason, and moves nothing", async () => {
    standby(false);
    const before = held();
    const error = await refusal(run("position.aim", { fixtures: ["spot"], zone: "front", requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(error.message).to.match(/en direct/);
    expect(held()).to.deep.equal(before);
  });

  it("is applied while the output is on standby", async () => {
    standby(true);
    const result = (await run("position.aim", { fixtures: ["spot"], zone: "front", requireStandby: true })) as { results: { fixture: string }[] };
    expect(result.results.map((r) => r.fixture)).to.deep.equal(["spot"]);
    expect(held()).to.not.equal(undefined);
  });

  it("behaves as before without the parameter, live or on standby", async () => {
    for (const on of [false, true]) {
      standby(on);
      const result = (await run("position.aim", { fixtures: ["spot"], zone: "front" })) as { results: { fixture: string }[] };
      expect(result.results.map((r) => r.fixture)).to.deep.equal(["spot"]);
    }
  });
});
