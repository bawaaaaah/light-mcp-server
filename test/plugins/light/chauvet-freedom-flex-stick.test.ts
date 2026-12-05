import { expect } from "chai";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDefinition } from "../../../src/plugins/light/commands/library-commands.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { headsOf } from "../../../src/plugins/light/venue/heads.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";

const file = new URL("../../../docs/fixtures/Chauvet-DJ-Freedom-Flex-Stick.qxf", import.meta.url);
const modeSizes = [4, 15, 18, 34, 66, 94];

describe("Chauvet DJ Freedom Flex Stick QXF", () => {
  it("maps all six DMX layouts and keeps the program controls separate from the RGBW channels", () => {
    const def = parseQxf(readFileSync(file, "utf8"));
    expect(def.modes.map(({ name, channels }) => [name, channels.length])).to.deep.equal(
      modeSizes.map((size) => [`${size}CH`, size]),
    );
    const wholeFixtureOffsets = [{ red: 0, green: 1, blue: 2, white: 3 }, { red: 1, green: 2, blue: 3, white: 4 }];
    for (const [index, mode] of def.modes.entries()) {
      const resolved = headsOf(def, mode);
      if (index < wholeFixtureOffsets.length) {
        expect([...resolved.heads]).to.deep.equal([[-1, wholeFixtureOffsets[index]]]);
      } else {
        const zones = (mode.channels.length - 2) / 4;
        expect(resolved.deduced).to.equal(false);
        expect([...resolved.heads.values()]).to.deep.equal(Array.from({ length: zones }, (_, zone) => ({
          red: zone * 4 + 1, green: zone * 4 + 2, blue: zone * 4 + 3, white: zone * 4 + 4,
        })));
        expect(mode.channels.at(-1)).to.equal("Strobe");
      }
      if (index > 0) expect(def.channels.get(mode.channels[0])?.attribute).to.equal("intensity");
    }

    const mode15 = def.modes.find(({ name }) => name === "15CH");
    expect(mode15?.channels.slice(5).map((name) => def.channels.get(name)?.attribute)).to.deep.equal([
      "effect", "strobe", "effect", "speed", "effect", "effect", "effect", "effect", "speed", "speed",
    ]);
  });

  it("imports the profile and renders RGBW independently of the program channels and other zones", () => {
    const dir = mkdtempSync(join(tmpdir(), "light-freedom-flex-"));
    try {
      const defs = join(dir, "fixtures");
      const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
      const manufacturer = "Chauvet DJ";
      const model = "Freedom Flex Stick";
      const imported = addDefinition(venue, defs, "Chauvet-DJ-Freedom-Flex-Stick.qxf", readFileSync(file));
      expect(imported.modes).to.deep.equal(modeSizes.map((size) => `${size}CH`));

      venue.fixtures.put({ id: "whole", name: "Whole", manufacturer, model, mode: "15CH", universe: 1, address: 10 });
      venue.fixtures.put({ id: "pixels", name: "Pixels", manufacturer, model, mode: "94CH", universe: 1, address: 25 });
      const targets = [{ fixture: "whole", head: -1 }, { fixture: "pixels", head: 22 }];
      venue.canvases.put({ id: "sticks", name: "Sticks", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets }] });

      const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: 0 }) }, () => 0);
      show.looks.put({ id: "rgbw", name: "RGBW", canvas: "sticks", technique: { kind: "plat", color: "#ffb080" }, autoWhite: true });
      show.go("rgbw");
      const buffer = new Uint8Array(512);
      show.render([buffer]);

      expect([...buffer.slice(9, 24)]).to.deep.equal([255, 127, 48, 0, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(buffer[24]).to.equal(255);
      expect(buffer.slice(25, 113).every((value) => value === 0)).to.equal(true);
      expect([...buffer.slice(113, 118)]).to.deep.equal([127, 48, 0, 128, 0]);

      show.saveSettings({ grandMaster: 0 });
      show.render([buffer]);
      expect([...buffer.slice(9, 14)]).to.deep.equal([0, 127, 48, 0, 128]);
      expect(buffer[24]).to.equal(0);
      expect([...buffer.slice(113, 118)]).to.deep.equal([127, 48, 0, 128, 0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
