import { expect } from "chai";
import type { ScopedConfigStore } from "../../../src/core/config-store.js";
import { ConfigCell, LightConfigSchema } from "../../../src/plugins/light/light-config.js";

describe("ConfigCell (T55)", () => {
  const base = () => LightConfigSchema.parse({});

  it("a section reads the config put whole after it was opened", () => {
    const cell = new ConfigCell(base(), () => undefined);
    const midi = cell.section("midi");
    cell.put({ ...cell.get(), midi: { ...cell.get().midi, active: "scène" } });
    expect(midi.get().active).to.equal("scène");
  });

  it("a section put keeps the other sections", () => {
    const cell = new ConfigCell(base(), () => undefined);
    const before = cell.get();
    cell.section("ableset").put({ ...before.ableset, enabled: true, port: 40000 });
    const after = cell.get();
    expect(after.ableset).to.deep.equal({ ...before.ableset, enabled: true, port: 40000 });
    expect({ ...after, ableset: before.ableset }).to.deep.equal(before);
  });

  it("keeps a failed relay policy off the live desk, retries independent patches and preserves a concurrent save", async () => {
    let failWrite!: (error: Error) => void;
    const first = new Promise<void>((_, reject) => { failWrite = reject; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let written = base();
    let attempted = 0;
    const cell = new ConfigCell(base(), () => ({
      get: () => written,
      set: async (value) => {
        if (++attempted === 1) {
          markStarted();
          await first;
        }
        written = LightConfigSchema.parse(value);
      },
    }));
    const original = cell.get().midi.webMidiRelay;
    const failed = cell.configureWebMidi({ ratePerSecond: 10 }).then(() => undefined, (e: Error) => e.message);
    await started;
    expect(cell.get().midi.webMidiRelay).to.deep.equal(original);
    cell.section("osc").put({ ...cell.get().osc, port: 9200 });
    const save = cell.save();
    failWrite(new Error("disk full"));
    expect(await failed).to.equal("disk full");
    await save;
    expect(written.midi.webMidiRelay).to.deep.equal(original);
    expect(written.osc.port).to.equal(9200);
    await Promise.all([cell.configureWebMidi({ burst: 30 }), cell.configureWebMidi({ ratePerSecond: 10 })]);
    expect(written).to.deep.equal(cell.get());
    expect(written.midi.webMidiRelay).to.deep.equal({ ...original, burst: 30, ratePerSecond: 10 });
  });

  it("applies a relay edit to live and staged MIDI while preserving the separate restart settings", async () => {
    const cell = new ConfigCell(base(), () => undefined);
    const live = cell.get().midi;
    const staged = LightConfigSchema.parse({ midi: {
      active: "new", profiles: { new: { inputs: ["Pad"] } }, portLoss: { web: "keep" },
      webMidiRelay: { ...live.webMidiRelay, burst: 40 },
    } });
    cell.stageInstallation(staged);
    await cell.configureWebMidi({ ratePerSecond: 30 });
    expect(cell.get().midi).to.deep.equal({ ...live, webMidiRelay: { ...live.webMidiRelay, ratePerSecond: 30 } });
    expect(cell.persisted().midi).to.deep.equal({ ...staged.midi, webMidiRelay: { ...staged.midi.webMidiRelay, ratePerSecond: 30 } });
  });

  it("save writes the value of the moment", async () => {
    const saved: unknown[] = [];
    const store = { get: () => ({}), set: async (c: unknown) => void saved.push(c) } as unknown as ScopedConfigStore;
    const cell = new ConfigCell(base(), () => store);
    cell.put({ ...cell.get(), show: "premier" });
    cell.section("osc").put({ ...cell.get().osc, port: 9100 });
    await cell.save();
    expect(saved).to.have.length(1);
    expect(saved[0]).to.deep.equal(cell.get());
    expect(saved[0]).to.include({ show: "premier" });
    expect((saved[0] as { osc: { port: number } }).osc.port).to.equal(9100);
  });
});
