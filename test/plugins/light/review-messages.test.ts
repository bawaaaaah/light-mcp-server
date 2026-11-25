import { expect } from "chai";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { inLang } from "../../../src/core/lang.js";
import { readArchive } from "../../../src/plugins/light/data/archive.js";
import { parseQxw } from "../../../src/plugins/light/presets/qxw-import.js";
import { decodeGoboImage } from "../../../src/plugins/light/venue/gobo-image.js";

/** What a wrong file says to the person who chose it (interface review, M1, M2, M5): a sentence in their language, no library jargon. */
describe("refusals of a wrong file are said in plain words", () => {
  const message = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("expected a refusal");
  };
  const text = (s: string) => Buffer.from(s);

  it("a file that is not a QLC+ workspace (M1)", () => {
    expect(message(() => parseQxw("<other/>"))).to.equal("Ce fichier n’est pas un espace de travail QLC+ (.qxw).");
    expect(inLang("en", () => message(() => parseQxw("<other/>")))).to.equal("This file is not a QLC+ workspace (.qxw).");
  });

  it("a file that is not a zip archive (M2)", () => {
    expect(message(() => readArchive(text("not a zip at all")))).to.equal("ce fichier n'est pas une archive .lightshow (zip) lisible");
    expect(inLang("en", () => message(() => readArchive(text("not a zip at all"))))).to.equal("this file is not a readable .lightshow archive (zip)");
  });

  it("a gobo image that is neither a PNG nor an SVG says what to choose (M5)", () => {
    expect(message(() => decodeGoboImage(text("just some text")))).to.equal("Choisissez une image PNG ou SVG.");
    expect(inLang("en", () => message(() => decodeGoboImage(text("just some text"))))).to.equal("Choose a PNG or SVG image.");
  });

  it("an SVG that breaks the static rules keeps its own message", () => {
    expect(message(() => decodeGoboImage(text('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>1</script></svg>')))).to.contain("SVG statique");
  });

  it("an installation lists a show by its name, not by its folder id (M4)", () => {
    const root = mkdtempSync(join(tmpdir(), "light-inventory-"));
    mkdirSync(join(root, "shows", "essai"), { recursive: true });
    writeFileSync(join(root, "shows", "essai", "show.json"), JSON.stringify({ name: "Mon essai" }));
    const shows = inventoryInstallFiles(root).filter((item) => item.kind === "show");
    expect(shows.map((item) => item.label)).to.deep.equal(["Mon essai"]);
  });
});
