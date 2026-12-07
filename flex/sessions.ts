import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./runtime.ts";

export const READ_CONCURRENCY = 16;
export type SessionRevision = { size: number; mtimeMs: number };
export type SessionFile = SessionRevision & { path: string };
export type SessionHeader = {
	type: "session";
	id?: string;
	version?: number;
	cwd?: string;
	timestamp?: string;
	parentSession?: string;
};

export const sameSessionRevision = (a: SessionRevision, b: SessionRevision): boolean =>
	a.size === b.size && a.mtimeMs === b.mtimeMs;

export async function mapConcurrent<T, R>(
	items: readonly T[], concurrency: number, map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	const pending = items.entries();
	const count = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
	await Promise.all(Array.from({ length: Math.min(items.length, count) }, async () => {
		for (const [index, item] of pending) results[index] = await map(item, index);
	}));
	return results;
}

export async function listSessionFiles(dirs: readonly string[]): Promise<SessionFile[]> {
	const seen = new Set<string>();
	const files: SessionFile[] = [];
	let pending = [...dirs];
	while (pending.length) {
		const children = await mapConcurrent(pending, READ_CONCURRENCY, async (path): Promise<string[]> => {
			try {
				const canonical = await realpath(path);
				if (seen.has(canonical)) return [];
				seen.add(canonical);
				const info = await stat(canonical);
				if (info.isDirectory()) {
					return (await readdir(canonical)).map((name) => join(canonical, name));
				}
				if (info.isFile() && canonical.endsWith(".jsonl")) {
					files.push({ path: canonical, size: info.size, mtimeMs: info.mtimeMs });
				}
			} catch {
				// sessions can disappear during a scan.
			}
			return [];
		});
		pending = children.flat();
	}
	return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function sessionBufferHeader(buf: Buffer): { header?: SessionHeader; entriesStart: number; forkedAt?: number } {
	let start = 0;
	while (start < buf.length) {
		const newline = buf.indexOf(0x0a, start);
		const end = newline < 0 ? buf.length : newline;
		const line = buf.subarray(start, end).toString("utf8").replace(/^\uFEFF/, "").trim();
		start = end + 1;
		if (!line) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (!isRecord(value) || value.type !== "session") break;
			const header: SessionHeader = {
				type: "session",
				id: typeof value.id === "string" ? value.id : undefined,
				version: typeof value.version === "number" ? value.version : undefined,
				cwd: typeof value.cwd === "string" ? value.cwd : undefined,
				timestamp: typeof value.timestamp === "string" ? value.timestamp : undefined,
				parentSession: typeof value.parentSession === "string" ? value.parentSession : undefined,
			};
			const time = header.parentSession ? Date.parse(header.timestamp ?? "") : Number.NaN;
			return { header, entriesStart: Math.min(start, buf.length), ...(Number.isFinite(time) ? { forkedAt: time } : {}) };
		} catch {
			break;
		}
	}
	return { entriesStart: 0 };
}

export function projectKey(cwd: string): string {
	const path = cwd.replace(/\\/g, "/").replace(/\/+$/, "") || (cwd.startsWith("/") ? "/" : "");
	return /^[a-z]:/i.test(path) || path.startsWith("//") ? path.toLowerCase() : path;
}

export const projectLabel = (cwd: string): string =>
	cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || "unknown";
