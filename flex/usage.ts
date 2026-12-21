import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { atomicWriteFile } from "../fs.ts";
import { isRecord, isRecordOf } from "../util.ts";
import { listSessionFiles, sameSessionRevision, type SessionFile } from "./sessions.ts";
import { dateKey } from "../format.ts";
import { aggregate, aggregateLight, type DetailedUsageStats, type UsageStats, type UsageSummary } from "./usage-aggregate.ts";
import { isFileRecord, parseFilesLocal, toFileRecord, type FileRecord, type ParsedSession } from "./usage-parser.ts";

const CACHE_VERSION = 10;
const WORKER_MIN_FILES = 32;
const WORKER_MIN_BYTES = 48 * 1024 * 1024;
type Cache = { version: typeof CACHE_VERSION; files: Record<string, FileRecord> };
type Scan = { records: Record<string, FileRecord>; sessions: number; changed: boolean };
type Snapshot = { day: string } & (
	| { kind: "full"; stats: DetailedUsageStats }
	| { kind: "summary"; stats: UsageSummary }
);
type ParseResults = Array<{ file: SessionFile; parsed: ParsedSession | undefined }>;

export type UsageStoreOptions = {
	dirs: () => string[];
	cachePath: string;
	maxAgeMs?: number;
};

export type UsageStore = {
	get: (maxAgeMs?: number) => Promise<UsageStats>;
	getSummary: (maxAgeMs?: number) => Promise<UsageStats>;
	invalidate: () => void;
};

function workerLoaderArgs(): string[] | undefined {
	const loaderArgs: string[] = [];
	const execArgv = process.execArgv;
	for (let index = 0; index < execArgv.length; index++) {
		const arg = execArgv[index];
		if (arg === "--import" || arg === "--loader" || arg === "--require" || arg === "-r") {
			const value = execArgv[index + 1];
			if (value !== undefined) {
				loaderArgs.push(arg, value);
				index++;
			}
		} else if (arg?.startsWith("--import=") || arg?.startsWith("--require=")) {
			loaderArgs.push(arg);
		}
	}
	if (loaderArgs.length) return loaderArgs;
	const candidates = [import.meta.url, ...(process.argv[1] ? [pathToFileURL(process.argv[1]).href] : [])];
	for (const parent of candidates) {
		const require = createRequire(parent);
		try {
			return ["--import", pathToFileURL(require.resolve("tsx")).href];
		} catch {}
		try {
			const pkg = require.resolve("jiti/package.json");
			return ["--no-deprecation", "--import", pathToFileURL(join(dirname(pkg), "lib/jiti-register.mjs")).href];
		} catch {}
	}
	return undefined;
}

async function parseFilesInWorkers(files: readonly SessionFile[]): Promise<ParseResults> {
	const count = Math.min(4, Math.max(1, availableParallelism()), Math.ceil(files.length / 8));
	const loaderArgs = workerLoaderArgs();
	if (count <= 1 || !loaderArgs) return parseFilesLocal(files);
	const buckets: SessionFile[][] = Array.from({ length: count }, () => []);
	[...files].sort((a, b) => b.size - a.size).forEach((file, index) => (buckets[index % count] ??= []).push(file));
	const workerUrl = new URL("./usage-worker.ts", import.meta.url);
	const workers: Worker[] = [];
	try {
		const chunks = await Promise.all(
			buckets.map(
				(bucket) =>
					new Promise<ParseResults>((resolve, reject) => {
						const worker = new Worker(workerUrl, { execArgv: loaderArgs, workerData: bucket });
						workers.push(worker);
						worker.once("message", (message: unknown) => {
							if (isRecord(message) && message.ok === true && Array.isArray(message.results)) {
								resolve(message.results as ParseResults);
							} else {
								reject(new Error(isRecord(message) && typeof message.error === "string" ? message.error : "usage worker returned an invalid result"));
							}
						});
						worker.once("error", reject);
						worker.once("exit", (code) => reject(new Error(`usage worker exited with code ${code}`)));
					}),
			),
		);
		return chunks.flat();
	} catch (error) {
		await Promise.allSettled(workers.map((worker) => worker.terminate()));
		throw error;
	}
}

