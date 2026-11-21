import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { legacyProcessGone, markerGone } from "./process-owner.js";
import { localBaseUrl, type Listen } from "./env.js";

const schema = z.object({
  marker: z.string().regex(/^\.runtime-writer-[1-9][0-9]*-[a-f0-9-]{36}$/).optional(),
  instance: z.uuid(), pid: z.int().positive(), host: z.string().refine((host) => isIP(host) !== 0), port: z.int().min(1).max(65535),
});
const listenerFile = (root: string): string => path.join(root, "machine", "http-listener.json");

function readListener(root: string): z.infer<typeof schema> | undefined {
  try {
    return schema.parse(JSON.parse(readFileSync(listenerFile(root), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/** A gateway already bound to a port keeps serving there until shutdown, even after a settings import. */
export function publishListener(root: string, bound: Listen, marker: string): () => void {
  const file = listenerFile(root);
  const record = schema.parse({ ...bound, marker, instance: randomUUID(), pid: process.pid });
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + record.instance;
  try {
    writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  return () => { if (readListener(root)?.instance === record.instance) rmSync(file, { force: true }); };
}

/** Ignore stale records left by a server that crashed. Connection failures for a living writer must not trigger an offline import. */
export function activeListenerUrl(root: string): string | undefined {
  const record = readListener(root);
  if (!record) return;
  if (record.marker ? markerGone(path.join(root, record.marker), record.pid) : legacyProcessGone(record.pid)) return;
  return localBaseUrl(record);
}
