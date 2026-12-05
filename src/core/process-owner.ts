/** Local process identity for data writers. A Linux flock on the published marker also works
 * between containers sharing the data volume but seeing different PID namespaces. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const identity = z.object({
  platform: z.string(), pid: z.int().positive(), start: z.string().optional(),
  boot: z.string().optional(), namespace: z.string().optional(), timeNamespace: z.string().optional(), flock: z.boolean(),
});
type Identity = z.infer<typeof identity>;
const initialPidNamespace = "pid:[4026531836]"; // Linux UAPI PID_NS_INIT_INO
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const optionalRead = (read: () => string): string | undefined => {
  try { return read().trim() || undefined; } catch { return undefined; }
};

function birth(pid: number): Omit<Identity, "flock"> {
  const platform = process.platform;
  if (platform === "linux") {
    // The command name in /proc/PID/stat may contain spaces and closing parentheses.
    const dir = pid === process.pid ? "/proc/self" : `/proc/${pid}`;
    // A host-mounted procfs can number other PIDs differently from kill(2) in this namespace.
    const ownNamespace = optionalRead(() => readlinkSync("/proc/self/ns/pid"));
    const localView = ownNamespace === initialPidNamespace || (ownNamespace && optionalRead(() => readlinkSync("/proc/1/ns/pid")) === ownNamespace);
    const stat = localView || pid === process.pid ? optionalRead(() => readFileSync(`${dir}/stat`, "utf8")) : undefined;
    const start = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return { platform, pid, start, boot: optionalRead(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8")),
      namespace: optionalRead(() => readlinkSync(`${dir}/ns/pid`)), timeNamespace: optionalRead(() => readlinkSync("/proc/self/ns/time")) };
  }
  const result = platform === "win32"
    ? spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true })
    : spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return { platform, pid, start: result.status === 0 ? result.stdout.trim() || undefined : undefined };
}

let self: ReturnType<typeof birth> | undefined;

/** flock(1) uses the parent's open file description via inherited fd 3. The parent's fd keeps
 * the kernel lock after the helper exits. Exit 1 means a live holder; other errors are unknown. */
function tryFlock(fd: number): boolean | undefined {
  const result = spawnSync("flock", ["-n", "-E", "1", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  return result.status === 0 ? true : result.status === 1 ? false : undefined;
}

/** Publish only after writing the complete identity and acquiring any kernel lock. */
export function publishOwner(file: string): () => void {
  self ??= birth(process.pid);
  const staging = file + "." + randomUUID() + ".tmp";
  const fd = openSync(staging, "wx+", 0o600);
  try {
    const flock = process.platform === "linux" && tryFlock(fd) === true;
    writeFileSync(fd, JSON.stringify({ ...self, flock }));
    renameSync(staging, file);
  } catch (error) {
    closeSync(fd);
    rmSync(staging, { force: true });
    throw error;
  }
  return () => {
    // Close the handle before unlinking on Windows. Names are unique and never reused.
    closeSync(fd);
    rmSync(file, { force: true });
  };
}

/** Legacy markers did not name a PID namespace. On a single Linux host a complete, unhidden
 * host procfs can prove there is no process with this PID in any namespace. A container view,
 * restricted mount or unreadable task cannot. PID_NS_INIT_INO is defined in linux/nsfs.h. */
export function legacyLinuxPidGone(pid: number, proc = "/proc"): boolean {
  const inHost = optionalRead(() => readlinkSync(path.join(proc, "self/ns/pid"))) === initialPidNamespace;
  if (!inHost && optionalRead(() => readlinkSync(path.join(proc, "1/ns/pid"))) !== initialPidNamespace) return false;
  const mounts = optionalRead(() => readFileSync(path.join(proc, "self/mountinfo"), "utf8"));
  const entries = mounts?.split("\n").filter(line => line.split(" ")[4] === "/proc");
  if (entries?.length !== 1 || !entries[0].includes(" - proc ") || entries[0].includes("hidepid=")) return false;
  try {
    for (const name of readdirSync(proc).filter(entry => /^\d+$/.test(entry))) {
      let status: string;
      try { status = readFileSync(path.join(proc, name, "status"), "utf8"); }
      catch (error) { if (codeOf(error) === "ENOENT") continue; throw error; }
      const hierarchy = /^NStgid:[ \t]+([\d \t]+)$/m.exec(status)?.[1].trim().split(/\s+/);
      if (!hierarchy || hierarchy.includes(String(pid))) return false;
    }
    return true;
  } catch { return false; }
}

export function legacyProcessGone(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) {
    if (codeOf(error) !== "ESRCH") return false;
    return process.platform !== "linux" || legacyLinuxPidGone(pid);
  }
  return false;
}

/** Compare only comparable identities. Unknown, permission-denied, or a partial fingerprint
 * cannot establish death. A kernel-held marker is authoritative whenever it can be probed. */
export function processOwnerGone(record: Identity, local: Omit<Identity, "flock">, probePid: () => { absent: boolean; start?: string }, probeLock: () => boolean | undefined): boolean {
  if (record.platform !== local.platform) return false;
  if (record.platform === "linux") {
    if (record.flock) {
      const free = probeLock();
      if (free !== undefined) return free;
    }
    if (!record.boot || !local.boot || !record.namespace || !local.namespace) return false;
    // A volume is local to one kernel host. Without flock a different namespace (including a
    // restarted container or a shared mount from another host) is never evidence of death.
    if (record.namespace !== local.namespace) return false;
    if (record.boot !== local.boot) return true;
    if (!record.timeNamespace || record.timeNamespace !== local.timeNamespace) return probePid().absent;
  }
  const current = probePid();
  return current.absent || Boolean(record.start && current.start && record.start !== current.start);
}

/** Check the exact marker named by its owner. A clean release also makes it absent. */
export function markerGone(file: string, pid: number): boolean {
  let fd: number;
  try { fd = openSync(file, "r"); } catch (error) {
    if (codeOf(error) === "ENOENT") return true;
    throw error;
  }
  try {
    const data = readFileSync(fd, "utf8");
    if (!data) return legacyProcessGone(pid);
    const record = identity.parse(JSON.parse(data));
    if (record.pid !== pid) return false;
    self ??= birth(process.pid);
    return processOwnerGone(record, self, () => {
      try { process.kill(pid, 0); } catch (error) { return { absent: codeOf(error) === "ESRCH" }; }
      return { absent: false, start: birth(pid).start };
    }, () => tryFlock(fd));
  } finally { closeSync(fd); }
}