export function createUsageStore({ dirs, cachePath, maxAgeMs = 5000 }: UsageStoreOptions): UsageStore {
	let current: Extract<Snapshot, { kind: "full" }> | undefined;
	let currentLight: Snapshot | undefined;
	let running: Promise<Scan> | undefined;
	let scannedAt = 0;
	let cacheStamp = "";
	let memoryFiles: Record<string, FileRecord> = {};

	const readCache = async (): Promise<{ files: Record<string, FileRecord>; diskStale: boolean }> => {
		try {
			const info = await stat(cachePath);
			const stamp = `${info.mtimeMs}:${info.size}`;
			if (stamp === cacheStamp) return { files: memoryFiles, diskStale: false };
			const data: unknown = JSON.parse(await readFile(cachePath, "utf8"));
			if (isRecord(data) && data.version === CACHE_VERSION && isRecordOf(data.files, isFileRecord)) {
				cacheStamp = stamp;
				memoryFiles = { ...memoryFiles, ...data.files };
				return { files: memoryFiles, diskStale: false };
			}
		} catch {}
		cacheStamp = "";
		return { files: memoryFiles, diskStale: true };
	};

	const writeCache = async (cache: Cache) => {
		await atomicWriteFile(cachePath, JSON.stringify(cache));
		try {
			const info = await stat(cachePath);
			cacheStamp = `${info.mtimeMs}:${info.size}`;
		} catch {
			cacheStamp = "";
		}
	};

	const scanFiles = async (): Promise<Scan> => {
		const [cacheState, files] = await Promise.all([readCache(), listSessionFiles(dirs())]);
		const previous = cacheState.files;
		const records: Record<string, FileRecord> = {};
		const toParse: SessionFile[] = [];

		for (const file of files) {
			const cached = previous[file.path];
			if (cached && sameSessionRevision(cached, file)) {
				records[file.path] = cached;
			} else {
				toParse.push(file);
			}
		}

		let changed = cacheState.diskStale;
		if (toParse.length) {
			const cutoff = new Date();
			cutoff.setDate(cutoff.getDate() - 29);
			const cutoff30d = dateKey(cutoff);
			const totalBytes = toParse.reduce((sum, file) => sum + file.size, 0);
			const parsedList =
				toParse.length >= WORKER_MIN_FILES && totalBytes >= WORKER_MIN_BYTES
					? await parseFilesInWorkers(toParse).catch(() => parseFilesLocal(toParse))
					: await parseFilesLocal(toParse);
			for (const { file, parsed } of parsedList) {
				if (parsed) {
					records[file.path] = toFileRecord(file, parsed, cutoff30d);
					changed = true;
				} else {
					const cached = previous[file.path];
					if (cached) records[file.path] = cached;
				}
			}
		}

		changed ||= Object.keys(previous).length !== Object.keys(records).length
			|| Object.keys(previous).some((path) => !Object.hasOwn(records, path));
		memoryFiles = records;
		if (changed) await writeCache({ version: CACHE_VERSION, files: records }).catch(() => {});

		scannedAt = Date.now();
		return { records, sessions: files.length, changed };
	};

	const ensureScan = () => {
		running ??= scanFiles().finally(() => {
			running = undefined;
		});
		return running;
	};

	const read = async (kind: "full" | "summary", maxAge = maxAgeMs): Promise<UsageStats> => {
		const candidates = () => kind === "full" ? [current] : [current, currentLight];
		const today = dateKey(new Date());
		const fresh = candidates().find((snapshot) => snapshot?.day === today);
		if (fresh && Date.now() - scannedAt < maxAge) return fresh.stats;
		const { records, sessions, changed } = await ensureScan();
		const day = dateKey(new Date());
		const cached = changed ? undefined : candidates().find((snapshot) => snapshot?.day === day && snapshot.stats.sessions === sessions);
		const next: Snapshot = cached ?? (kind === "full"
			? { kind, day, stats: aggregate(Object.values(records), sessions, scannedAt) }
			: { kind, day, stats: aggregateLight(Object.values(records), sessions, scannedAt) });
		next.stats = { ...next.stats, updatedAt: scannedAt };
		if (next.kind === "full") current = next;
		else if (changed) current = undefined;
		currentLight = next;
		return next.stats;
	};

	return {
		get: (maxAge) => read("full", maxAge),
		getSummary: (maxAge) => read("summary", maxAge),
		invalidate: () => {
			current = undefined;
			currentLight = undefined;
			scannedAt = 0;
			cacheStamp = "";
			memoryFiles = {};
		},
	};
}
