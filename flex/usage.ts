import { readFile, stat } from "node:fs/promises";
import { atomicWriteFile } from "../fs.ts";
import { isRecord } from "../util.ts";
import { listSessionFiles, mapConcurrent, READ_CONCURRENCY, sameSessionRevision, type SessionFile, type SessionRevision } from "./sessions.ts";
import { dateKey } from "../format.ts";
import { aggregate, aggregateLight, type DetailedUsageStats, type UsageStats, type UsageSummary } from "./usage-aggregate.ts";
import { isFileRecord, parseSessionFile, toFileRecord, type FileRecord, type SessionParseCursor } from "./usage-parser.ts";

const CACHE_VERSION = 11;

type Cache = { version: typeof CACHE_VERSION; files: Record<string, FileRecord> };
type Scan = { records: Record<string, FileRecord>; sessions: number; changed: boolean; scannedAt: number; scanSeq: number };
type RunningScan = { epoch: number; promise: Promise<Scan> };
type FullSnapshot = {
	day: string;
	kind: "full";
	scan: number;
	stats: DetailedUsageStats;
};
type SummarySnapshot = {
	day: string;
	kind: "summary";
	scan: number;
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

const stampOf = (info: SessionRevision): string => `${info.mtimeMs}:${info.size}`;

const isFileRecordMap = (value: unknown): value is Record<string, FileRecord> => {
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (Object.hasOwn(value, key) && !isFileRecord(value[key])) return false;
	}
	return true;
};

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
			if (stampOf(info) === state.cacheStamp) return { files: state.memoryFiles, diskStale: false };
			const data: unknown = JSON.parse(await readFile(cachePath, "utf8"));
			if (isRecord(data) && data.version === CACHE_VERSION && isFileRecordMap(data.files)) {
				const files = { ...state.memoryFiles, ...data.files };
				if (isOwner(epoch)) {
					state.cacheStamp = stampOf(info);
					state.memoryFiles = files;
				}
				return { files, diskStale: false };
			}
		} catch {}
		if (isOwner(epoch)) state.cacheStamp = "";
		return { files: state.memoryFiles, diskStale: true };
	};

	const writeCache = async (cache: Cache, epoch: number): Promise<void> => {
		if (!isOwner(epoch)) return;
		await atomicWriteFile(cachePath, JSON.stringify(cache));
		if (isOwner(epoch)) state.cacheStamp = await stat(cachePath).then(stampOf, () => "");
	};

	const scanFiles = async (epoch: number): Promise<Scan> => {
		const scanSeq = ++state.scanSeq;
		const [cacheState, files] = await Promise.all([readCache(epoch), listSessionFiles(dirs())]);
		const previous = cacheState.files;
		const records: Record<string, FileRecord> = {};
		const toParse: SessionFile[] = [];

		for (const file of files) {
			const cached = previous[file.path];
			if (cached && sameSessionRevision(cached, file)) records[file.path] = cached;
			else toParse.push(file);
		}

		let changed = cacheState.diskStale;
		if (toParse.length) {
			const cutoff = new Date();
			const cutoff30d = dateKey(new Date(cutoff.getFullYear(), cutoff.getMonth(), cutoff.getDate() - 29));
			await mapConcurrent(toParse, READ_CONCURRENCY, async (file) => {
				const { parsed, cursor } = await parseSessionFile(file, state.cursors.get(file.path));
				const record = parsed ? toFileRecord(file, parsed, cutoff30d) : previous[file.path];
				if (record) records[file.path] = record;
				changed ||= parsed !== undefined;
				if (parsed && cursor && isOwner(epoch)) state.cursors.set(file.path, cursor);
			});
		}
		changed ||= Object.keys(previous).length !== Object.keys(records).length
			|| Object.keys(previous).some((path) => !Object.hasOwn(records, path));
		if (isOwner(epoch)) {
			const live = new Set(files.map((file) => file.path));
			for (const path of state.cursors.keys()) if (!live.has(path)) state.cursors.delete(path);
		}
		const scannedAt = Date.now();
		if (isOwner(epoch)) {
			state.memoryFiles = records;
			if (changed) await writeCache({ version: CACHE_VERSION, files: records }, epoch).catch(() => {});
			if (isOwner(epoch)) state.scannedAt = scannedAt;
		}
		return { records, sessions: files.length, changed, scannedAt, scanSeq };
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
		const candidates = kind === "full" ? [state.current] : [state.current, state.currentLight];
		const fresh = candidates.find((snapshot) => snapshot?.day === dateKey(new Date()));
		if (fresh && Date.now() - state.scannedAt < maxAge) return fresh.stats;

		const epoch = state.epoch;
		const { records, sessions, changed, scannedAt, scanSeq } = await scan();
		const day = dateKey(new Date());
		const owner = isOwner(epoch);
		const liveCandidates: (Snapshot | undefined)[] = owner ? (kind === "full" ? [state.current] : [state.current, state.currentLight]) : [];
		const sameScan = owner
			? kind === "full"
				? (state.current && state.current.day === day && state.current.scan === scanSeq && state.current.stats.sessions === sessions
					? state.current : undefined)
				: (state.currentLight && state.currentLight.kind === "summary" && state.currentLight.day === day
					&& state.currentLight.scan === scanSeq && state.currentLight.stats.sessions === sessions
					? state.currentLight : undefined)
			: undefined;
		const cached = sameScan ?? (changed ? undefined : liveCandidates.find((snapshot) => snapshot?.day === day && snapshot.stats.sessions === sessions));
		const next: Snapshot = cached
			? { ...cached, scan: scanSeq, stats: { ...cached.stats, updatedAt: scannedAt } } as Snapshot
			: kind === "full"
				? { kind, day, scan: scanSeq, stats: { ...aggregate(Object.values(records), sessions, scannedAt), updatedAt: scannedAt } }
				: { kind, day, scan: scanSeq, stats: { ...aggregateLight(Object.values(records), sessions, scannedAt), updatedAt: scannedAt } };
		if (owner) {
			Object.assign(state, { current: next.kind === "full" ? next : changed ? undefined : state.current, currentLight: next });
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
