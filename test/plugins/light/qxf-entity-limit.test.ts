import { expect } from "chai";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import { MAX_DEFINITION_BYTES } from "../../../src/plugins/light/data/archive-fixtures.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { parseQxw } from "../../../src/plugins/light/presets/qxw-import.js";
import { decodeDefinition } from "../../../src/plugins/light/venue/definition-files.js";
import { parseQxf, qxfCapabilityResources } from "../../../src/plugins/light/venue/qxf-import.js";

/** A DOCTYPE entity of `size` characters, referenced in the places the caller writes. */
const withEntity = (size: number, model: string, rest = "", attr = "") =>
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE FixtureDefinition [<!ENTITY e "${"x".repeat(size)}">]>` +
  `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Other</Type>` +
  `<Channel Name="Red${attr}"><Capability Min="0" Max="255" Res1="#ff0000">on</Capability></Channel>${rest}</FixtureDefinition>`;
const refs = (n: number) => "&e;".repeat(n);
const tooLarge = /entity expansion|expansion d.entités/i;

describe("QXF entity expansion", () => {
  it("is bounded within one text node", () => {
    expect(() => parseQxf(withEntity(1000, refs(2000)))).to.throw(tooLarge);
  });

  it("is bounded within one attribute", () => {
    expect(() => parseQxf(withEntity(1000, "M", "", refs(2000)))).to.throw(tooLarge);
  });

  it("is bounded over the whole document, not value by value", () => {
    const channels = Array.from({ length: 300 }, (_, i) => `<Channel Name="C${i}&e;"/>`).join("");
    expect(() => parseQxf(withEntity(1000, "M", channels))).to.throw(tooLarge);
  });

  it("is bounded for the resource reading too", () => {
    expect(() => [...qxfCapabilityResources(withEntity(1000, refs(2000)))]).to.throw(tooLarge);
  });

  it("counts each document alone, on the same parser, after a refusal too", () => {
    expect(() => parseQxf(withEntity(1000, refs(2000)))).to.throw(tooLarge);
    const large = withEntity(1000, refs(60)); // about 60 000 characters of growth: two together pass the limit
    for (let i = 0; i < 4; i++) {
      expect(parseQxf(large).model).to.have.length(60_000);
      expect([...qxfCapabilityResources(large)]).to.have.length(1);
    }
  });

  it("never counts a reference that does not grow: numeric ones and the five of XML", () => {
    const model = "&#xe9;&#233;&amp;".repeat(100_000);
    expect(parseQxf(withEntity(1, model)).model).to.equal("éé&".repeat(100_000));
  });

  it("still reads every definition of the repository", () => {
    let read = 0;
    for (const folder of ["../../fixtures/", "../../../docs/fixtures/"]) {
      const dir = fileURLToPath(new URL(folder, import.meta.url));
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".qxf"))) {
        const { text } = decodeDefinition(readFileSync(join(dir, file)));
        expect(parseQxf(text).model, file).to.not.equal("");
        read++;
      }
    }
    expect(read).to.be.above(10);
  });

  it("is bounded in a QLC+ workspace too (the XML library's own limit)", () => {
    const bomb = `<!DOCTYPE Workspace [<!ENTITY e "${"x".repeat(1000)}">]><Workspace><Engine><Fixture><Name>${refs(2000)}</Name></Fixture></Engine></Workspace>`;
    expect(() => parseQxw(bomb)).to.throw(/limit exceeded/i);
  });

  describe("fixture.definition.add", () => {
    const plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: join(mkdtempSync(join(tmpdir(), "light-qxf-limit-")), "data"), midiNative: null });
    const refusal = async (args: Record<string, unknown>) => {
      try {
        await plugin.commands.invoke("fixture.definition.add", { name: "big.qxf", ...args }, systemContext());
      } catch (error) {
        return error as CommandError;
      }
      throw new Error("expected a refusal");
    };

    it("refuses a text or bytes longer than a definition may be, before reading them", async () => {
      expect((await refusal({ xml: "x".repeat(MAX_DEFINITION_BYTES + 1) })).code).to.equal("invalid");
      expect((await refusal({ base64: "A".repeat(4 * Math.ceil(MAX_DEFINITION_BYTES / 3) + 4) })).code).to.equal("invalid");
    });

    it("measures a text in bytes", async () => {
      const error = await refusal({ xml: "é".repeat(MAX_DEFINITION_BYTES / 2 + 1) });
      expect(error.code).to.equal("invalid");
      expect(error.detail).to.deep.equal({ maxBytes: MAX_DEFINITION_BYTES });
    });
  });
});
