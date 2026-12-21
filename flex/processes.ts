import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAlive } from "../fs.ts";
import { lockToken, ownsLock, releaseLock, tryAcquireLock } from "../lock.ts";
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

/** Flex presence ownership: one live process owns Discord presence for this instance. */
export function createPresenceLock(lockPath: () => string, pid = process.pid): PresenceLock {
	const token = lockToken(pid);
	let owns = false;

	return {
		claim(): boolean {
			const path = lockPath();
			try {
				mkdirSync(dirname(path), { recursive: true });
				owns = ownsLock(path, token) || tryAcquireLock(path, token);
				return owns;
			} catch {
				owns = false;
				return false;
			}
		},
		release(): void {
			if (!owns) return;
			owns = false;
			try {
				releaseLock(lockPath(), token);
			} catch {}
		},
	};
}
