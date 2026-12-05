/** Authenticated image transfer for the fixture library; image bytes never reach the activity log. */
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { z } from "zod";
import type { GoboImageStore } from "../venue/gobo-image-store.js";
import { MAX_GOBO_IMAGE_BYTES } from "../venue/gobo-image.js";
import { managedGoboReference } from "../venue/gobo-reference.js";
import { ANSWERING_ORIGINS, type CommandRegistry } from "./registry.js";

export function registerGoboCommands(reg: CommandRegistry, store: GoboImageStore, sharedDirectory: string): void {
  reg.register({
    name: "library.gobo.put", title: "Ajouter une image de gobo ou de roue", titleEn: "Add gobo or wheel artwork",
    description: "Validate and store a static PNG or SVG, up to 1 MiB and 2048 pixels per side. Returns its content address and the managed relative QXF resource reference.",
    right: "show:write", origins: ANSWERING_ORIGINS, profiles: ["setup"], hints: "I", changes: ["definitions"],
    schema: z.object({ base64: z.string().min(1).max(4 * Math.ceil(MAX_GOBO_IMAGE_BYTES / 3)) }),
    eventArgs: () => ({}),
    run: ({ base64 }) => {
      const image = withDefinitionLocks([sharedDirectory], false, () => store.putBase64(base64));
      return { ...image, reference: managedGoboReference(image) };
    },
  });
  reg.register({
    name: "library.gobo.get", title: "Lire une image de gobo ou de roue", titleEn: "Read gobo or wheel artwork",
    description: "Return the validated PNG or SVG as base64 with its MIME type and dimensions, or found:false if the asset is unavailable. Accepts an asset ID and format only.",
    right: "dashboards:view", origins: ANSWERING_ORIGINS, profiles: ["setup", "design"], readOnly: true,
    schema: z.object({ id: z.string().length(64).regex(/^[a-f0-9]+$/), format: z.enum(["png", "svg"]) }),
    run: (key) => {
      const image = store.get(key);
      if (!image) return { found: false as const };
      const { bytes, ...info } = image;
      return { found: true as const, ...info, base64: bytes.toString("base64") };
    },
  });
}
