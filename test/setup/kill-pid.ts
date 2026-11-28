import { execFileSync } from "node:child_process";

/** `process.kill` for a pid read from a file: never for 0 (the whole process group), a negative number, 1 or a non-integer. */
export function killPid(pid: number, signal: NodeJS.Signals, kill: (pid: number, signal: NodeJS.Signals) => unknown = (target, sig) => process.kill(target, sig)): boolean {

  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    kill(pid, signal);
    return true;
  } catch {
    return false; // already dead
  }
}

/** The descendants of a process, or undefined when they cannot be listed (Windows, `ps` failing). */
export function descendantsOf(root: number): number[] | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const children = new Map<number, number[]>();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 }).split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid && ppid !== undefined) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    const found: number[] = [];
    for (let queue = [root]; queue.length; ) {
      const next = queue.flatMap((pid) => children.get(pid) ?? []);
      found.push(...next);
      queue = next;
    }
    return found;
  } catch {
    return undefined;
  }
}
