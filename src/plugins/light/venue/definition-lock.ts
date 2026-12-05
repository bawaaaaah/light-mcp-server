/** Fail-fast interprocess exclusion for a data runtime or a definition transaction.
 * Every contender creates its own unique marker before looking for competitors. Two overlapping
 * contenders may both retry, but cannot both proceed: whoever scans second sees the first marker.
 * Cleanup never unlinks a replacement owner's marker. Only a proven abandoned marker is reaped. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { markerGone, publishOwner } from "../../../core/process-owner.js";
import { say } from "../../../core/lang.js";

export class WriterBusyError extends Error {}

const ownerPattern = /^([1-9][0-9]*)-[a-f0-9-]{36}$/;
/** Create all markers before returning ownership. A failed acquisition removes only its own markers. */
function reserve(scopes: readonly { parent: string; prefix: string }[], busy: string, instance = randomUUID()): () => void {
  const markers: (() => void)[] = [];
  const release = () => { while (markers.length) markers.pop()!(); };
  try {
    for (const { parent, prefix } of scopes) {
      mkdirSync(parent, { recursive: true });
      const name = `${prefix}${process.pid}-${instance}`;
      const own = path.join(parent, name);
      markers.push(publishOwner(own));
      for (const other of readdirSync(parent)) {
        if (other === name || !other.startsWith(prefix)) continue;
        const match = ownerPattern.exec(other.slice(prefix.length));
        if (!match) continue;
        const file = path.join(parent, other);
        if (markerGone(file, Number(match[1]))) {
          rmSync(file, { force: true });
          continue;
        }
        throw new WriterBusyError(busy);
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** A runtime owns its data root from before it reads the show until its last activity/state flush. */
export function reserveDataWriter(root: string): { marker: string; release: () => void } {
  const instance = randomUUID();
  const release = reserve([{ parent: root, prefix: ".runtime-writer-" }], say(
    "Un serveur ou une CLI hors ligne utilise ces données. Utilisez son API ou attendez son arrêt.",
    "A server or offline CLI is using these data. Use its API or wait for it to stop.",
  ), instance);
  return { marker: `.runtime-writer-${process.pid}-${instance}`, release };
}

export function withDefinitionLocks<T>(dirs: readonly string[], dryRun: boolean, run: () => Promise<T>): Promise<T>;
export function withDefinitionLocks<T>(dirs: readonly string[], dryRun: boolean, run: () => T): T;
export function withDefinitionLocks<T>(dirs: readonly string[], dryRun: boolean, run: () => T | Promise<T>): T | Promise<T> {
  if (dryRun) return run();
  const scopes = Array.from(new Set(dirs.map(dir => path.resolve(dir))), dir => ({
    parent: path.dirname(dir), prefix: `.definition-write-${createHash("sha256").update(path.basename(dir).toLowerCase()).digest("hex")}-`,
  }));
  const release = reserve(scopes, say("Une autre écriture est en cours dans la bibliothèque. Réessayez.", "Another writer is updating the library. Try again."));
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(release);
    release();
    return result;
  } catch (error) {
    release();
    throw error;
  }
}
