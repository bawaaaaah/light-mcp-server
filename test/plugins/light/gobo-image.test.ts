import { expect } from "chai";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { decodeGoboImage, decodeGoboImageBase64, MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "../../../src/plugins/light/venue/gobo-image.js";

const sig: Buffer = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(tag: string, data = Buffer.alloc(0)): Buffer {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(tag, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
function header(w = 1, h = 1, depth = 8, colour = 6, interlace = 0): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(w, 0); data.writeUInt32BE(h, 4);
  data[8] = depth; data[9] = colour; data[12] = interlace;
  return chunk("IHDR", data);
}
const rgba = Buffer.from([0, 255, 0, 128, 255]);
const pixels = (data = rgba) => chunk("IDAT", deflateSync(data));
const png = (...parts: Buffer[]) => Buffer.concat([sig].concat(parts, chunk("IEND")));
const svg = (body: string, attrs = 'viewBox="0 0 24 24"') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`);

describe("static gobo and wheel artwork", () => {
  it("identifies a transparent PNG by its content, verifies IDAT and drops textual metadata", () => {
    const simple = png(header(), pixels());
    const annotated = png(header(), chunk("tEXt", Buffer.from("Comment\0metadata")), pixels());
    const actual = decodeGoboImageBase64(annotated.toString("base64"));
    expect(actual).to.include({ format: "png", mime: "image/png", width: 1, height: 1, id: createHash("sha256").update(simple).digest("hex") });
    expect(actual.bytes).to.deep.equal(simple);
    expect(decodeGoboImage(actual.bytes).id).to.equal(actual.id);
    const corrupt = Buffer.from(simple);
    corrupt[corrupt.length - 1] ^= 255;
    for (const broken of [sig, corrupt, simple.subarray(0, -1), Buffer.concat([simple, Buffer.from([0])]),
      png(header(), chunk("acTL", Buffer.alloc(8)), pixels()), png(header(), chunk("IDAT", Buffer.from("not pixels"))),
      png(header(), pixels(Buffer.from([5, 0, 0, 0, 0]))), png(header(), pixels(Buffer.alloc(100_000))),
      png(header(), pixels(), chunk("tEXt"), chunk("IDAT"))]) expect(() => decodeGoboImage(broken)).to.throw();
  });

  it("handles packed palettes, transparency, filtered indices and interlaced images", () => {
    const palette = chunk("PLTE", Buffer.from([20, 40, 60, 200, 220, 240]));
    const alpha = chunk("tRNS", Buffer.from([0, 255]));
    const indexed = png(header(2, 1, 8, 3), palette, alpha, pixels(Buffer.from([1, 1, 255])));
    expect(decodeGoboImage(indexed).bytes).to.deep.equal(indexed);
    expect(decodeGoboImage(png(header(2, 1, 1, 3), palette, pixels(Buffer.from([0, 0x40])))).width).to.equal(2);
    expect(() => decodeGoboImage(png(header(2, 1, 8, 3), palette, pixels(Buffer.from([1, 1, 1]))))).to.throw();
    expect(() => decodeGoboImage(png(header(2, 1, 8, 3), pixels()))).to.throw();
    // Adam7 on 2x2 RGBA has one row in passes 1, 6 and 7 (one, one and two pixels).
    expect(decodeGoboImage(png(header(2, 2, 8, 6, 1), pixels(Buffer.alloc(5 + 5 + 9)))).height).to.equal(2);
    expect(() => decodeGoboImage(png(header(2, 2, 8, 6, 1), pixels(Buffer.alloc(18))))).to.throw();
  });

  it("accepts exact pixel limits and rejects oversized bytes, dimensions, invalid base64 or unrelated content", () => {
    const w = MAX_GOBO_IMAGE_DIMENSION;
    expect(decodeGoboImage(png(header(w, 1), pixels(Buffer.alloc(1 + 4 * w)))).width).to.equal(w);
    expect(() => decodeGoboImage(png(header(w + 1), pixels()))).to.throw();
    const image = png(header(), pixels());
    const padding = MAX_GOBO_IMAGE_BYTES - 12 - image.length;
    expect(decodeGoboImageBase64(png(header(), chunk("tEXt", Buffer.alloc(padding)), pixels()).toString("base64")).bytes).to.deep.equal(image);
    for (const input of [Buffer.from([255, 216, 255]), Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1), Buffer.from("<html></html>")]) expect(() => decodeGoboImage(input)).to.throw();
    for (const input of ["", "!!!!", image.toString("base64") + "\n", Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1).toString("base64")]) expect(() => decodeGoboImageBase64(input)).to.throw();
  });

  it("keeps static wheel motifs, local gradients, clipping, transformations and inline paint", () => {
    const input = svg(`<title>Star &amp; dots</title><defs>
      <linearGradient id="sun"><stop offset="20%" style="stop-color:#ff0;stop-opacity:0.5"/></linearGradient>
      <clipPath id="frame"><circle cx="12" cy="12" r="8"/></clipPath>
      <path id="ray" d="M 0 0 L 5 10 Z"/></defs>
      <g clip-path="url(#frame)" transform="translate(2,3)"><use href="#ray" style="fill:url(#sun);stroke:#fff"/></g>`);
    const image = decodeGoboImage(input);
    expect(image).to.include({ format: "svg", mime: "image/svg+xml", width: 24, height: 24 });
    expect(image.bytes.toString()).to.include('fill="url(#sun)"').and.to.include('clip-path="url(#frame)"').and.to.include("Star &amp; dots");
    expect(decodeGoboImage(image.bytes).id).to.equal(image.id);
    expect(decodeGoboImage(svg("", 'width="12px" viewBox="0 0 8 16"')).height).to.equal(24);
  });

  it("checks expanded reference height in both declaration orders and at the exact boundary", () => {
    const chain = (count: number, reversed: boolean) => {
      const list = ['<circle id="p0" r="1"/>'];
      for (let n = 1; n < count; n++) list.push(`<use id="p${n}" href="#p${n - 1}"/>`);
      return svg((reversed ? list.reverse() : list).join(""));
    };
    for (const reversed of [false, true]) {
      expect(decodeGoboImage(chain(63, reversed)).format).to.equal("svg");
      expect(() => decodeGoboImage(chain(64, reversed))).to.throw();
    }
  });

  it("decodes legal XML entities exactly once before checking and rendering attributes and text", () => {
    const drawing = svg('<defs><path id="r&#97;y" d="M0 0"/></defs><use href="&#35;ray"/><title>&#x2605; &amp;#35;</title>');
    const asset = decodeGoboImage(drawing);
    expect(asset.bytes.toString()).to.include('href="#ray"').and.to.include("<title>★ &amp;#35;</title>");
    expect(decodeGoboImage(asset.bytes).id).to.equal(asset.id);
    for (const invalid of ["&#0;", "&#xD800;", "&#1114112;", "&#xFFFF;", "&other;"]) {
      expect(() => decodeGoboImage(svg(`<title>${invalid}</title>`))).to.throw();
    }
    expect(() => decodeGoboImage(svg('<use href="&#101;xternal.svg"/>'))).to.throw();
  });

  it("preserves referenced CR in text and attribute whitespace across reloading the stored bytes", () => {
    const asset = decodeGoboImage(svg('<title>Line 1&#13;Line 2</title><path d="M0&#13;0 L1&#10;2 L3&#9;4"/>'));
    expect(asset.bytes.toString()).to.include("Line 1&#13;Line 2").and.to.include('d="M0&#13;0 L1&#10;2 L3&#9;4"');
    const reread = decodeGoboImage(asset.bytes);
    expect(reread.bytes).to.deep.equal(asset.bytes);
    expect(reread.id).to.equal(asset.id);
  });

  it("uses the same XML 1.0 character set for literal characters and numeric references", () => {
    for (const code of [0, 11, 0xfffe, 0xffff]) {
      expect(() => decodeGoboImage(svg(`<title>${String.fromCodePoint(code)}</title>`))).to.throw();
      expect(() => decodeGoboImage(svg(`<title>&#${code};</title>`))).to.throw();
    }
    for (const code of [9, 10, 32, 0x85, 0xd7ff, 0xe000, 0xfffd, 0x10000, 0x10ffff]) {
      const literal = decodeGoboImage(svg(`<title>A${String.fromCodePoint(code)}B</title>`));
      expect(decodeGoboImage(svg(`<title>A&#${code};B</title>`)).id).to.equal(literal.id);
    }
  });

  it("accepts static alpha/luminance masks and quoted local paint servers", () => {
    for (const kind of ["alpha", "luminance"]) {
      const drawing = svg(`<defs><mask id="m" style="mask-type:${kind}"><rect width="20" height="20"/></mask>
        <linearGradient id="sun"><stop stop-color="red"/></linearGradient></defs>
        <circle r="8" mask="url('#m')" style="fill:url(&quot;#sun&quot;)"/>`);
      const asset = decodeGoboImage(drawing);
      expect(asset.bytes.toString()).to.include(`mask-type="${kind}"`).and.to.include('mask="url(#m)"').and.to.include('fill="url(#sun)"');
      expect(decodeGoboImage(asset.bytes).id).to.equal(asset.id);
    }
    expect(() => decodeGoboImage(svg('<mask mask-type="other"/>'))).to.throw();
    expect(() => decodeGoboImage(svg(`<circle fill="url('another.svg#sun')"/>`))).to.throw();
  });

  it("keeps exact fractional viewports and converts absolute CSS units at 96 dpi for the reported size", () => {
    for (const [length, width] of [["10.25px", 11], ["0.5in", 48], ["2.54cm", 96], ["25.4mm", 96], ["18pt", 24]] as const) {
      const asset = decodeGoboImage(svg('<circle r="5"/>', `width="${length}" height="17.375" viewBox="0 0 10 20"`));
      expect(asset.width, length).to.equal(width);
      expect(asset.height).to.equal(18);
      expect(asset.bytes.toString()).to.include(`width="${length}"`).and.to.include('height="17.375"');
      expect(decodeGoboImage(asset.bytes).id).to.equal(asset.id);
    }
    const inferred = decodeGoboImage(svg("", 'viewBox="0 0 12.25 7.75"'));
    expect(inferred.bytes.toString()).to.include('width="12.25"').and.to.include('height="7.75"');
    expect(() => decodeGoboImage(svg("", 'width="22in" height="1in"'))).to.throw();
  });

  it("accepts a zlib stream spanning IDAT chunks and rejects bytes following its end", () => {
    const stream = deflateSync(rgba);
    const clean = png(header(), chunk("IDAT", stream.subarray(0, 4)), chunk("IDAT", stream.subarray(4)));
    expect(decodeGoboImage(clean).bytes).to.deep.equal(clean);
    for (const trailing of [Buffer.from([0]), deflateSync(rgba)]) {
      expect(() => decodeGoboImage(png(header(), chunk("IDAT", Buffer.concat([stream, trailing]))))).to.throw();
      expect(() => decodeGoboImage(png(header(), chunk("IDAT", stream), chunk("IDAT", trailing)))).to.throw();
    }
  });

  it("rejects active and externally sourced drawings, malformed files and recursive references", () => {
    for (const body of ["<script/>", '<image href="remote.png"/>', '<circle onload="ignored"/>', "<foreignObject/>", "<animate/>",
      '<path style="fill:url(remote.svg)"/>', '<path fill="url(other.svg#p)"/>', '<use href="data:unknown"/>', '<path xml:base="remote.svg"/>',
      '<use href="#missing"/>', '<g id="loop"><use href="#loop"/></g>', '<g id="repeat"/><g id="repeat"/>', "<path>"]) {
      expect(() => decodeGoboImage(svg(body)), body).to.throw();
    }
    const source = svg("<circle/>");
    for (const prefix of ['<?xml-stylesheet href="style.css"?>', "<!DOCTYPE svg>"]) {
      expect(() => decodeGoboImage(Buffer.concat([Buffer.from(prefix), source]))).to.throw();
    }
    for (const attrs of ['width="100%" height="2"', 'viewBox="0 0 0 2"', 'width="2049" height="10"', 'viewBox="0 0 1 1" width="1e999"']) {
      expect(() => decodeGoboImage(svg("", attrs))).to.throw();
    }
    let levels = '<path id="level0" d="M 0 0 L 1 1"/>';
    for (let i = 1; i <= 16; i++) levels += `<g id="level${i}"><use href="#level${i - 1}"/><use href="#level${i - 1}"/></g>`;
    expect(() => decodeGoboImage(svg(levels))).to.throw();
  });
});
