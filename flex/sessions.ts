import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { projectKey, projectLabel } from "../paths.ts";
export { projectKey, projectLabel };
export { sessionBufferHeader, type SessionHeader } from "../session.ts";

export const READ_CONCURRENCY = 16;
export type SessionRevision = { size: number; mtimeMs: number };
export type SessionFile = SessionRevision & { path: string };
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
