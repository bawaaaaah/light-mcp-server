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
