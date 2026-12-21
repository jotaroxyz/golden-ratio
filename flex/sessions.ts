import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve, win32 } from "node:path";

export function projectKey(directory: string): string {
	const windows = process.platform === "win32" || /^[a-z]:[\\/]|^[\\/]{2}/i.test(directory);
	const normalized = windows ? win32.normalize(directory).replaceAll("\\", "/").toLowerCase() : resolve(directory);
	return normalized.replace(/\/+$/, "") || "/";
}

export const projectLabel = (cwd: string): string => {
	const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
	return normalized.split("/").filter(Boolean).pop() || "unknown";
};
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
	const seenDirs = new Set<string>();
	const seenFiles = new Set<string>();
	const files: SessionFile[] = [];
	const pendingDirs: string[] = [];
	const addFile = (path: string, size: number, mtimeMs: number): void => {
		if (seenFiles.has(path)) return;
		seenFiles.add(path);
		files.push({ path, size, mtimeMs });
	};
	const addDirectory = (path: string): void => {
		if (seenDirs.has(path)) return;
		seenDirs.add(path);
		pendingDirs.push(path);
	};
	const resolve = async (path: string): Promise<void> => {
		try {
			const canonical = await realpath(path);
			const info = await stat(canonical);
			if (info.isDirectory()) addDirectory(canonical);
			else if (info.isFile() && canonical.endsWith(".jsonl")) addFile(canonical, info.size, info.mtimeMs);
		} catch {
			// sessions can disappear during a scan.
		}
	};
	await mapConcurrent(dirs, READ_CONCURRENCY, async (dir) => { await resolve(dir); });
	while (pendingDirs.length) {
		const current = pendingDirs.splice(0);
		const childDirs: string[] = [];
		const childFiles: string[] = [];
		const links: string[] = [];
		await mapConcurrent(current, READ_CONCURRENCY, async (dir) => {
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.isDirectory()) childDirs.push(join(dir, entry.name));
				else if (entry.isSymbolicLink()) links.push(join(dir, entry.name));
				else if (entry.isFile() && entry.name.endsWith(".jsonl")) childFiles.push(join(dir, entry.name));
			}
		});
		for (const dir of childDirs) addDirectory(dir);
		await mapConcurrent(childFiles, READ_CONCURRENCY, async (path) => {
			if (seenFiles.has(path)) return;
			try {
				const info = await stat(path);
				if (info.isFile()) addFile(path, info.size, info.mtimeMs);
			} catch {
				// sessions can disappear during a scan.
			}
		});
		await mapConcurrent(links, READ_CONCURRENCY, async (path) => { await resolve(path); });
	}
	return files.sort((a, b) => a.path.localeCompare(b.path));
}
