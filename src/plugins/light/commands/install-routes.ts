import express, { type Request, type Response, type Router } from "express";
import { CommandError } from "./registry.js";
import { OWN_EXTENSION_TYPE } from "./download-commands.js";
import { HttpError } from "../../../core/http-errors.js";
import { say } from "../../../core/lang.js";
import { decodeInstallUpload, INSTALL_UPLOAD_TYPE } from "../data/install-wire.js";

/** The binary adapter reuses the same commands as the CLI, MCP and ordinary JSON endpoint. */
export function registerInstallRoutes(router: Router, allowed: (request: Request) => boolean, invoke: (request: Request, name: string, args: unknown, binary: { upload?: Uint8Array }) => Promise<unknown>): void {
  const guard: express.RequestHandler = (req, _res, next) => allowed(req) ? next() : next(new HttpError(403, say("droit requis : auth:admin", "right required: auth:admin")));
  const failure = (res: Response, error: unknown) => res.status(error instanceof CommandError && error.code === "forbidden" ? 403 : 400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
  router.post("/install/export", guard, async (req, res) => {
    try {
      const result = await invoke(req, "install.export", req.body, {}) as Uint8Array;
      res.set({ "Content-Type": OWN_EXTENSION_TYPE, "Content-Disposition": 'attachment; filename="installation.lightinstall"', "Cache-Control": "no-store" }).send(Buffer.from(result.buffer, result.byteOffset, result.byteLength));
    } catch (error) { failure(res, error); }
  });
  for (const name of ["preview", "apply"]) {
    router.post("/install/" + name, guard, express.raw({ type: () => true, limit: "280mb" }), async (req, res) => {
      try {
        if (!Buffer.isBuffer(req.body)) throw new Error(say("Archive binaire attendue", "Expected binary archive"));
        const { options, bytes } = req.is(INSTALL_UPLOAD_TYPE) ? decodeInstallUpload(req.body) : {
          options: JSON.parse(decodeURIComponent(req.get("x-light-install-options") ?? "{}")) as Record<string, unknown>, bytes: req.body,
        };
        if (req.get("x-light-install-password")) options.password = decodeURIComponent(req.get("x-light-install-password")!);
        const result = await invoke(req, "install." + name, { ...options, archive: "(binary upload)" }, { upload: bytes });
        res.set("Cache-Control", "no-store").json({ ok: true, result });
      } catch (error) { failure(res, error); }
    });
  }
}
