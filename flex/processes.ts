import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAlive } from "../fs.ts";
import { dataDir } from "../paths.ts";
import { readCachedJsonFileSync, writeJsonFileSync } from "../storage.ts";
import { isRecord } from "../util.ts";
export { isAlive };

export type PresenceState = "off" | "connecting" | "connected" | "error";
export type SessionSource = "latest" | "longest";
export interface ProcessInfo {
	pid: number;
	sessionId: string;
	sessionName: string;
	model: string;
	provider: string;
	project: string;
	cwd: string;
	branch: string;
	thinking: string;
	contextPercent: number | null;
	sessionTokens: number;
	sessionCost: number;
	lastActivity: number;
	startedAt: number;
	updatedAt: number;
	streaming?: boolean;
	presence: PresenceState;
	presenceError: string;
}

const PROCESS_STRING_KEYS = ["sessionId", "sessionName", "model", "provider", "project", "cwd", "branch", "thinking", "presenceError"] as const;
const PROCESS_NUMBER_KEYS = ["pid", "sessionTokens", "sessionCost", "lastActivity", "startedAt", "updatedAt"] as const;

const isProcessInfo = (value: unknown): value is ProcessInfo =>
	isRecord(value)
	&& PROCESS_STRING_KEYS
		.every((key) => typeof value[key] === "string")
	&& PROCESS_NUMBER_KEYS
		.every((key) => typeof value[key] === "number")
	&& (value.contextPercent === null || typeof value.contextPercent === "number")
	&& (value.streaming === undefined || typeof value.streaming === "boolean")
	&& (value.presence === "off" || value.presence === "connecting" || value.presence === "connected" || value.presence === "error");

export const flexStateDir = (): string => join(dataDir(), "flex");
export const usageCachePath = (): string => join(flexStateDir(), "usage-cache.json");
export const presenceLockPath = (): string => join(flexStateDir(), "presence.pid");
export const processesDir = (): string => join(flexStateDir(), "processes");

const directory = processesDir;
const snapshotPath = (pid: number) => join(directory(), `${pid}.json`);

export function publish(info: ProcessInfo): void {
	writeJsonFileSync(snapshotPath(info.pid), { ...info, updatedAt: Date.now() });
}

export function removeProcess(pid = process.pid): void {
	try { unlinkSync(snapshotPath(pid)); } catch {}
}

export function listProcesses(now = Date.now(), self?: ProcessInfo): ProcessInfo[] {
	const processes = new Map<number, ProcessInfo>();
	let names: string[];
	try { names = readdirSync(directory()); } catch { names = []; }
	for (const name of names) {
		if (!/^\d+\.json$/.test(name)) continue;
		const file = join(directory(), name);
		const info = readCachedJsonFileSync(file, isProcessInfo);
		if (!info || info.pid !== Number(name.slice(0, -5)) || !Number.isFinite(info.updatedAt)
			|| now - info.updatedAt > 60_000 || !isAlive(info.pid)) {
			try { unlinkSync(file); } catch {}
			continue;
		}
		processes.set(info.pid, info);
	}
	if (self) processes.set(self.pid, self);
	return [...processes.values()];
}

export function selectProcess(processes: ProcessInfo[], source: SessionSource): ProcessInfo | undefined {
	const value = (info: ProcessInfo) => source === "longest" ? info.sessionTokens : info.lastActivity;
	return processes.reduce<ProcessInfo | undefined>((chosen, info) =>
		!chosen || value(info) > value(chosen) || (value(info) === value(chosen) && info.pid > chosen.pid) ? info : chosen, undefined);
}

export interface PresenceLock {
	claim(): boolean;
	release(): void;
}

const PRESENCE_LOCK_STALE_MS = 60_000;
const tempSibling = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;

const lockPid = (path: string): number | undefined => {
	try {
		const parsed = Number(readFileSync(path, "utf8").trim());
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
	} catch {
		return undefined;
	}
};

const lockFresh = (path: string, staleMs: number): boolean => {
	try {
		return Date.now() - statSync(path).mtimeMs < staleMs;
	} catch {
		return false;
	}
};

const lockExists = (path: string): boolean => {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
};

// Create the complete lock file first, then link it into place so a contender never sees a
// half-written lock. link() fails with EEXIST when another file already holds the path.
const createExclusiveSync = (path: string, content: string): boolean => {
	const temp = tempSibling(path);
	try {
		writeFileSync(temp, content, { mode: 0o600 });
		linkSync(temp, path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		try { unlinkSync(temp); } catch {}
	}
};

// Move a stale/corrupt lock out of the way atomically, then verify it was still the stale file.
// If another process replaced it first, restore the fresh lock without clobbering it.
const reclaimSync = (path: string, isStale: (temp: string) => boolean): boolean => {
	const temp = tempSibling(path);
	try {
		renameSync(path, temp);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (!isStale(temp)) {
		try { linkSync(temp, path); } catch {}
		try { unlinkSync(temp); } catch {}
		return false;
	}
	try { unlinkSync(temp); } catch {}
	return true;
};

/** Flex presence ownership: one live process owns Discord presence and refreshes the lock as a heartbeat. */
export function createPresenceLock(lockPath: () => string, pid = process.pid): PresenceLock {
	let ownsLock = false;
	const presenceStale = (path: string): boolean => {
		const owner = lockPid(path);
		return owner === undefined || !isAlive(owner) || !lockFresh(path, PRESENCE_LOCK_STALE_MS);
	};

	return {
		claim(): boolean {
			const path = lockPath();
			const settle = (owned: boolean): boolean => {
				ownsLock = owned;
				return owned;
			};
			try {
				mkdirSync(dirname(path), { recursive: true });
			} catch {
				return settle(false);
			}
			for (let attempt = 0; attempt < 4; attempt++) {
				const owner = lockPid(path);
				if (owner === pid) {
					// Refreshing our own lock doubles as the liveness heartbeat other windows check.
					try { writeFileSync(path, String(pid), { mode: 0o600 }); } catch {}
					return settle(true);
				}
				if (owner !== undefined && isAlive(owner) && lockFresh(path, PRESENCE_LOCK_STALE_MS)) {
					return settle(false);
				}
				if (lockExists(path)) {
					// Empty, corrupt, dead-owner, and stale locks all self-heal here.
					if (!reclaimSync(path, presenceStale)) return settle(false);
					continue;
				}
				try {
					if (createExclusiveSync(path, String(pid))) return settle(lockPid(path) === pid);
				} catch {
					return settle(false);
				}
			}
			return settle(false);
		},
		release(): void {
			if (!ownsLock) return;
			ownsLock = false;
			const path = lockPath();
			if (lockPid(path) !== pid) return;
			const temp = tempSibling(path);
			try {
				renameSync(path, temp);
			} catch {
				return;
			}
			if (lockPid(temp) !== pid) {
				try { linkSync(temp, path); } catch {}
				try { unlinkSync(temp); } catch {}
				return;
			}
			try { unlinkSync(temp); } catch {}
		},
	};
}
