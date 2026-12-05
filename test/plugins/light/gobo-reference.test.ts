import { expect } from "chai";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image.js";
import { resolveGoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";

describe("QXF gobo references", () => {
  const asset: GoboImageKey = { id: "a".repeat(64), format: "svg" };
  const inventory = new Map([[asset.id, asset]]);
  const label = "../Factory/Star #1.svg";
  const links = new Map([[label, asset]]);

  it("resolves only the exact label explicitly linked by this definition", () => {
    expect(resolveGoboReference(label, links, inventory)).to.deep.equal({ status: "available", reference: label, asset });
    for (const reference of ["Star #1.svg", label.toLowerCase(), "gobos/" + asset.id + ".svg", " " + label]) {
      expect(resolveGoboReference(reference, links, inventory)).to.deep.equal({ status: "missing", reference });
    }
    expect(resolveGoboReference(label, new Map(), inventory)).to.deep.equal({ status: "missing", reference: label });
  });

  it("keeps the unresolved QXF label and its expected asset when a linked image is unavailable", () => {
    const missing = { status: "missing", reference: label, asset };
    expect(resolveGoboReference(label, links, new Map())).to.deep.equal(missing);
    const mismatch = new Map<string, GoboImageKey>([[asset.id, { id: asset.id, format: "png" }]]);
    expect(resolveGoboReference(label, links, mismatch)).to.deep.equal(missing);
  });
});
