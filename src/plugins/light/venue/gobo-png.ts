/** Static PNGs: validate chunks, bounded inflation and scanlines before retaining pixel data,
 * transparency and colour declarations. Optional compressed text and profiles never reach the browser. */
import { crc32, inflateSync } from "node:zlib";
import { say } from "../../../core/lang.js";

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const invalid = () => new Error(say("Fichier PNG invalide ou animé.", "Invalid or animated PNG file."));

function paeth(left: number, up: number, corner: number): number {
  const p = left + up - corner;
  const a = Math.abs(p - left); const b = Math.abs(p - up); const c = Math.abs(p - corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

/** Indexed pixels may only use existing palette entries. Undo the filter in place for this row. */
function checkIndices(raw: Buffer, start: number, pitch: number, prior: number | undefined, width: number, depth: number, count: number): void {
  const filter = raw[start];
  const data = start + 1;
  for (let i = 0; i < pitch; i++) {
    const left = i ? raw[data + i - 1] : 0;
    const up = prior === undefined ? 0 : raw[prior + i];
    const corner = prior === undefined || !i ? 0 : raw[prior + i - 1];
    let prediction = 0;
    switch (filter) {
      case 1: prediction = left; break;
      case 2: prediction = up; break;
      case 3: prediction = (left + up) >> 1; break;
      case 4: prediction = paeth(left, up, corner); break;
    }
    raw[data + i] = (raw[data + i] + prediction) & 255;
  }
  const mask = (1 << depth) - 1;
  for (let x = 0; x < width; x++) {
    const bit = x * depth;
    if (((raw[data + (bit >> 3)] >> (8 - depth - (bit % 8))) & mask) >= count) throw invalid();
  }
}

function checkPixels(data: Buffer[], width: number, height: number, depth: number, colour: number, interlace: number, palette: number): void {
  const bits = depth * (channels.get(colour) ?? 0);
  const passes = (interlace ? ADAM7 : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => {
    const pixels = Math.max(0, Math.ceil((width - x) / dx));
    return { pixels, rows: pixels ? Math.max(0, Math.ceil((height - y) / dy)) : 0, pitch: Math.ceil(pixels * bits / 8) };
  });
  const expected = passes.reduce((total, p) => total + p.rows * (1 + p.pitch), 0);
  let raw: Buffer;
  try {
    const compressed = Buffer.concat(data);
    // Node's info:true returns the output and stream; @types/node currently declares only the buffer.
    const result = inflateSync(compressed, { info: true, maxOutputLength: expected }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number };
    };
    if (result.engine.bytesWritten !== compressed.length) throw invalid();
    raw = result.buffer;
  } catch {
    throw invalid();
  }
  if (raw.length !== expected) throw invalid();
  let offset = 0;
  for (const pass of passes) {
    let prior: number | undefined;
    for (let row = 0; row < pass.rows; row++) {
      if (raw[offset] > 4) throw invalid();
      if (colour === 3 && palette < 2 ** depth) checkIndices(raw, offset, pass.pitch, prior, pass.pixels, depth, palette);
      prior = offset + 1;
      offset += 1 + pass.pitch;
    }
  }
}

export function readGoboPng(input: Buffer, limit: number): { bytes: Buffer; width: number; height: number } {
  const kept: Buffer[] = [PNG_SIGNATURE];
  const data: Buffer[] = [];
  const seen = new Set<string>();
  let width = 0; let height = 0; let depth = 0; let colour = 0; let interlace = 0; let palette = 0;
  let prior = "";
  for (let offset = 8; offset + 12 <= input.length;) {
    const length = input.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > input.length) throw invalid();
    const type = input.toString("latin1", offset + 4, offset + 8);
    const chunk = input.subarray(offset + 8, end - 4);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || crc32(input.subarray(offset + 4, end - 4)) !== input.readUInt32BE(end - 4)) throw invalid();
    if (!prior && type !== "IHDR") throw invalid();
    let keep = true;
    switch (type) {
      case "IHDR": {
        if (prior || length !== 13) throw invalid();
        width = chunk.readUInt32BE(0);
        height = chunk.readUInt32BE(4);
        depth = chunk[8]; colour = chunk[9]; interlace = chunk[12];
        if (!width || width > limit || !height || height > limit) throw new Error(say(`Dimensions PNG attendues entre 1 et ${limit} pixels.`, `Expected PNG dimensions between 1 and ${limit} pixels.`));
        const depths = colour === 0 ? [1, 2, 4, 8, 16] : colour === 3 ? [1, 2, 4, 8] : [8, 16];
        if (!channels.has(colour) || !depths.includes(depth) || chunk[10] || chunk[11] || interlace > 1) throw invalid();
        break;
      }
      case "PLTE": {
        if (data.length || seen.has(type) || seen.has("tRNS") || colour === 0 || colour === 4 || !length || length % 3 || length > 768) throw invalid();
        palette = length / 3;
        if (colour === 3 && palette > 2 ** depth) throw invalid();
        break;
      }
      case "tRNS": {
        if (seen.has(type) || data.length) throw invalid();
        if (colour === 3 ? !length || length > palette : colour === 0 ? length !== 2 : colour === 2 ? length !== 6 : true) throw invalid();
        if (colour !== 3) for (let i = 0; i < length; i += 2) if (chunk.readUInt16BE(i) >= 2 ** depth) throw invalid();
        break;
      }
      case "IDAT": {
        if ((data.length && prior !== type) || (colour === 3 && !palette)) throw invalid();
        data.push(chunk);
        break;
      }
      case "IEND": {
        if (length || end !== input.length || !data.length) throw invalid();
        checkPixels(data, width, height, depth, colour, interlace, palette);
        kept.push(input.subarray(offset, end));
        return { bytes: Buffer.concat(kept), width, height };
      }
      case "sRGB":
      case "gAMA":
      case "cHRM": {
        if (seen.has(type) || seen.has("PLTE") || data.length) throw invalid();
        if (type === "sRGB" ? length !== 1 || chunk[0] > 3 : type === "gAMA" ? length !== 4 || !chunk.readUInt32BE(0) : length !== 32) throw invalid();
        break;
      }
      default: {
        if (/^[A-Z]/.test(type) || ["acTL", "fcTL", "fdAT"].includes(type)) throw invalid();
        keep = false;
      }
    }
    if (keep) kept.push(input.subarray(offset, end));
    seen.add(type);
    prior = type;
    offset = end;
  }
  throw invalid();
}
