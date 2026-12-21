import { readFile, stat } from "node:fs/promises";
import { atomicWriteFile } from "../fs.ts";
import { isRecord, isRecordOf } from "../util.ts";
import { listSessionFiles, sameSessionRevision, type SessionFile, type SessionRevision } from "./sessions.ts";
import { dateKey } from "../format.ts";
import { aggregate, aggregateLight, type DetailedUsageStats, type UsageStats, type UsageSummary } from "./usage-aggregate.ts";
import { isFileRecord, parseFilesLocal, toFileRecord, type FileRecord } from "./usage-parser.ts";

const CACHE_VERSION = 10;

type Cache = { version: typeof CACHE_VERSION; files: Record<string, FileRecord> };
type Scan = { records: Record<string, FileRecord>; sessions: number; changed: boolean };
type FullSnapshot = {
	day: string;
	kind: "full";
	stats: DetailedUsageStats;
};
type SummarySnapshot = {
	day: string;
	kind: "summary";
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

export function createUsageStore({ dirs, cachePath, maxAgeMs = 5000 }: UsageStoreOptions) {
	const state = {
		current: undefined as FullSnapshot | undefined,
		currentLight: undefined as Snapshot | undefined,
		running: undefined as Promise<Scan> | undefined,
		scannedAt: 0,
		cacheStamp: "",
		memoryFiles: {} as Record<string, FileRecord>,
	};

	const readCache = async (): Promise<CacheRead> => {
		try {
			const info = await stat(cachePath);
			if (stampOf(info) === state.cacheStamp) return { files: state.memoryFiles, diskStale: false };
			const data: unknown = JSON.parse(await readFile(cachePath, "utf8"));
			if (isRecord(data) && data.version === CACHE_VERSION && isRecordOf(data.files, isFileRecord)) {
				state.cacheStamp = stampOf(info);
				state.memoryFiles = { ...state.memoryFiles, ...data.files };
				return { files: state.memoryFiles, diskStale: false };
			}
		} catch {}
		state.cacheStamp = "";
		return { files: state.memoryFiles, diskStale: true };
	};

	const writeCache = async (cache: Cache): Promise<void> => {
		await atomicWriteFile(cachePath, JSON.stringify(cache));
		state.cacheStamp = await stat(cachePath).then(stampOf, () => "");
	};

	const scanFiles = async (): Promise<Scan> => {
		const [cacheState, files] = await Promise.all([readCache(), listSessionFiles(dirs())]);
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
			for (const { file, parsed } of await parseFilesLocal(toParse)) {
				const record = parsed ? toFileRecord(file, parsed, cutoff30d) : previous[file.path];
				if (record) records[file.path] = record;
				changed ||= parsed !== undefined;
			}
		}
		changed ||= Object.keys(previous).length !== Object.keys(records).length
			|| Object.keys(previous).some((path) => !Object.hasOwn(records, path));
		state.memoryFiles = records;
		if (changed) await writeCache({ version: CACHE_VERSION, files: records }).catch(() => {});

		state.scannedAt = Date.now();
		return { records, sessions: files.length, changed };
	};

	const scan = (): Promise<Scan> =>
		(state.running ??= scanFiles().finally(() => void (state.running = undefined)));

	const read = async (kind: "full" | "summary", maxAge = maxAgeMs): Promise<UsageStats> => {
		const candidates = kind === "full" ? [state.current] : [state.current, state.currentLight];
		const fresh = candidates.find((snapshot) => snapshot?.day === dateKey(new Date()));
		if (fresh && Date.now() - state.scannedAt < maxAge) return fresh.stats;

		const { records, sessions, changed } = await scan();
		const day = dateKey(new Date());
		const cached = changed ? undefined : candidates.find((snapshot) => snapshot?.day === day && snapshot.stats.sessions === sessions);
		const next: Snapshot = cached
			? { ...cached, stats: { ...cached.stats, updatedAt: state.scannedAt } } as Snapshot
			: kind === "full"
				? { kind, day, stats: { ...aggregate(Object.values(records), sessions, state.scannedAt), updatedAt: state.scannedAt } }
				: { kind, day, stats: { ...aggregateLight(Object.values(records), sessions, state.scannedAt), updatedAt: state.scannedAt } };
		Object.assign(state, { current: next.kind === "full" ? next : changed ? undefined : state.current, currentLight: next });

		return next.stats;
	};

	return {
		get: (maxAge?: number) => read("full", maxAge),
		getSummary: (maxAge?: number) => read("summary", maxAge),
		invalidate: () => {
			Object.assign(state, {
				current: undefined,
				currentLight: undefined,
				scannedAt: 0,
				cacheStamp: "",
				memoryFiles: {},
			});
		},
	};
}

export type UsageStore = ReturnType<typeof createUsageStore>;
