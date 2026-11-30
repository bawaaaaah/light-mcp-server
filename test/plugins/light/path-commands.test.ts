import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * Zones and paths through the commands (T28): look.put checks the base (one at most) and what the stops name, says the
 * path's warnings at save, look.preview gives the stops resolved head by head, a zone cited by a path cannot be deleted
 * unless forced, and « Vérifier le show » says a stop gone and a trip crossing a no-aim zone.
 */
describe("zones and paths through the commands (T28)", () => {
  let plugin: LightPlugin;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const refusal = async (name: string, args: unknown) => {
    try {
      await run(name, args);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  const look = (move: object) => ({ id: "p", name: "Parcours", canvas: "lyres", technique: { kind: "aucune" }, move });
  const stops = [{ zone: "jardin" }, { zone: "cour" }];

  beforeEach(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-path-cmd-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const venue = plugin.runtime.venue;
    venue.fixtures.put({ id: "spot", name: "Spot 1", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: 0, y: 1, z: 5 }, mount: "hung" });
    venue.canvases.put({ id: "lyres", name: "Lyres", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] });
    await run("stage.zone.put", { zone: { id: "jardin", name: "Estrade gauche", polygon: [[-3, 3], [-2, 3], [-2, 4], [-3, 4]], aim: { height: 1 } } });
    await run("stage.zone.put", { zone: { id: "cour", name: "Estrade droite", polygon: [[2, 3], [3, 3], [3, 4], [2, 4]], aim: {} } });
  });

  it("look.put: one base at most, a height for a zone only, the stops naming what exists", async () => {
    expect(await refusal("look.put", { look: look({ at: { zone: "jardin", path: { stops } } }) })).to.match(/une seule base|one base only/);
    expect(await refusal("look.put", { look: look({ at: { zone: "nulle-part" } }) })).to.match(/zone inconnue|unknown zone/);
    expect(await refusal("look.put", { look: look({ at: { height: 1 } }) })).to.match(/hauteur|height/);
    expect(await refusal("look.put", { look: look({ at: { path: { stops: [{ zone: "jardin" }, { position: "absente" }] } } }) })).to.match(/arrêt 2|stop 2/);
    expect(await refusal("look.put", { look: look({ at: { path: { stops: [{ zone: "jardin", point: { x: 0, y: 0, z: 0 } }] } } }) })).to.not.equal("");
    const saved = (await run("look.put", { look: look({ at: { path: { stops, order: "pingpong" } } }) })) as { move: { at: { path: { order: string; travel: number } } } };
    expect(saved.move.at.path).to.include({ order: "pingpong", travel: 0.5 });
    const back = (await run("look.get", { id: "p" })) as { move: { at: { path: { stops: unknown[] } } } };
    expect(back.move.at.path.stops).to.deep.equal(stops);
  });

  it("validates X/Y stops, reports clipped positions and protects fixture references", async () => {
    const at = (axesDraft: object) => look({ at: { path: { stops: [{ axes: axesDraft }] } } });
    expect(await refusal("look.put", { look: at({ fixtures: {} }) })).to.match(/position X\/Y/);
    expect(await refusal("look.put", { look: at({ common: { pan: 1.1, tilt: 0.5 } }) })).to.match(/pan/);
    expect(await refusal("look.put", { look: at({ fixtures: { unknown: { pan: 0.25, tilt: 0.75 } } }) })).to.match(/arrêt 1 : projecteur inconnu/);
    const spot = plugin.runtime.venue.fixtures.get("spot")!;
    plugin.runtime.venue.fixtures.put({ ...spot, orientation: { limits: { pan: [-54, 54] } } });
    const axes = { common: { pan: 0.5, tilt: 0.5 }, fixtures: { spot: { pan: 0.75, tilt: 0.25 } } };
    const draft = at(axes);
    const saved = (await run("look.put", { look: draft })) as { warnings?: string[] };
    expect(saved.warnings?.join(" ")).to.match(/dépasse les butées utiles de Spot 1/);
    const preview = (await run("look.preview", { look: draft })) as { path: { stops: { heads: unknown[] }[] } };
    expect(preview.path.stops[0]!.heads).to.deep.equal([{ id: "spot", pan: 0.6, tilt: 0.25, limited: true }]);
    const back = (await run("look.get", { id: "p" })) as { move: { at: { path: { stops: unknown[] } } } };
    expect(back.move.at.path.stops).to.deep.equal([{ axes }]);
    expect(await refusal("venue.fixture.delete", { id: "spot" })).to.match(/Parcours.*parcours X\/Y/);
    await run("venue.fixture.delete", { id: "spot", force: true });
    await run("look.put", { look: draft }); // a reference already stored remains editable
    expect((await lintOf("p")).some((issue) => /position X\/Y du projecteur spot, absent du patch/.test(issue.message))).to.equal(true);
  });

  it("verifies the synced tables against the authored colour steps", async () => {
    const move = { at: { path: { stops, syncColorSteps: true } } };
    const base = look(move);
    expect(await refusal("look.put", { look: base })).to.match(/nécessite la technique « pas exacts »/); // the name the interface gives it (techniqueNames.pas)
    const channels = { syncColorSteps: true, targets: [{ fixture: "spot", offset: 5 }], steps: [[1]] };
    const sync = { ...base, technique: { kind: "pas", steps: [["#000000"], ["#ffffff"]] } };
    expect(await refusal("look.put", { look: { ...sync, move: { ...move, shape: "cercle" } } })).to.match(/nécessite la forme/);
    expect(await refusal("look.put", { look: { ...sync, move: { at: { path: { stops: stops.slice(0, 1), syncColorSteps: true } } } } })).to.match(/1 arrêt.*2 pas/);
    expect(await refusal("look.put", { look: { ...sync, channels } })).to.match(/1 ligne.*2 pas/);
    await run("look.put", { look: { ...sync, channels: { ...channels, steps: [[1], [2]] } } });
    const back = (await run("look.get", { id: "p" })) as { move: { at: { path: unknown } }; channels: unknown };
    expect(back.move.at.path).to.have.property("syncColorSteps", true);
    expect(back.channels).to.have.property("syncColorSteps", true);
    // The mismatched row count still works when the explicit option is absent.
    await run("look.put", { look: { ...sync, channels: { targets: channels.targets, steps: channels.steps } } });
  });

  it("look.rebuild skips synced looks in preview and bulk save while rebuilding eligible looks", async () => {
    const draft = {
      ...look({ at: { path: { stops: stops.slice(0, 1) } } }),
      tags: ["technique:plat"],
      technique: { kind: "pas", steps: [["#ff0000"]] },
    };
    const channels = { targets: [{ fixture: "spot", offset: 5 }], steps: [[1]] };
    await run("look.put", { look: { ...draft, id: "path-sync", move: { at: { path: { stops: stops.slice(0, 1), syncColorSteps: true } } } } });
    await run("look.put", { look: { ...draft, id: "raw-sync", channels: { ...channels, syncColorSteps: true } } });
    await run("look.put", { look: { ...draft, id: "rebuild-me", channels: { ...channels, syncColorSteps: false } } });

    for (const save of [false, true]) {
      const report = (await run("look.rebuild", { save })) as {
        saved: boolean; rebuilt: number; total: number; results: { id: string; accepted: boolean; reason: string }[];
      };
      expect(report).to.include({ saved: save, rebuilt: 1, total: 3 });
      for (const id of ["path-sync", "raw-sync"]) {
        const result = report.results.find((row) => row.id === id);
        expect(result?.accepted).to.equal(false);
        expect(result?.reason).to.match(/synchronisés sur les pas exacts/);
        expect(plugin.runtime.looks.get(id)?.technique.kind).to.equal("pas");
      }
      expect(plugin.runtime.looks.get("rebuild-me")?.technique.kind).to.equal(save ? "plat" : "pas");
    }
  });

  it("look.put and look.preview say a trip crossing a no-aim zone; the preview gives each stop for each head", async () => {
    await run("stage.zone.put", { zone: { id: "pupitre", name: "Pupitre", polygon: [[-1, 3], [1, 3], [1, 4], [-1, 4]], noAim: true } });
    const saved = (await run("look.put", { look: look({ at: { path: { stops } } }) })) as { warnings?: string[] };
    expect(saved.warnings?.join(" ")).to.match(/Pupitre/);
    const preview = (await run("look.preview", { look: look({ at: { path: { stops } } }) })) as { path?: { stops: { name: string; heads: { id: string; pan?: number; error?: string }[] }[]; warnings: { kind: string }[] } };
    expect(preview.path?.stops.map((s) => s.name)).to.deep.equal(["zone « Estrade gauche »", "zone « Estrade droite »"]);
    expect(preview.path?.stops[0]!.heads[0]!.id).to.equal("spot");
    expect(preview.path?.stops[0]!.heads[0]!.pan).to.be.a("number");
    expect(preview.path?.warnings.map((w) => w.kind)).to.deep.equal(["noAim"]);
  });

  it("look.put refuses a stop naming an unknown target or named position", async () => {
    expect(await refusal("look.put", { look: look({ at: { path: { stops: [{ zone: "jardin" }, { target: "absente" }] } } }) })).to.match(/arrêt 2 : cible inconnue/);
  });

  type Lint = { issues: { level: string; where: string; message: string }[] };
  const lintOf = async (id: string) => ((await run("show.lint")) as Lint).issues.filter((i) => i.where === `look ${id}`);

  it("« Vérifier le show » says a path's warnings, and none for a look that does not move its heads", async () => {
    await run("stage.zone.put", { zone: { id: "pupitre", name: "Pupitre", polygon: [[-1, 3], [1, 3], [1, 4], [-1, 4]], noAim: true } });
    await run("look.put", { look: look({ at: { path: { stops } } }) });
    const mine = await lintOf("p");
    expect(mine.some((i) => i.level === "attention" && /Pupitre/.test(i.message))).to.equal(true);
    await run("look.put", { look: look({ enabled: false, at: { path: { stops } } }) });
    expect(await lintOf("p")).to.deep.equal([]);
  });

  it("a look aimed at a zone: warned at save when a head cannot reach it, and a zone gone said by its last name", async () => {
    await run("stage.zone.put", { zone: { id: "plafond", name: "Plafond", polygon: [[-3, -2], [3, -2], [3, -1], [-3, -1]], floorHeight: 9, aim: {} } });
    const saved = (await run("look.put", { look: look({ at: { zone: "plafond" } }) })) as { warnings?: string[] };
    expect(saved.warnings?.join(" ")).to.match(/aucune lyre/);
    const preview = (await run("look.preview", { look: look({ at: { zone: "plafond" } }) })) as { path?: { stops: { name: string }[] } };
    expect(preview.path?.stops[0]!.name).to.equal("zone « Plafond »");
    await run("look.put", { look: look({ at: { zone: "jardin" } }) });
    await run("stage.zone.delete", { id: "jardin", force: true });
    const mine = await lintOf("p");
    expect(mine.filter((i) => i.level === "erreur").map((i) => i.message)).to.deep.equal(["zone inconnue Estrade gauche (mouvement) : ses lyres restent où elles sont"]);
    // said once: no « reached by no head » warning on top of the error
    expect(mine.filter((i) => i.level === "attention")).to.deep.equal([]);
  });

  it("look.put says nothing ahead for a look that does not move its heads (enabled: false), as the show check", async () => {
    await run("stage.zone.put", { zone: { id: "pupitre", name: "Pupitre", polygon: [[-1, 3], [1, 3], [1, 4], [-1, 4]], noAim: true } });
    const moving = (await run("look.put", { look: look({ at: { path: { stops } } }) })) as { warnings?: string[] };
    expect(moving.warnings?.length).to.be.greaterThan(0);
    const still = (await run("look.put", { look: look({ enabled: false, at: { path: { stops } } }) })) as { warnings?: string[] };
    expect(still.warnings).to.equal(undefined);
    const preview = (await run("look.preview", { look: look({ enabled: false, at: { path: { stops } } }) })) as { path?: { warnings: unknown[] } };
    expect(preview.path?.warnings).to.deep.equal([]);
  });

  it("a look aimed at a zone is said as « la zone « X » », and the last names of deleted things are forgotten with the show", async () => {
    await run("stage.zone.put", { zone: { id: "plafond", name: "Plafond", polygon: [[-3, -2], [3, -2], [3, -1], [-3, -1]], floorHeight: 9, aim: {} } });
    const saved = (await run("look.put", { look: look({ at: { zone: "plafond" } }) })) as { warnings?: string[] };
    expect(saved.warnings?.[0]).to.match(/^la zone « Plafond » n'est atteinte par aucune lyre/);
    expect(saved.warnings?.[0]).to.not.match(/arrêt/);
    await run("stage.zone.delete", { id: "plafond", force: true });
    expect(plugin.runtime.goneName("zone", "plafond")).to.equal("Plafond");
    plugin.runtime.resetLive();
    expect(plugin.runtime.goneName("zone", "plafond")).to.equal("plafond");
  });

  it("position.aim {zone} says the zone the heads hold (the Live's « Zones » widget) until a gesture or a release", async () => {
    const aimed = async () => ((await run("position.list")) as { id: string; aimed?: string }[]).find((h) => h.id === "spot")?.aimed;
    await run("position.aim", { zone: "cour" });
    expect(await aimed()).to.equal("cour");
    await run("position.aim", { zone: "jardin" });
    expect(await aimed()).to.equal("jardin");
    // the pad over it: a plain manual position, no zone
    await run("position.set", { fixtures: ["spot"], pan: 0.4 });
    expect(await aimed()).to.equal(undefined);
    await run("position.aim", { zone: "cour" });
    await run("position.release", {});
    expect(await aimed()).to.equal(undefined);
  });

  it("a zone cited by a path or aimed at by a look cannot be deleted unless forced; « Vérifier le show » then says the stop gone", async () => {
    await run("look.put", { look: look({ at: { path: { stops } } }) });
    await run("look.put", { look: { ...look({ at: { zone: "jardin" } }), id: "z", name: "Sur la zone" } });
    const refused = await refusal("stage.zone.delete", { id: "cour" });
    expect(refused).to.match(/Parcours/);
    expect(await refusal("stage.zone.delete", { id: "jardin" })).to.match(/Sur la zone/);
    await run("stage.zone.delete", { id: "cour", force: true });
    const lint = (await run("show.lint")) as { issues: { level: string; where: string; message: string }[] };
    const mine = lint.issues.filter((i) => i.where === "look p");
    expect(mine.some((i) => i.level === "erreur" && /arrêt 2|stop 2/.test(i.message))).to.equal(true);
    // the look stays editable with its stop gone (deleted with force)
    expect(await refusal("look.put", { look: look({ at: { path: { stops } } }) })).to.equal("");
  });
});
