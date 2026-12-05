import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";

describe("Manual calibration requireStandby", () => {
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
  const held = () => plugin.runtime.manualPosition("spot");
  const fixture = () => plugin.venue.fixtures.get("spot");
  const position = { fixtures: ["spot"], pan: 0.53, tilt: 0.45 };
  const correction = { fixture: "spot", zone: "front", apply: true };
  const withNextFrame = (nextFrame: () => Promise<boolean>) => {
    (plugin as unknown as { nextFrame: () => Promise<boolean> }).nextFrame = nextFrame;
  };

  beforeEach(() => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-aim-standby-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
    now = 0;
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null, now: () => now });
    withNextFrame(() => {
      frame();
      return Promise.resolve(true);
    });
    plugin.venue.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: -1, y: 2, z: 5 }, mount: "hung" });
    plugin.runtime.zones.put({ id: "front", name: "Front", type: "stage", polygon: [[-1, 4], [1, 4], [1, 6], [-1, 6]], floorHeight: 0 } as never);
    for (let i = 0; i < 5; i++) frame();
  });
  afterEach(async () => {
    await plugin.stop();
  });

  it("refuses position.aim while the output is live, with a recognisable reason, and moves nothing", async () => {
    standby(false);
    const before = held();
    const error = await refusal(run("position.aim", { fixtures: ["spot"], zone: "front", requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(error.message).to.match(/en direct/);
    expect(held()).to.deep.equal(before);
  });

  it("applies position.aim while the output is on standby", async () => {
    standby(true);
    const result = (await run("position.aim", { fixtures: ["spot"], zone: "front", requireStandby: true })) as { results: { fixture: string }[] };
    expect(result.results.map((r) => r.fixture)).to.deep.equal(["spot"]);
    expect(held()).to.not.equal(undefined);
  });

  it("allows position.aim without the parameter, live or on standby", async () => {
    for (const on of [false, true]) {
      standby(on);
      const result = (await run("position.aim", { fixtures: ["spot"], zone: "front" })) as { results: { fixture: string }[] };
      expect(result.results.map((r) => r.fixture)).to.deep.equal(["spot"]);
    }
  });

  it("refuses position.set while live and leaves the head at its previous position", async () => {
    standby(false);
    await run("position.set", { ...position, pan: 0.4 });
    const before = held();
    const error = await refusal(run("position.set", { ...position, requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(error.message).to.match(/en direct/);
    expect(held()).to.deep.equal(before);
  });

  it("applies position.set while on standby with the guard, or live without it", async () => {
    standby(true);
    await run("position.set", { ...position, requireStandby: true });
    expect(held()).to.include({ pan: position.pan, tilt: position.tilt });
    standby(false);
    await run("position.set", { ...position, pan: 0.4 });
    expect(held()).to.include({ pan: 0.4, tilt: position.tilt });
  });

  it("refuses calibration.correct if output becomes live while waiting for the frame", async () => {
    standby(true);
    await run("position.set", position);
    const before = held();
    const patch = structuredClone(fixture());
    const fixtures = plugin.venue.fixtures;
    const put = fixtures.put.bind(fixtures);
    let writes = 0;
    fixtures.put = (entry) => {
      writes++;
      return put(entry);
    };
    withNextFrame(() => {
      standby(false);
      frame();
      return Promise.resolve(true);
    });

    const error = await refusal(run("calibration.correct", { ...correction, requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(error.message).to.match(/en direct/);
    expect(held()).to.deep.equal(before);
    expect(fixture()).to.deep.equal(patch);
    expect(writes).to.equal(0);
  });

  for (const on of [true, false]) {
    it(`applies calibration.correct ${on ? "on standby with the guard" : "live without the guard"}`, async () => {
      standby(on);
      await run("position.set", position);
      const result = await run("calibration.correct", { ...correction, ...(on ? { requireStandby: true } : {}) });
      expect(result).to.include({ applied: true }).and.have.property("aimed");
      expect(fixture()?.orientation).to.have.keys("yaw", "invertPan", "invertTilt", "swapPanTilt", "panOffset", "tiltOffset");
    });
  }

  it("measures calibration.correct while live with the guard and no application", async () => {
    standby(false);
    await run("position.set", position);
    const before = held();
    const patch = structuredClone(fixture());
    const result = await run("calibration.correct", { fixture: "spot", zone: "front", requireStandby: true });
    expect(result).to.include({ applied: false }).and.not.have.property("aimed");
    expect(held()).to.deep.equal(before);
    expect(fixture()).to.deep.equal(patch);
  });

  for (const command of ["position.home", "position.releaseTop"]) {
    it(`${command} preserves a held position on refusal and releases it on standby or without the guard`, async () => {
      const args = { fixtures: position.fixtures };
      await run("position.set", position);
      const before = structuredClone(held());
      standby(false);
      const error = await refusal(run(command, { ...args, requireStandby: true }));
      expect(error.detail).to.deep.equal({ reason: "output-live" });
      expect(held()).to.deep.equal(before);

      standby(true);
      await run(command, { ...args, requireStandby: true });
      expect(held()).to.equal(undefined);

      standby(false);
      await run("position.set", position);
      await run(command, args);
      expect(held()).to.equal(undefined);
    });
  }

  it("motion.unfreeze preserves the lock on refusal and lifts it on standby or without the guard", async () => {
    const args = { fixtures: position.fixtures };
    const freeze = () => run("motion.freeze", { ...args, level: "hard" });
    await freeze();
    const before = structuredClone(plugin.runtime.motionLockState());
    expect(plugin.runtime.motionLock("spot")).to.equal("hard");
    standby(false);
    const error = await refusal(run("motion.unfreeze", { ...args, requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(plugin.runtime.motionLockState()).to.deep.equal(before);

    standby(true);
    await run("motion.unfreeze", { ...args, requireStandby: true });
    expect(plugin.runtime.motionLock("spot")).to.equal("off");

    standby(false);
    await freeze();
    await run("motion.unfreeze", args);
    expect(plugin.runtime.motionLock("spot")).to.equal("off");
  });

  it("venue.fixture.orient does not write the patch on refusal and saves on standby or without the guard", async () => {
    const fixtures = plugin.venue.fixtures;
    const put = fixtures.put.bind(fixtures);
    let writes = 0;
    fixtures.put = (entry) => {
      writes++;
      return put(entry);
    };
    const before = structuredClone(fixture());
    standby(false);
    const error = await refusal(run("venue.fixture.orient", { id: "spot", yaw: 30, requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(fixture()).to.deep.equal(before);
    expect(writes).to.equal(0);

    standby(true);
    await run("venue.fixture.orient", { id: "spot", yaw: 30, requireStandby: true });
    expect(fixture()?.orientation?.yaw).to.equal(30);
    expect(writes).to.equal(1);

    standby(false);
    await run("venue.fixture.orient", { id: "spot", yaw: 60 });
    expect(fixture()?.orientation?.yaw).to.equal(60);
    expect(writes).to.equal(2);
  });

  for (const scope of ["fixture", "model"]) {
    it(`venue.fixture.travel.set does not write the ${scope} override on refusal and saves on standby or without the guard`, async () => {
      const args = { fixture: "spot", scope };
      const venue = plugin.venue;
      const put = venue.putOverridePart.bind(venue);
      let writes = 0;
      venue.putOverridePart = (...values) => {
        writes++;
        return put(...values);
      };
      const travel = () => run("venue.fixture.travel", { fixture: "spot" });
      const before = await travel();
      standby(false);
      const error = await refusal(run("venue.fixture.travel.set", { ...args, panMax: 400, requireStandby: true }));
      expect(error.detail).to.deep.equal({ reason: "output-live" });
      expect(await travel()).to.deep.equal(before);
      expect(writes).to.equal(0);

      const source = scope === "fixture" ? "own" : "model";
      standby(true);
      await run("venue.fixture.travel.set", { ...args, panMax: 400, requireStandby: true });
      expect(await travel()).to.have.deep.property(source, { panMax: 400 });
      expect(writes).to.equal(1);

      standby(false);
      await run("venue.fixture.travel.set", { ...args, panMax: 420 });
      expect(await travel()).to.have.deep.property(source, { panMax: 420 });
      expect(writes).to.equal(2);
    });
  }

  it("venue.fixture.mode refuses a live apply but permits a dry run, standby apply and unguarded live apply", async () => {
    const args = { id: "spot", mode: "Basic" };
    const before = structuredClone(fixture());
    standby(false);
    const error = await refusal(run("venue.fixture.mode", { ...args, requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(fixture()).to.deep.equal(before);

    const preview = await run("venue.fixture.mode", { ...args, requireStandby: true, dryRun: true });
    expect(preview).to.include({ dryRun: true, from: "Standard", to: "Basic" });
    expect(fixture()).to.deep.equal(before);

    standby(true);
    await run("venue.fixture.mode", { ...args, requireStandby: true });
    expect(fixture()?.mode).to.equal("Basic");

    standby(false);
    await run("venue.fixture.mode", { ...args, mode: "Standard" });
    expect(fixture()?.mode).to.equal("Standard");
  });

  it("venue.fixture.mode rechecks standby after planning the proposal", async () => {
    const before = structuredClone(fixture());
    const commands = plugin.commands;
    const invoke = commands.invoke.bind(commands);
    commands.invoke = async (name, args, ctx) => {
      const result = await invoke(name, args, ctx);
      if (name === "show.propose") {
        standby(false);
      }
      return result;
    };

    standby(true);
    const error = await refusal(run("venue.fixture.mode", { id: "spot", mode: "Basic", requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(fixture()).to.deep.equal(before);
  });

  it("venue.fixture.mode refuses a live apply before proposing anything", async () => {
    const proposed: string[] = [];
    const commands = plugin.commands;
    const invoke = commands.invoke.bind(commands);
    commands.invoke = async (name, args, ctx) => {
      proposed.push(name);
      return invoke(name, args, ctx);
    };
    standby(false);
    const error = await refusal(run("venue.fixture.mode", { id: "spot", mode: "Basic", requireStandby: true }));
    expect(error.detail).to.deep.equal({ reason: "output-live" });
    expect(proposed).to.not.include("show.propose");
  });
});
