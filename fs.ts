import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";

export async function atomicWriteFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function atomicWriteFileSync(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {}
  }
}

export function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const readProcText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

// `/proc/<pid>/stat` field 22 is starttime in clock ticks since boot; parse after the parenthesized comm.
const startTicks = (pid: number): string => {
  const text = readProcText(`/proc/${pid}/stat`);
  const end = text?.lastIndexOf(")") ?? -1;
  if (text === undefined || end < 0) return "-";
  return text.slice(end + 1).trim().split(/\s+/)[19] ?? "-";
};

let localEnvironment: { boot: string; namespace: string } | undefined;
const environmentIdentity = (): { boot: string; namespace: string } => {
  if (localEnvironment !== undefined) return localEnvironment;
  const boot = readProcText("/proc/sys/kernel/random/boot_id")?.trim().replace(/[^A-Za-z0-9._-]/g, "");
  let namespace = "-";
  try {
    namespace = String(statSync("/proc/self/ns/pid").ino);
  } catch {}
  localEnvironment = { boot: boot || `host-${encodeURIComponent(hostname())}`, namespace };
  return localEnvironment;
};

let selfIdentity: string | undefined;
/** Boot, PID namespace, and process start identity: distinguishes reused PIDs and foreign PID namespaces. */
export function processIdentity(pid = process.pid): string {
  if (pid === process.pid && selfIdentity !== undefined) return selfIdentity;
  const { boot, namespace } = environmentIdentity();
  const identity = `${boot}:${namespace}:${startTicks(pid)}`;
  if (pid === process.pid) selfIdentity = identity;
  return identity;
}

/** Whether `pid` with `identity` is still alive; foreign hosts/namespaces are treated as live when their PID cannot be checked locally. */
export function isProcessAlive(pid: number, identity?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (identity === undefined) return isAlive(pid);
  const parts = identity.split(":");
  if (parts.length !== 3) return false;
  const boot = parts[0];
  const namespace = parts[1];
  const start = parts[2];
  if (boot === undefined || namespace === undefined || start === undefined) return false;
  if (boot === "" || namespace === "" || start === "") return false;
  const environment = environmentIdentity();
  if (boot !== environment.boot || namespace !== environment.namespace) return true;
  if (!isAlive(pid)) return false;
  if (start === "-") return environment.namespace === "-";
  const current = startTicks(pid);
  return current === "-" || current === start;
}
