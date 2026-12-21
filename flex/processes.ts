import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAlive } from "../fs.ts";
import { lockToken, ownsLock, releaseLock, tryAcquireLock } from "../lock.ts";
import { dataDir } from "../paths.ts";
import { readCachedJsonFileSync, writeJsonFileSync } from "../storage.ts";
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

export function listProcesses(now = Date.now(), self?: ProcessInfo): ProcessInfo[] {
	const processes = new Map<number, ProcessInfo>();
	let names: string[] = [];
	try {
		names = readdirSync(processesDir());
	} catch {}
	names.filter((name) => /^\d+\.json$/.test(name)).forEach((name) => {
		const file = join(processesDir(), name);
		const info = readCachedJsonFileSync(file, isProcessInfo);
		const stale = !info || info.pid !== Number(name.slice(0, -5)) || !Number.isFinite(info.updatedAt) || now - info.updatedAt > 60_000 || !isAlive(info.pid);
		if (stale) return unlink(file);
		processes.set(info.pid, info);
	});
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

/** Flex presence ownership: one live process owns Discord presence for this instance. */
export function createPresenceLock(lockPath: () => string, pid = process.pid) {
	const token = lockToken(pid);
	let owns = false;
	return {
		claim(): boolean {
			try {
				mkdirSync(dirname(lockPath()), { recursive: true });
				return (owns = ownsLock(lockPath(), token) || tryAcquireLock(lockPath(), token));
			} catch {
				return (owns = false);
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
