import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAlive } from "../fs.ts";
import { lockToken, ownsLock, releaseLock, tryAcquireLock } from "../lock.ts";
import { dataDir } from "../paths.ts";
import { writeJsonFileSync } from "../storage.ts";
import { isRecord } from "../util.ts";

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

const STRING_KEYS = ["sessionId", "sessionName", "model", "provider", "project", "cwd", "branch", "thinking", "presenceError"] as const;
const NUMBER_KEYS = ["pid", "sessionTokens", "sessionCost", "lastActivity", "startedAt", "updatedAt"] as const;
const STATES: readonly PresenceState[] = ["off", "connecting", "connected", "error"];
const isProcessInfo = (value: unknown): value is ProcessInfo => isRecord(value)
	&& STRING_KEYS.every((key) => typeof value[key] === "string")
	&& NUMBER_KEYS.every((key) => typeof value[key] === "number")
	&& (value.contextPercent === null || typeof value.contextPercent === "number")
	&& (value.streaming === undefined || typeof value.streaming === "boolean")
	&& STATES.some((state) => state === value.presence);

export const presenceLockPath = (): string => join(dataDir(), "flex", "presence.pid");
const processesDir = (): string => join(dataDir(), "flex", "processes");
const snapshotPath = (pid: number): string => join(processesDir(), `${pid}.json`);
const unlink = (file: string): void => {
	try {
		unlinkSync(file);
	} catch {}
};

export function publish(info: ProcessInfo): void {
	writeJsonFileSync(snapshotPath(info.pid), { ...info, updatedAt: Date.now() });
}

export const removeProcess = (pid = process.pid): void => unlink(snapshotPath(pid));

type SnapshotStamp = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint };

type CachedSnapshot = { info: ProcessInfo | undefined; stamp: SnapshotStamp };

const snapshotCache = new Map<string, CachedSnapshot>();

const sameStamp = (stats: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }, stamp: SnapshotStamp): boolean =>
	stats.dev === stamp.dev && stats.ino === stamp.ino && stats.size === stamp.size && stats.mtimeNs === stamp.mtimeNs;

function readSnapshot(file: string): CachedSnapshot | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const stats = fstatSync(fd, { bigint: true });
		const text = readFileSync(fd, "utf8");
		let info: ProcessInfo | undefined;
		try {
			const value: unknown = JSON.parse(text);
			if (isProcessInfo(value)) info = value;
		} catch {}
		return { info, stamp: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs } };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) try { closeSync(fd); } catch {}
	}
}

function discardSnapshot(file: string, stamp: SnapshotStamp): void {
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		renameSync(file, temporary);
	} catch {
		return;
	}
	let moved: { dev: bigint; ino: bigint } | undefined;
	try {
		const stats = statSync(temporary, { bigint: true });
		moved = { dev: stats.dev, ino: stats.ino };
	} catch {}
	if (!moved || moved.dev !== stamp.dev || moved.ino !== stamp.ino) {
		try { linkSync(temporary, file); } catch {}
	}
	unlink(temporary);
}

export function listProcesses(now = Date.now(), self?: ProcessInfo): ProcessInfo[] {
	const processes = new Map<number, ProcessInfo>();
	const dir = processesDir();
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {}
	const seen = new Set<string>();
	for (const name of names) {
		if (!/^\d+\.json$/.test(name)) continue;
		const file = join(dir, name);
		seen.add(file);
		let snapshot = snapshotCache.get(file);
		if (snapshot) {
			try {
				const stats = statSync(file, { bigint: true });
				if (!sameStamp(stats, snapshot.stamp)) snapshot = undefined;
			} catch {
				snapshot = undefined;
			}
		}
		if (!snapshot) {
			snapshot = readSnapshot(file);
			if (snapshot) snapshotCache.set(file, snapshot);
			else snapshotCache.delete(file);
		}
		if (!snapshot) continue;
		if (!snapshot.info) {
			discardSnapshot(file, snapshot.stamp);
			snapshotCache.delete(file);
			continue;
		}
		const { info } = snapshot;
		const stale = info.pid !== Number(name.slice(0, -5)) || !Number.isFinite(info.updatedAt) || now - info.updatedAt > 60_000 || !isAlive(info.pid);
		if (stale) {
			discardSnapshot(file, snapshot.stamp);
			snapshotCache.delete(file);
			continue;
		}
		processes.set(info.pid, info);
	}
	for (const path of snapshotCache.keys()) if (!seen.has(path)) snapshotCache.delete(path);
	if (self) processes.set(self.pid, self);
	return [...processes.values()];
}

export function selectProcess(processes: ProcessInfo[], source: SessionSource): ProcessInfo | undefined {
	const value = (info: ProcessInfo): number => source === "longest" ? info.sessionTokens : info.lastActivity;
	return processes.reduce<ProcessInfo | undefined>(
		(chosen, info) => !chosen || value(info) > value(chosen) || (value(info) === value(chosen) && info.pid > chosen.pid) ? info : chosen,
		undefined,
	);
}

const lockStamp = (path: string): string | undefined => {
	try {
		const stats = statSync(path, { bigint: true });
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
	} catch {
		return undefined;
	}
};

/** Flex presence ownership: one live process owns Discord presence for this instance. */
export function createPresenceLock(lockPath: () => string, pid = process.pid) {
	const token = lockToken(pid);
	let owns = false;
	let stamp: string | undefined;
	let preparedDir: string | undefined;
	return {
		claim(): boolean {
			try {
				const path = lockPath();
				const dir = dirname(path);
				if (preparedDir !== dir) {
					mkdirSync(dir, { recursive: true });
					preparedDir = dir;
				}
				if (owns && stamp !== undefined && lockStamp(path) === stamp) return true;
				if (ownsLock(path, token)) {
					owns = true;
					stamp = lockStamp(path);
					return true;
				}
				owns = tryAcquireLock(path, token);
				stamp = owns ? lockStamp(path) : undefined;
				return owns;
			} catch {
				owns = false;
				stamp = undefined;
				preparedDir = undefined;
				return false;
			}
		},
		release(): void {
			if (!owns) return;
			owns = false;
			stamp = undefined;
			try {
				releaseLock(lockPath(), token);
			} catch {}
		},
	};
}
