import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { mapConcurrent, READ_CONCURRENCY } from "./sessions.ts";
import { parseUsageItem, type UsageParseItem, type UsageParseResult } from "./usage-parser.ts";
import type { UsageParseJob } from "./usage-worker.ts";

export type UsageDispatchOptions = {
	now: number;
	day: string;
};

const WORKER_MIN_FILES = 32;
const WORKER_MIN_BYTES = 4 * 1024 * 1024;
const MAX_WORKERS = 4;
const WORKER_URL = new URL("./usage-worker.ts", import.meta.url);

type IndexedItem = { index: number; item: UsageParseItem };
type Batch = { entries: IndexedItem[]; size: number };

const balancedBatches = (items: readonly UsageParseItem[], count: number): IndexedItem[][] => {
	const batches: Batch[] = Array.from({ length: count }, () => ({ entries: [], size: 0 }));
	const first = batches[0]!;
	const ordered = items
		.map((item, index) => ({ item, index }))
		.sort((a, b) => b.item.file.size - a.item.file.size || a.index - b.index);
	for (const { item, index } of ordered) {
		let target = first;
		for (const batch of batches) if (batch.size < target.size) target = batch;
		target.entries.push({ index, item });
		target.size += item.file.size;
	}
	return batches.map((batch) => batch.entries);
};

const runWorker = async (job: UsageParseJob): Promise<UsageParseResult[]> => {
	const worker = new Worker(WORKER_URL, { execArgv: [], workerData: job });
	try {
		return await new Promise<UsageParseResult[]>((resolve, reject) => {
			worker.once("message", resolve);
			worker.on("error", reject);
			worker.on("messageerror", reject);
			worker.once("exit", (code) => {
				reject(new Error(`usage worker exited before replying (${code})`));
			});
		});
	} finally {
		await worker.terminate().catch(() => {});
	}
};

const parseLocally = (items: readonly UsageParseItem[], options: UsageDispatchOptions) =>
	mapConcurrent(items, READ_CONCURRENCY, (item) => parseUsageItem(item, options.now, options.day));

export async function parseUsageItems(
	items: readonly UsageParseItem[],
	options: UsageDispatchOptions,
): Promise<UsageParseResult[]> {
	const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
	const parallelism = availableParallelism();
	if (items.length < WORKER_MIN_FILES || totalBytes < WORKER_MIN_BYTES || parallelism < 2) {
		return parseLocally(items, options);
	}
	const workerCount = Math.min(MAX_WORKERS, parallelism, READ_CONCURRENCY);
	const batches = balancedBatches(items, workerCount);
	const concurrency = Math.floor(READ_CONCURRENCY / batches.length);
	const results = new Array<UsageParseResult>(items.length);
	const retry: IndexedItem[] = [];
	await Promise.all(batches.map(async (entries) => {
		try {
			const batchResults = await runWorker({
				items: entries.map((entry) => entry.item),
				now: options.now,
				day: options.day,
				concurrency,
			});
			for (const [index, entry] of entries.entries()) results[entry.index] = batchResults[index]!;
		} catch {
			for (const entry of entries) retry.push(entry);
		}
	}));
	if (retry.length > 0) {
		const retryResults = await parseLocally(retry.map((entry) => entry.item), options);
		for (const [index, entry] of retry.entries()) results[entry.index] = retryResults[index]!;
	}
	return results;
}
