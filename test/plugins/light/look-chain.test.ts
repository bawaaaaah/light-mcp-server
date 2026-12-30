import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { ChainSchema, LookSchema } from "../../../src/plugins/light/show/model.js";
import { chainClock, chainDelaySeconds, moveCycleUnits, chainWriteIssue, cycleSeconds, stepCycleUnits, type ChainLook } from "../../../src/plugins/light/show/look-chain.js";
import { usesOf, type ShowParts } from "../../../src/plugins/light/show/references.js";

const timing = (order: ChainLook["timing"]["order"] = "loop", every: ChainLook["timing"]["every"] = { beats: 1 }) => ({ every, attack: 0, order, weights: undefined }) as ChainLook["timing"];
const chained = (then: ChainLook["then"], extra: Partial<ChainLook> = {}): ChainLook => ({ id: "a", timing: timing(), then, ...extra });
const circle = { every: { beats: 4 } } as NonNullable<ChainLook["move"]>;
import { parseMidi } from "../../../src/plugins/light/midi/parse.js";
import { MappingSchema } from "../../../src/plugins/light/midi/mapping.js";

describe("look hand-over (T59)", () => {
  describe("schema", () => {
    const base = { id: "a", name: "A", canvas: "base", technique: { kind: "aucune" } };

    it("adds no field to a look that does not hand over", () => {
      expect(LookSchema.parse(base)).not.to.have.property("then");
    });

    it("accepts cycles (of the steps or of the move), seconds and beats", () => {
      for (const after of [{ cycles: 4 }, { cycles: 0.5, of: "steps" }, { cycles: 2, of: "move" }, { seconds: 90 }, { beats: 32 }]) {
        expect(ChainSchema.parse({ look: "b", after })).to.deep.equal({ look: "b", after });
      }
    });

    it("refuses an empty target, a missing or doubled condition, a zero count and unknown keys", () => {
      for (const bad of [
        { look: "", after: { seconds: 1 } },
        { look: "b" },
        { look: "b", after: {} },
        { look: "b", after: { seconds: 1, beats: 2 } },
        { look: "b", after: { cycles: 0 } },
        { look: "b", after: { seconds: 0 } },
        { look: "b", after: { cycles: 2, of: "colours" } },
        { look: "b", after: { seconds: 1 }, extra: true },
      ]) expect(ChainSchema.safeParse(bad).success, JSON.stringify(bad)).to.equal(false);
    });
  });

  describe("clock and delay", () => {
    it("counts the steps when there are several, the move when there is one step and a move", () => {
      expect(chainClock(chained({ look: "b", after: { cycles: 2 } }, { move: circle }), 4)).to.equal("steps");
      expect(chainClock(chained({ look: "b", after: { cycles: 2 } }, { move: circle }), 1)).to.equal("move");
      expect(chainClock(chained({ look: "b", after: { cycles: 2 } }), 1)).to.equal("steps");
      expect(chainClock(chained({ look: "b", after: { cycles: 2 } }, { move: { ...circle, enabled: false } }), 1)).to.equal("steps");
    });

    it("obeys an explicit choice, and says when the move it counts is missing", () => {
      expect(chainClock(chained({ look: "b", after: { cycles: 2, of: "move" } }, { move: circle }), 4)).to.equal("move");
      expect(chainClock(chained({ look: "b", after: { cycles: 2, of: "steps" } }, { move: circle }), 1)).to.equal("steps");
      expect(chainClock(chained({ look: "b", after: { cycles: 2, of: "move" } }), 4)).to.equal(undefined);
    });

    it("measures a ping-pong there and back, and the other orders by their steps", () => {
      expect(stepCycleUnits("loop", 4)).to.equal(4);
      expect(stepCycleUnits("pingpong", 4)).to.equal(6);
      expect(stepCycleUnits("pingpong", 1)).to.equal(1);
      expect(stepCycleUnits("pingpong", 2)).to.equal(2);
      expect(stepCycleUnits("random", 5)).to.equal(5);
      expect(stepCycleUnits("weighted", 0)).to.equal(1);
    });

    it("counts a path's cycle as its whole tour, and a path that follows the colour on the steps' clock", () => {
      const stops = [{}, {}, {}, {}];
      const path = (extra: object = {}) => ({ every: { seconds: 1 }, at: { path: { stops, order: "loop" as const, ...extra } } }) as NonNullable<ChainLook["move"]>;
      const climb = (move: ChainLook["move"]) => chained({ look: "b", after: { cycles: 1, of: "move" } }, { move });
      expect(moveCycleUnits(climb(path()))).to.equal(4);
      expect(chainDelaySeconds(climb(path()), 1, 120)).to.equal(4); // four stops of one second, not one stop
      expect(chainDelaySeconds(climb(path({ order: "pingpong" })), 1, 120)).to.equal(6);
      expect(moveCycleUnits(climb({ every: { seconds: 1 } } as NonNullable<ChainLook["move"]>))).to.equal(1); // a shape: one every
      // following the colour, the heads move on the steps' clock: the move's own every is not the one that runs
      const synced = climb(path({ syncColorSteps: true }));
      expect(chainClock(synced, 4)).to.equal("steps");
      expect(chainDelaySeconds({ ...synced, timing: timing("loop", { seconds: 0.5 }) }, 4, 120)).to.equal(2);
    });

    it("turns cycles, beats and seconds into seconds at the tempo", () => {
      const steps = chained({ look: "b", after: { cycles: 2 } }, { timing: timing("loop", { beats: 1 }) });
      expect(chainDelaySeconds(steps, 4, 120)).to.equal(4); // 2 cycles × 4 steps × 0.5 s
      expect(chainDelaySeconds(steps, 4, 60)).to.equal(8);
      expect(chainDelaySeconds(chained({ look: "b", after: { cycles: 1 } }, { timing: timing("loop", { seconds: 0.25 }) }), 4, 90)).to.equal(1); // seconds ignore the tempo
      expect(chainDelaySeconds(chained({ look: "b", after: { cycles: 3, of: "move" } }, { move: { every: { beats: 4 } } as NonNullable<ChainLook["move"]> }), 4, 120)).to.equal(6);
      expect(chainDelaySeconds(chained({ look: "b", after: { beats: 32 } }), 4, 120)).to.equal(16);
      expect(chainDelaySeconds(chained({ look: "b", after: { seconds: 20 } }), 4, 120)).to.equal(20);
      expect(chainDelaySeconds(chained({ look: "b", after: { cycles: 2, of: "move" } }), 4, 120)).to.equal(undefined);
      expect(chainDelaySeconds({ id: "a", timing: timing() }, 4, 120)).to.equal(undefined);
      expect(cycleSeconds(chained(undefined, { timing: timing("pingpong", { beats: 2 }) }), 4, "steps", 120)).to.equal(6);
    });
  });

  describe("write rules", () => {
    const known = (...ids: string[]) => (id: string) => ids.includes(id);

    it("lets a look hand over to an existing look, and to a look that hands back (A → B → A)", () => {
      expect(chainWriteIssue(known("a", "b"), chained({ look: "b", after: { cycles: 1 } }))).to.equal(undefined);
      expect(chainWriteIssue(known("a", "b"), { id: "b", timing: timing(), then: { look: "a", after: { cycles: 1 } } })).to.equal(undefined);
      expect(chainWriteIssue(known(), { id: "a", timing: timing() })).to.equal(undefined);
    });

    it("refuses itself, an unknown look and a move that is not there", () => {
      expect(chainWriteIssue(known("a"), chained({ look: "a", after: { cycles: 1 } }))).to.deep.equal({ kind: "self", look: "a" });
      expect(chainWriteIssue(known("a"), chained({ look: "b", after: { cycles: 1 } }))).to.deep.equal({ kind: "missing", look: "a", target: "b" });
      expect(chainWriteIssue(known("a", "b"), chained({ look: "b", after: { cycles: 1, of: "move" } }))).to.deep.equal({ kind: "no-move", look: "a" });
    });

    it("keeps a look editable whose next look was deleted since, until it names another", () => {
      const stored = { then: { look: "gone", after: { cycles: 1 } } } as const;
      expect(chainWriteIssue(known("a"), chained({ look: "gone", after: { cycles: 8 } }), stored)).to.equal(undefined);
      expect(chainWriteIssue(known("a"), chained({ look: "other", after: { cycles: 8 } }), stored)).to.have.property("kind", "missing");
    });
  });

  describe("references", () => {
    it("says which looks hand over to a look, and not the look itself", () => {
      const show: ShowParts = {
        groups: [], faders: [], mappings: [], dashboards: [], snapshots: [], songs: [],
        looks: [
          { id: "a", name: "Montée", canvas: "base", then: { look: "b" } },
          { id: "b", name: "Boucle", canvas: "base", then: { look: "a" } },
          { id: "c", name: "Autre", canvas: "base" },
        ],
      };
      expect(usesOf("look", "b", show)).to.deep.equal(["look « Montée » (enchaînement)"]);
      expect(usesOf("look", "c", show)).to.deep.equal([]);
    });
  });

  describe("show commands", () => {
    let root: string;
    let plugin: LightPlugin;
    const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
    const look = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, canvas: "base", technique: { kind: "aucune" }, ...extra });
    const put = (item: ReturnType<typeof look>) => run("look.put", { look: item });
    const refusal = (request: Promise<unknown>) => request.then(() => { throw new Error("Expected refusal"); }, (error: unknown) => error);
    const lint = async (id: string) => ((await run("show.lint")) as { issues: { level: string; where: string; message: string }[] }).issues.filter((issue) => issue.where === `look ${id}`);

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "light-look-chain-"));
      const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false } };
      plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot: root, midiNative: null });
      plugin.runtime.venue.canvases.put({ id: "base", name: "Base", cells: 1, render: [] });
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("stores the hand-over, lists it, and refuses what the rules refuse", async () => {
      expect(await refusal(put(look("a", { then: { look: "b", after: { cycles: 4 } } })))).to.be.instanceOf(CommandError).and.have.property("detail").that.deep.equals({ kind: "missing", look: "a", target: "b" });
      await put(look("b"));
      expect(await refusal(put(look("b", { then: { look: "b", after: { cycles: 4 } } })))).to.have.property("detail").that.deep.equals({ kind: "self", look: "b" });
      expect(await refusal(put(look("a", { then: { look: "b", after: { cycles: 4, of: "move" } } })))).to.have.property("detail").that.deep.equals({ kind: "no-move", look: "a" });
      await put(look("a", { then: { look: "b", after: { cycles: 4 } } }));
      expect(await run("look.get", { id: "a" })).to.have.property("then").that.deep.equals({ look: "b", after: { cycles: 4 } });
    });

    it("brings back a look whose links were deleted since, and offers to bring those back too", async () => {
      await put(look("b"));
      await put(look("sub"));
      await put(look("a", { then: { look: "b", after: { cycles: 4 } }, subLooks: [{ look: "sub" }] }));
      await put(look("a"));
      await run("look.delete", { id: "b" });
      await run("look.delete", { id: "sub" });
      const [before] = (await run("history.list", { collection: "looks", id: "a" })) as { stamp: string }[];
      const restored = (await run("history.restore", { collection: "looks", id: "a", stamp: before!.stamp })) as { missingLooks: { id: string; stamp: string }[] };
      expect(restored.missingLooks.map((l) => l.id).sort()).to.deep.equal(["b", "sub"]);
      for (const gone of restored.missingLooks) await run("history.restore", { collection: "looks", id: gone.id, stamp: gone.stamp });
      for (const id of ["b", "sub"]) expect(await run("look.get", { id })).to.have.property("id", id);
    });

    it("takes back a proposal over a hand-over left dangling, and refuses to delete a look now handed over to", async () => {
      await put(look("b"));
      await put(look("c"));
      await put(look("a", { then: { look: "b", after: { cycles: 4 } } }));
      await run("look.delete", { id: "b", force: true });
      const edit = (await run("show.propose", { changes: [{ command: "look.put", args: { look: look("a", { then: { look: "c", after: { cycles: 4 } } }) } }] })) as { id: string };
      await run("show.apply", { id: edit.id });
      await run("show.revert", { id: edit.id });
      expect(await run("look.get", { id: "a" })).to.have.nested.property("then.look", "b");
      const made = (await run("show.propose", { changes: [{ command: "look.put", args: { look: look("n") } }] })) as { id: string };
      await run("show.apply", { id: made.id });
      await put(look("c", { then: { look: "n", after: { cycles: 4 } } }));
      expect(await refusal(run("show.revert", { id: made.id }))).to.be.instanceOf(CommandError);
    });

    it("takes back and rolls back a proposal that recreated a look another one already pointed at", async () => {
      await put(look("b"));
      await put(look("a", { then: { look: "b", after: { cycles: 4 } } }));
      await run("look.delete", { id: "b", force: true });
      const made = (await run("show.propose", { changes: [{ command: "look.put", args: { look: look("b") } }] })) as { id: string };
      await run("show.apply", { id: made.id });
      await run("show.revert", { id: made.id });
      expect(plugin.runtime.looks.has("b")).to.equal(false);
    });

    it("brings the controllers' LEDs and the DJ software up to date when a look hands over", async () => {
      await put(look("b"));
      await put(look("a", { then: { look: "b", after: { seconds: 0.5 } } }));
      let leds = 0;
      let os2l = 0;
      const internals = plugin as unknown as { syncMidiFeedback: () => void; sync: { syncOs2lFeedback: () => void } };
      internals.syncMidiFeedback = () => { leds++; };
      internals.sync.syncOs2lFeedback = () => { os2l++; };
      plugin.runtime.go("a");
      const frame = () => plugin.runtime.render([new Uint8Array(512)], () => undefined);
      frame();
      expect([leds, os2l]).to.deep.equal([0, 0]);
      await new Promise((resolve) => setTimeout(resolve, 700)); // the plugin's own clock: no injection here
      frame();
      expect(plugin.runtime.activeLooks()).to.deep.equal(["b"]);
      expect([leds, os2l]).to.deep.equal([1, 1]);
    });

    it("lets two looks hand over to each other, and refuses to delete a look another hands over to", async () => {
      await put(look("b"));
      await put(look("a", { then: { look: "b", after: { cycles: 2 } } }));
      await put(look("b", { then: { look: "a", after: { seconds: 30 } } }));
      expect(await run("show.references", { kind: "look", id: "b" })).to.deep.equal({ uses: ["look « a » (enchaînement)"] });
      expect(await refusal(run("look.delete", { id: "b" }))).to.have.property("message").that.contains("look « a » (enchaînement)");
    });

    it("reports in « Vérifier le show » a next look gone by force, a dangerous next look and a hand-over under half a second", async () => {
      await put(look("b", { danger: true }));
      await put(look("a", { then: { look: "b", after: { seconds: 0.2 } } }));
      expect((await lint("a")).map((i) => [i.level, i.message])).to.deep.equal([
        ["attention", "s'enchaîne sur le look « b » marqué dangereux"],
        ["attention", "l'enchaînement bascule en 0.20 s, moins de 0.5 s"],
      ]);
      await run("look.delete", { id: "b", force: true });
      expect((await lint("a")).map((i) => [i.level, i.message])).to.deep.equal([["erreur", "look suivant introuvable : b"], ["attention", "l'enchaînement bascule en 0.20 s, moins de 0.5 s"]]);
    });

    it("warns of a next look that is manual only, which an automatic launch cannot hand over to", async () => {
      await put(look("b", { manualOnly: true }));
      await put(look("a", { then: { look: "b", after: { seconds: 20 } } }));
      expect((await lint("a")).map((i) => i.message)).to.deep.equal(["s'enchaîne sur le look « b » en manuel seulement : le passage échoue si « a » est lancé automatiquement"]);
    });

    it("stops with look.stop the look that took the place of the stopped one, as a momentary button let go", async () => {
      await put(look("b"));
      await put(look("a", { then: { look: "b", after: { seconds: 0.2 } } }));
      await run("look.go", { id: "a" });
      const frame = () => plugin.runtime.render([new Uint8Array(512)], () => undefined);
      frame();
      await new Promise((resolve) => setTimeout(resolve, 300));
      frame();
      expect(plugin.runtime.activeLooks()).to.deep.equal(["b"]);
      expect(await run("look.stop", { id: "a" })).to.deep.equal({ stopped: true });
      frame();
      expect(plugin.runtime.activeLooks()).to.deep.equal([]);
    });

    for (const [mode, type] of [["momentary", "note"], ["toggle", "note"], ["momentary", "cc"], ["latch", "cc"], ["toggle", "cc"]] as const) {
      it(`ends the successor from a ${mode} MIDI button (${type}), through the mapper`, async () => {
        await put(look("b"));
        await put(look("a", { then: { look: "b", after: { seconds: 0.2 } } }));
        plugin.mapper.setMappings([MappingSchema.parse({ id: "m", mode, input: { type, channel: 1, number: 36 }, on: { command: "look.go", args: { id: "a" } }, off: { command: "look.stop", args: { id: "a" } } })]);
        const send = async (down: boolean) => {
          const status = type === "cc" ? 0xb0 : down ? 0x90 : 0x80;
          for (const call of plugin.mapper.handle(parseMidi([status, 36, down ? 127 : 0])).calls) await run(call.command, call.args);
        };
        // the plugin's own controllers feedback, which sets each button's state from what plays
        const sync = () => plugin.syncMidiFeedback();
        const frame = () => plugin.runtime.render([new Uint8Array(512)], () => undefined);
        await send(true);
        if (mode === "toggle") await send(false);
        frame();
        await new Promise((resolve) => setTimeout(resolve, 300));
        frame();
        expect(plugin.runtime.activeLooks()).to.deep.equal(["b"]);
        sync();
        await send(mode === "toggle");
        expect(plugin.runtime.activeLooks()).to.deep.equal([]);
      });
    }

    it("warns that a look dosed by a playback fader ignores its hand-over", async () => {
      await put(look("next"));
      await put(look("dosed", { then: { look: "next", after: { seconds: 20 } } }));
      plugin.runtime.groups.put({ id: "pb", name: "Montée", playback: true, presets: { included: ["dosed"] } });
      expect((await lint("dosed")).map((i) => i.message)).to.deep.equal(["dosé par le fader « Montée » : son enchaînement est ignoré tant que le fader le tient"]);
    });

    it("warns that a look held as a sub-look ignores its hand-over", async () => {
      await put(look("next"));
      await put(look("child", { then: { look: "next", after: { seconds: 20 } } }));
      await put(look("parent", { subLooks: [{ look: "child" }] }));
      expect((await lint("child")).map((i) => i.message)).to.include("tenu comme sous-look par un autre look : son enchaînement est ignoré quand il est tenu");
    });
  });
});
