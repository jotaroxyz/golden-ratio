import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

export { projectKey, projectLabel } from "../paths.ts";

export const READ_CONCURRENCY = 16;

export type SessionRevision = { size: number; mtimeMs: number };
export type SessionFile = SessionRevision & { path: string };

export const sameSessionRevision = (a: SessionRevision, b: SessionRevision): boolean =>
	a.size === b.size && a.mtimeMs === b.mtimeMs;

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
	const walk = async (rawPath: string): Promise<void> => {
		try {
			const canonical = await realpath(rawPath);
			const info = await stat(canonical);
			if (info.isFile()) {
				if (canonical.endsWith(".jsonl")) files.set(canonical, { path: canonical, size: info.size, mtimeMs: info.mtimeMs });
				return;
			}
			if (!info.isDirectory() || seen.has(canonical)) return;
			seen.add(canonical);
			const entries = await readdir(canonical, { withFileTypes: true });
			await mapConcurrent(
				entries.filter((entry) => !entry.isFile() || entry.name.endsWith(".jsonl")).map((entry) => join(canonical, entry.name)),
				READ_CONCURRENCY,
				walk,
			);
		} catch {
			// sessions can disappear during a scan.
		}
	};
	await mapConcurrent(dirs, READ_CONCURRENCY, walk);
	return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
