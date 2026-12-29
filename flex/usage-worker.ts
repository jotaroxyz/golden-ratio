import { parentPort, workerData } from "node:worker_threads";
import { mapConcurrent } from "./sessions.ts";
import { parseUsageItem, type UsageParseItem, type UsageParseResult } from "./usage-parser.ts";

export type UsageParseJob = {
	items: readonly UsageParseItem[];
	now: number;
	day: string;
	concurrency: number;
};

const job = workerData as UsageParseJob;
const results = await mapConcurrent(job.items, job.concurrency, (item) => parseUsageItem(item, job.now, job.day));
parentPort!.postMessage(results satisfies UsageParseResult[]);
