/** Content-addressed, static artwork for QXF wheel slots and gobos. Persist and serve only the
 * returned bytes with their matching MIME type. QXF references themselves are independent of asset availability. */
import { createHash } from "node:crypto";
import { say } from "../../../core/lang.js";
import { PNG_SIGNATURE, readGoboPng } from "./gobo-png.js";
import { readGoboSvg } from "./gobo-svg.js";

import { MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "./gobo-limits.js";
export { MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "./gobo-limits.js";
type ImageType = { format: "png"; mime: "image/png" } | { format: "svg"; mime: "image/svg+xml" };
export type GoboImageInfo = ImageType & { id: string; width: number; height: number };
export type GoboImageKey = Pick<GoboImageInfo, "id" | "format">;
export type GoboImage = GoboImageInfo & { bytes: Buffer };

const tooLarge = () => new Error(say("L’image dépasse 1 Mio.", "The image exceeds 1 MiB."));
export function decodeGoboImage(input: Uint8Array): GoboImage {
  if (input.byteLength > MAX_GOBO_IMAGE_BYTES) throw tooLarge();
  const raw = Buffer.from(input);
  const png = raw.subarray(0, 8).equals(PNG_SIGNATURE);
  // neither a PNG nor anything that looks like an SVG (a text file, a photo): said as the help says it, not as an SVG rule broken
  if (!png && !raw.includes("<svg")) throw new Error(say("Choisissez une image PNG ou SVG.", "Choose a PNG or SVG image."));
  const type: ImageType = png ? { format: "png", mime: "image/png" } : { format: "svg", mime: "image/svg+xml" };
  const image = png ? readGoboPng(raw, MAX_GOBO_IMAGE_DIMENSION) : readGoboSvg(raw, MAX_GOBO_IMAGE_DIMENSION);
  if (image.bytes.length > MAX_GOBO_IMAGE_BYTES) throw tooLarge();
  return { ...type, ...image, id: createHash("sha256").update(image.bytes).digest("hex") };
}

export function decodeGoboImageBase64(value: string): GoboImage {
  if (value.length > 4 * Math.ceil(MAX_GOBO_IMAGE_BYTES / 3) || Buffer.byteLength(value, "base64") > MAX_GOBO_IMAGE_BYTES) throw tooLarge();
  const decoded = Buffer.from(value, "base64");
  if (!value || decoded.toString("base64") !== value) throw new Error(say("Image base64 invalide.", "Invalid base64 image."));
  return decodeGoboImage(decoded);
}
