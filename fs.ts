import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { type FileHandle, mkdir, open, rename, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";

const ensuredDirectories = new Set<string>();
export const isCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;
export const isMissing = (error: unknown): boolean => isCode(error, "ENOENT") || isCode(error, "ENOTDIR");
const unsupportedSyncCodes = new Set(["EINVAL", "ENOTSUP", "EISDIR", "EPERM", "EACCES", "EBADF", "ENOSYS", "EROFS"]);
const isUnsupportedSync = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && unsupportedSyncCodes.has(code);
};
export const statSignature = (path: string, rethrow = false): string | undefined => {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (rethrow && !isCode(error, "ENOENT")) throw error;
    return undefined;
  }
};

async function ensureDirectory(directory: string): Promise<void> {
  if (ensuredDirectories.has(directory)) return;
  await mkdir(directory, { recursive: true });
  ensuredDirectories.add(directory);
}

function ensureDirectorySync(directory: string): void {
  if (ensuredDirectories.has(directory)) return;
  mkdirSync(directory, { recursive: true });
  ensuredDirectories.add(directory);
}

async function writeTemporary(temporary: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle;
  try {
    handle = await open(directory, "r");
  } catch (error) {
    if (!isUnsupportedSync(error)) throw error;
    return;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedSync(error)) throw error;
  } finally {
    await handle.close().catch(() => {});
  }
}

function syncDirectorySync(directory: string): void {
  let fd: number;
  try {
    fd = openSync(directory, "r");
  } catch (error) {
    if (!isUnsupportedSync(error)) throw error;
    return;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!isUnsupportedSync(error)) throw error;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

export async function atomicWriteFile(path: string, content: string | Uint8Array): Promise<void> {
  const directory = dirname(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureDirectory(directory);
      await writeTemporary(temporary, content);
      await rename(temporary, path);
      await syncDirectory(directory);
      return;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      ensuredDirectories.delete(directory);
      if (attempt === 0 && isCode(error, "ENOENT")) continue;
      throw error;
    }
  }
}

export function atomicWriteFileSync(path: string, content: string | Uint8Array): void {
  const directory = dirname(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const writeTemporarySync = (): void => {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  for (let attempt = 0; ; attempt++) {
    try {
      ensureDirectorySync(directory);
      writeTemporarySync();
      renameSync(temporary, path);
      syncDirectorySync(directory);
      return;
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      ensuredDirectories.delete(directory);
      if (attempt === 0 && isCode(error, "ENOENT")) continue;
      throw error;
    }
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

const isLinux = process.platform === "linux";

const readProcText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

// `/proc/<pid>/stat` field 22 is starttime in clock ticks since boot; parse after the parenthesized comm.
const startTicks = (pid: number): string => {
  if (!isLinux) return "-";
  const text = readProcText(`/proc/${pid}/stat`);
  const end = text?.lastIndexOf(")") ?? -1;
  if (text === undefined || end < 0) return "-";
  return text.slice(end + 1).trim().split(/\s+/)[19] ?? "-";
};

interface EnvironmentIdentity {
  readonly host: string;
  readonly boot: string;
  readonly namespace: string;
}

let localEnvironment: EnvironmentIdentity | undefined;
const environmentIdentity = (): EnvironmentIdentity => {
  if (localEnvironment !== undefined) return localEnvironment;
  const machineId = readProcText("/etc/machine-id")?.trim() || readProcText("/var/lib/dbus/machine-id")?.trim() || "";
  const host = `host-${createHash("sha256").update(`${hostname()}\0${machineId}`).digest("hex").slice(0, 24)}`;
  const boot = isLinux ? readProcText("/proc/sys/kernel/random/boot_id")?.trim().replace(/[^A-Za-z0-9._-]/g, "") || "-" : "-";
  let namespace = "-";
  if (isLinux) {
    try {
      namespace = String(statSync("/proc/self/ns/pid").ino);
    } catch {}
  }
  localEnvironment = { host, boot, namespace };
  return localEnvironment;
};

interface ParsedProcessIdentity {
  readonly host?: string;
  readonly boot: string;
  readonly namespace: string;
  readonly start: string;
}

/** Accepts both the current `host:boot:namespace:start` identity and legacy `boot:namespace:start` tokens. */
function parseProcessIdentity(identity: string): ParsedProcessIdentity | undefined {
  const parts = identity.split(":");
  if (parts.length === 4) {
    const [host, boot, namespace, start] = parts;
    if (!host || !boot || !namespace || !start) return undefined;
    return { host, boot, namespace, start };
  }
  if (parts.length === 3) {
    const [boot, namespace, start] = parts;
    if (!boot || !namespace || !start) return undefined;
    return { boot, namespace, start };
  }
  return undefined;
}

export type ProcessState = "alive" | "dead" | "unverifiable";

/**
 * Three-state liveness: local identity (host boot id, PID namespace, start ticks) is authoritative when observable;
 * a same-host prior boot is provably dead; unattributable foreign identities are `unverifiable` so callers apply a lease.
 * Platforms without start ticks cannot detect PID reuse, so a live PID is `unverifiable` and bounded by the lease.
 */
export function processState(pid: number, identity?: string): ProcessState {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  if (identity === undefined) return isAlive(pid) ? "alive" : "dead";
  const parsed = parseProcessIdentity(identity);
  if (parsed === undefined) return "dead";
  const environment = environmentIdentity();
  if ((parsed.host === undefined || parsed.host === environment.host)
    && parsed.boot === environment.boot && parsed.namespace === environment.namespace) {
    if (!isAlive(pid)) return "dead";
    if (parsed.start === "-") return "unverifiable";
    const current = startTicks(pid);
    if (current === "-") return "unverifiable";
    return current === parsed.start ? "alive" : "dead";
  }
  if (parsed.host !== undefined && parsed.host === environment.host
    && parsed.boot !== "-" && environment.boot !== "-" && parsed.boot !== environment.boot) return "dead";
  return "unverifiable";
}

let selfIdentity: string | undefined;
/** Host, boot, PID namespace, and process start identity used to distinguish processes and hosts. */
export function processIdentity(pid = process.pid): string {
  if (pid === process.pid && selfIdentity !== undefined) return selfIdentity;
  const { host, boot, namespace } = environmentIdentity();
  const identity = `${host}:${boot}:${namespace}:${startTicks(pid)}`;
  if (pid === process.pid && !identity.endsWith(":-")) selfIdentity = identity;
  return identity;
}
