import type { Dirent, Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";

export { projectKey, projectLabel } from "../project-path.ts";

export const READ_CONCURRENCY = 16;

export type SessionRevision = {
	size: number;
	mtimeMs: number;
	ctimeMs?: number;
	dev?: number;
	ino?: number;
};
export type SessionFile = SessionRevision & { path: string };

export const revisionOf = (info: Stats): SessionRevision => ({
	size: info.size,
	mtimeMs: info.mtimeMs,
	...(Number.isFinite(info.ctimeMs) ? { ctimeMs: info.ctimeMs } : {}),
	...(Number.isFinite(info.dev) ? { dev: info.dev } : {}),
	...(Number.isFinite(info.ino) ? { ino: info.ino } : {}),
});

export const sameSessionRevision = (a: SessionRevision, b: SessionRevision): boolean =>
	a.size === b.size
	&& a.mtimeMs === b.mtimeMs
	&& a.ctimeMs === b.ctimeMs
	&& a.dev === b.dev
	&& a.ino === b.ino;

export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, map: (item: T, index: number) => Promise<R>): Promise<R[]> {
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
	const files = new Map<string, SessionFile>();
	async function walkEntry(rawPath: string): Promise<void> {
		try {
			const canonical = await realpath(rawPath);
			const info = await stat(canonical);
			if (info.isFile()) {
				if (!basename(rawPath).endsWith(".jsonl")) return;
				files.set(canonical, { path: canonical, ...revisionOf(info) });
				return;
			}
			if (info.isDirectory()) await walkDirectory(canonical);
		} catch {
			// sessions can disappear during a scan.
		}
	}
	async function walkDirectory(canonical: string): Promise<void> {
		if (seen.has(canonical)) return;
		seen.add(canonical);
		let entries: Dirent[];
		try {
			entries = await readdir(canonical, { withFileTypes: true });
		} catch {
			return;
		}
		await mapConcurrent(entries, READ_CONCURRENCY, async (entry) => {
			const path = join(canonical, entry.name);
			if (entry.isDirectory()) {
				await walkDirectory(path);
				return;
			}
			if (entry.isFile()) {
				if (!entry.name.endsWith(".jsonl")) return;
				try {
					const info = await stat(path);
					if (info.isFile()) files.set(path, { path, ...revisionOf(info) });
				} catch {
					// sessions can disappear during a scan.
				}
				return;
			}
			await walkEntry(path);
		});
	}
	await mapConcurrent(dirs, READ_CONCURRENCY, walkEntry);
	return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
