import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { atomicWriteFile } from "../fs.ts";
import { isRecord } from "../util.ts";
import { listSessionFiles, sameSessionRevision, type SessionFile, type SessionRevision } from "./sessions.ts";
import { dateKey } from "../format.ts";
import { aggregate, aggregateLight, type DetailedUsageStats, type UsageStats, type UsageSummary } from "./usage-aggregate.ts";
import { isFileRecord, type FileRecord, type SessionParseCursor, type UsageParseItem } from "./usage-parser.ts";
import { parseUsageItems } from "./usage-dispatch.ts";
import { isMeaningfulSession } from "./session-stats.ts";

const CACHE_VERSION = 12;

type Cache = { version: typeof CACHE_VERSION; files: Record<string, FileRecord> };
type Scan = { records: Record<string, FileRecord>; sessions: number; changed: boolean; scannedAt: number; scanSeq: number; fingerprint: string };
type RunningScan = { epoch: number; promise: Promise<Scan> };
type FullSnapshot = {
	day: string;
	zone: string;
	kind: "full";
	scan: number;
	fingerprint: string;
	stats: DetailedUsageStats;
};
type SummarySnapshot = {
	day: string;
	zone: string;
	kind: "summary";
	scan: number;
	fingerprint: string;
	stats: UsageSummary;
};
type Snapshot = FullSnapshot | SummarySnapshot;
type CacheRead = {
	files: Record<string, FileRecord>;
	diskStale: boolean;
};

export type UsageStoreOptions = {
	dirs: () => string[];
	cachePath: string;
	maxAgeMs?: number;
};

const stampOf = (info: SessionRevision): string =>
	`${info.dev ?? ""}:${info.ino ?? ""}:${info.ctimeMs ?? ""}:${info.mtimeMs}:${info.size}`;

const isFileRecordMap = (value: unknown): value is Record<string, FileRecord> => {
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (Object.hasOwn(value, key) && !isFileRecord(value[key])) return false;
	}
	return true;
};

const revisionAtLeast = (candidate: SessionRevision, existing: SessionRevision): boolean => {
	if (candidate.mtimeMs !== existing.mtimeMs) return candidate.mtimeMs > existing.mtimeMs;
	if (candidate.ctimeMs !== undefined && existing.ctimeMs !== undefined && candidate.ctimeMs !== existing.ctimeMs) return candidate.ctimeMs > existing.ctimeMs;
	return candidate.size > existing.size;
};

const isUnderRoot = (path: string, root: string): boolean =>
	path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

const isUnderAnyRoot = (path: string, roots: readonly string[]): boolean =>
	roots.some((root) => isUnderRoot(path, root));

const canonicalRootsOf = async (dirs: readonly string[]): Promise<string[]> => {
	const roots = new Set<string>();
	await Promise.all(dirs.map(async (dir) => {
		let root = resolve(dir);
		try {
			root = await realpath(dir);
		} catch {}
		roots.add(root);
	}));
	return [...roots];
};

const zoneKeyOf = (now: Date): string => `${dateKey(now)}|${-now.getTimezoneOffset()}`;

const fingerprintOf = (records: Record<string, FileRecord>): string =>
	Object.keys(records).sort().map((path) => {
		const record = records[path];
		if (!record) return path;
		return `${path}\0${record.dev ?? ""}\0${record.ino ?? ""}\0${record.ctimeMs ?? ""}\0${record.mtimeMs}\0${record.size}`;
	}).join("\n");

