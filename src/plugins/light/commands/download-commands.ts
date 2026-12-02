/**
 * Served downloads (T57, docs/specs/data-cli-sdk.md, « Téléchargements servis par le serveur »). `export.download` prepares an
 * export for its caller, through the export's own command and right, and keeps the file behind a random single-use
 * token valid 30 s. `GET /api/plugins/light/public/download/<token>` hands it to the browser once, with
 * `Content-Disposition: attachment`: a plain link can then download it (Safari on iOS shows its own download sheet),
 * without a blob URL and without ever putting a bearer token in a URL. The password of an installation export stays in
 * the command's body; the token only carries the file already made.
 */
import { readFileSync } from "node:fs";
import type { Router } from "express";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import type { OneTimeTokens } from "../../../core/one-time-tokens.js";
import { backupPath } from "./file-commands.js";
import { ANSWERING_ORIGINS, CommandError, type CommandContext, type CommandRegistry } from "./registry.js";

/** A file made at the request, waiting for its one download. */
export interface PreparedDownload {
  name: string;
  type: string;
  bytes: Uint8Array;
  /** Whether whoever asked for it still may have it (their session alive, the export's right still theirs). */
  allowed(): boolean;
}

export interface DownloadServices {
  tokens: OneTimeTokens<PreparedDownload>;
  /** How long a token answers, said back to the caller. */
  validForMs: number;
  /** Where the public route is mounted, e.g. `/api/plugins/light/public/download/`. */
  basePath: string;
  dataRoot: string;
  /** The open show as a .lightshow archive, and the name to save it under. */
  archive(withVenue: boolean): { bytes: Uint8Array; name: string };
}

export const DOWNLOAD_KINDS = ["show", "backup", "installation", "definition", "library", "midi"] as const;

const ZIP = "application/zip";
const XML = "application/xml";

/** A .qxf answer (`fixture.definition.export`, `library.get`): its bytes are base64 when they are not UTF-8. */
interface QxfAnswer { file: string; xml: string; base64?: string }
const qxfBytes = (r: QxfAnswer): Uint8Array => (r.base64 ? Buffer.from(r.base64, "base64") : Buffer.from(r.xml, "utf8"));

export function registerDownloadCommands(reg: CommandRegistry, services: DownloadServices): void {
  /** Runs an export command as the caller (its own right and origin checks), and keeps the right to check at the download. */
  const through = async <R>(name: string, args: unknown, ctx: CommandContext): Promise<{ result: R; allowed: () => boolean }> => {
    const right = reg.get(name)!.right;
    return { result: (await reg.invoke(name, args, ctx)) as R, allowed: () => ctx.can(right) };
  };
  reg.register({
    name: "export.download",
    title: "Préparer un téléchargement",
    titleEn: "Prepare a download",
    description:
      "Prepares an export (kind: show — args.venue false leaves the venue out —, backup — args.file —, installation — args.selected, args.password —, definition — the args of fixture.definition.export —, library — args.id —, midi — args.song) with the right of the export it runs, and returns url: a link that downloads the file once, within validForMs (30 s), with no Authorization header. detail holds what the export said besides the file (missing MIDI notes, corrections written or not).",
    right: "authenticated",
    origins: ANSWERING_ORIGINS,
    // nothing is changed here (export.mid's own call says it writes data/exports); readOnly also keeps the password out of the command events
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({
      kind: z.enum(DOWNLOAD_KINDS),
      args: z.record(z.string(), z.unknown()).default({}),
    }),
    run: async ({ kind, args }, ctx) => {
      let file: Omit<PreparedDownload, "allowed">;
      let allowed: () => boolean;
      let detail: Record<string, unknown> | undefined;
      if (kind === "show" || kind === "backup") {
        if (!ctx.can("show:write")) throw new CommandError("forbidden", say("droit requis : show:write", "right required: show:write"));
        allowed = () => ctx.can("show:write");
        if (kind === "show") {
          const { venue } = z.object({ venue: z.boolean().default(true) }).parse(args);
          const made = services.archive(venue);
          file = { name: made.name, type: ZIP, bytes: made.bytes };
        } else {
          const { file: name } = z.object({ file: z.string() }).parse(args);
          const full = backupPath(services.dataRoot, name);
          if (!full) throw new CommandError("failed", say("sauvegarde inconnue", "unknown backup"));
          file = { name, type: ZIP, bytes: readFileSync(full) };
        }
      } else if (kind === "installation") {
        // the binary transport: install.export hands back the bytes, not base64
        const done = await through<Uint8Array>("install.export", args, { ...ctx, binary: {} });
        ({ allowed } = done);
        file = { name: "installation.lightinstall", type: ZIP, bytes: done.result };
      } else if (kind === "midi") {
        const done = await through<{ base64: string; name: string; missing: string[] }>("export.mid", { ...args, inline: true }, ctx);
        ({ allowed } = done);
        file = { name: done.result.name, type: "audio/midi", bytes: Buffer.from(done.result.base64, "base64") };
        detail = { missing: done.result.missing };
      } else if (kind === "definition") {
        const done = await through<QxfAnswer & { corrected: boolean; applied: unknown[]; notExported: unknown[] }>("fixture.definition.export", args, ctx);
        ({ allowed } = done);
        const { corrected, applied, notExported } = done.result;
        file = { name: done.result.file, type: XML, bytes: qxfBytes(done.result) };
        detail = { corrected, applied, notExported };
      } else {
        // the exact library file, even when a sibling definition of the same model wins in the patch
        const done = await through<QxfAnswer>("library.get", args, ctx);
        ({ allowed } = done);
        file = { name: done.result.file, type: XML, bytes: qxfBytes(done.result) };
      }
      const token = services.tokens.issue({ ...file, allowed });
      // what an unused token holds is let go soon after it expires, not only at the next request
      setTimeout(() => services.tokens.sweep(), services.validForMs + 1000).unref();
      return { url: services.basePath + token, file: file.name, validForMs: services.validForMs, ...(detail ? { detail } : {}) };
    },
  });
}

/**
 * `GET <mount>/download/:token`: the prepared file once, as an attachment. Used, expired and unknown tokens get 410, a
 * caller who lost the right since (or signed out) 403; neither answer nor any log repeats the token.
 */
export function registerDownloadRoute(router: Router, tokens: OneTimeTokens<PreparedDownload>): void {
  // Express would answer HEAD with the GET handler, using the token up without a body
  router.head("/download/:token", (_req, res) => void res.status(405).set({ Allow: "GET", "Cache-Control": "no-store" }).end());
  router.get("/download/:token", (req, res) => {
    // the link is the credential: kept from caches and from the Referer of anything this answer leads to
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const file = tokens.consume(String(req.params.token));
    if (!file) {
      res.status(410).type("text/plain").send(say("Lien de téléchargement expiré, déjà utilisé ou inconnu : relancez l’export.", "Download link expired, already used or unknown: export again."));
      return;
    }
    if (!file.allowed()) {
      res.status(403).type("text/plain").send(say("Ce téléchargement n’est plus autorisé pour la session qui l’a demandé.", "This download is no longer allowed for the session that asked for it."));
      return;
    }
    // RFC 6266: filename (ASCII fallback) and filename* (UTF-8); the type is set after, attachment() guesses one from the
    // extension. attachment() keeps only a path's last part: a song titled « A / B » would be saved as « B.mid »
    res.attachment(file.name.replace(/[/\\]/g, "-"));
    res.set("Content-Type", file.type);
    res.send(Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength));
  });
}
