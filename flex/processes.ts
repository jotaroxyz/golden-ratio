import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { atomicWriteFileSync, isRecord } from "./runtime.ts";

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

const isProcessInfo = (value: unknown): value is ProcessInfo =>
	isRecord(value)
	&& ["sessionId", "sessionName", "model", "provider", "project", "cwd", "branch", "thinking", "presenceError"]
		.every((key) => typeof value[key] === "string")
	&& ["pid", "sessionTokens", "sessionCost", "lastActivity", "startedAt", "updatedAt"]
		.every((key) => typeof value[key] === "number")
	&& (value.contextPercent === null || typeof value.contextPercent === "number")
	&& (value.streaming === undefined || typeof value.streaming === "boolean")
	&& (value.presence === "off" || value.presence === "connecting" || value.presence === "connected" || value.presence === "error");

const directory = () => join(getAgentDir(), "flex", "processes");
const snapshotPath = (pid: number) => join(directory(), `${pid}.json`);

export function isAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function publish(info: ProcessInfo): void {
	atomicWriteFileSync(snapshotPath(info.pid), JSON.stringify({ ...info, updatedAt: Date.now() }));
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
		try {
			const info: unknown = JSON.parse(readFileSync(join(directory(), name), "utf8"));
			if (!isProcessInfo(info) || info.pid !== Number(name.slice(0, -5)) || !Number.isFinite(info.updatedAt)
				|| now - info.updatedAt > 60_000 || !isAlive(info.pid)) {
				unlinkSync(join(directory(), name));
				continue;
			}
			processes.set(info.pid, info);
		} catch {}
	}
	if (self) processes.set(self.pid, self);
	return [...processes.values()];
}

export function selectProcess(processes: ProcessInfo[], source: SessionSource): ProcessInfo | undefined {
	const value = (info: ProcessInfo) => source === "longest" ? info.sessionTokens : info.lastActivity;
	return processes.reduce<ProcessInfo | undefined>((chosen, info) =>
		!chosen || value(info) > value(chosen) || (value(info) === value(chosen) && info.pid > chosen.pid) ? info : chosen, undefined);
}