export function createUsageStore({ dirs, cachePath, maxAgeMs = 5000 }: UsageStoreOptions) {
	const state = {
		current: undefined as FullSnapshot | undefined,
		currentLight: undefined as Snapshot | undefined,
		running: undefined as RunningScan | undefined,
		scannedAt: 0,
		cacheStamp: "",
		memoryFiles: {} as Record<string, FileRecord>,
		cursors: new Map<string, SessionParseCursor>(),
		epoch: 0,
		scanSeq: 0,
	};

	const isOwner = (epoch: number): boolean => epoch === state.epoch;

	const readCache = async (epoch: number): Promise<CacheRead> => {
		try {
			const info = await stat(cachePath);
			const stamp = stampOf(info);
			if (stamp === state.cacheStamp) return { files: state.memoryFiles, diskStale: false };
			const data: unknown = JSON.parse(await readFile(cachePath, "utf8"));
			if (isRecord(data) && data.version === CACHE_VERSION && isFileRecordMap(data.files)) {
				const files = { ...data.files };
				if (isOwner(epoch)) {
					state.cacheStamp = stamp;
					state.memoryFiles = files;
				}
				return { files, diskStale: false };
			}
		} catch {}
		if (isOwner(epoch)) state.cacheStamp = "";
		return { files: state.memoryFiles, diskStale: true };
	};

	const writeCache = async (cache: Cache, epoch: number, scanRoots: readonly string[]): Promise<void> => {
		if (!isOwner(epoch)) return;
		let output = cache;
		try {
			const existing: unknown = JSON.parse(await readFile(cachePath, "utf8"));
			if (isRecord(existing) && existing.version === CACHE_VERSION && isFileRecordMap(existing.files)) {
				const files = { ...cache.files };
				for (const [path, remote] of Object.entries(existing.files)) {
					const local = files[path];
					if (local) {
						if (revisionAtLeast(remote, local)) files[path] = remote;
					} else if (!isUnderAnyRoot(path, scanRoots)) {
						files[path] = remote;
					}
				}
				output = { ...cache, files };
			}
		} catch {}
		if (!isOwner(epoch)) return;
		await atomicWriteFile(cachePath, JSON.stringify(output));
		if (isOwner(epoch)) {
			state.memoryFiles = output.files;
			state.cacheStamp = await stat(cachePath).then(stampOf, () => "");
		}
	};

	const scanFiles = async (epoch: number): Promise<Scan> => {
		const scanSeq = ++state.scanSeq;
		const scanRoots = await canonicalRootsOf(dirs());
		const [cacheState, files] = await Promise.all([readCache(epoch), listSessionFiles(scanRoots)]);
		const scanNow = Date.now();
		const scanDay = dateKey(new Date(scanNow));
		const previous = cacheState.files;
		const records: Record<string, FileRecord> = {};
		const toParse: SessionFile[] = [];

		for (const file of files) {
			const cached = previous[file.path];
			if (cached && cached.localDay === scanDay && sameSessionRevision(cached, file)) records[file.path] = cached;
			else toParse.push(file);
		}

		let changed = cacheState.diskStale;
		if (toParse.length) {
			const jobs: UsageParseItem[] = toParse.map((file) => {
				const cursor = state.cursors.get(file.path);
				return cursor ? { file, cursor } : { file };
			});
			const results = await parseUsageItems(jobs, { now: scanNow, day: scanDay });
			const owner = isOwner(epoch);
			for (const [index, file] of toParse.entries()) {
				const result = results[index]!;
				const record = result.record ?? previous[file.path];
				if (record) records[file.path] = record;
				changed ||= result.record !== undefined;
				if (owner && result.cursor) state.cursors.set(file.path, result.cursor);
			}
		}
		const cacheRecords: Record<string, FileRecord> = {};
		for (const [path, record] of Object.entries(previous)) {
			if (Object.hasOwn(records, path)) continue;
			if (isUnderAnyRoot(path, scanRoots)) continue;
			cacheRecords[path] = record;
		}
		for (const [path, record] of Object.entries(records)) cacheRecords[path] = record;
		const previousPaths = Object.keys(previous);
		const cachePaths = Object.keys(cacheRecords);
		changed ||= previousPaths.length !== cachePaths.length
			|| previousPaths.some((path) => !Object.hasOwn(cacheRecords, path));
		if (isOwner(epoch)) {
			const live = new Set(files.map((file) => file.path));
			for (const path of state.cursors.keys()) if (!live.has(path)) state.cursors.delete(path);
		}
		const scannedAt = Date.now();
		if (isOwner(epoch)) {
			state.memoryFiles = cacheRecords;
			if (changed) await writeCache({ version: CACHE_VERSION, files: cacheRecords }, epoch, scanRoots).catch(() => {});
			if (isOwner(epoch)) state.scannedAt = scannedAt;
		}
		const sessions = Object.values(records).filter((record) => !record.empty && isMeaningfulSession(record.session)).length;
		return { records, sessions, changed, scannedAt, scanSeq, fingerprint: fingerprintOf(records) };
	};

	const scan = (): Promise<Scan> => {
		const epoch = state.epoch;
		if (state.running?.epoch === epoch) return state.running.promise;
		const promise = scanFiles(epoch).finally(() => {
			if (state.running?.epoch === epoch) state.running = undefined;
		});
		state.running = { epoch, promise };
		return promise;
	};

	const read = async (kind: "full" | "summary", maxAge = maxAgeMs): Promise<UsageStats> => {
		const now = () => new Date();
		const candidates = kind === "full" ? [state.current] : [state.current, state.currentLight];
		const fresh = candidates.find((snapshot) => snapshot?.zone === zoneKeyOf(now()));
		if (fresh && Date.now() - state.scannedAt < maxAge) return fresh.stats;

		const epoch = state.epoch;
		const { records, sessions, scannedAt, scanSeq, fingerprint } = await scan();
		const current = now();
		const day = dateKey(current);
		const zone = zoneKeyOf(current);
		const owner = isOwner(epoch);
		const matches = (snapshot: Snapshot | undefined): snapshot is Snapshot =>
			snapshot !== undefined
			&& snapshot.zone === zone
			&& snapshot.fingerprint === fingerprint
			&& snapshot.stats.sessions === sessions;
		const cached = owner
			? kind === "full"
				? (matches(state.current) ? state.current : undefined)
				: (matches(state.current) ? state.current : matches(state.currentLight) ? state.currentLight : undefined)
			: undefined;
		let next: Snapshot;
		if (cached) {
			next = cached.scan === scanSeq
				? cached
				: { ...cached, scan: scanSeq, stats: { ...cached.stats, updatedAt: scannedAt } } as Snapshot;
		} else if (kind === "full") {
			const stats: DetailedUsageStats = { ...aggregate(Object.values(records), sessions, scannedAt), updatedAt: scannedAt };
			next = { kind, day, zone, scan: scanSeq, fingerprint, stats };
		} else {
			const stats: UsageSummary = { ...aggregateLight(Object.values(records), sessions, scannedAt), updatedAt: scannedAt };
			next = { kind, day, zone, scan: scanSeq, fingerprint, stats };
		}
		if (owner) {
			if (kind === "full" || next.kind === "full") {
				state.current = (next.kind === "full" ? next : state.current);
				state.currentLight = next;
			} else {
				if (state.current && !matches(state.current)) state.current = undefined;
				state.currentLight = state.current ?? next;
			}
		}
		return next.stats;
	};

	return {
		get: (maxAge?: number) => read("full", maxAge),
		getSummary: (maxAge?: number) => read("summary", maxAge),
		invalidate: () => {
			state.epoch++;
			Object.assign(state, {
				current: undefined,
				currentLight: undefined,
				running: undefined,
				scannedAt: 0,
				cacheStamp: "",
				memoryFiles: {},
				cursors: new Map<string, SessionParseCursor>(),
			});
		},
	};
}

export type UsageStore = ReturnType<typeof createUsageStore>;
