import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { SessionFile } from "./sessions.ts";
import { parseFilesLocal } from "./usage-parser.ts";

if (!isMainThread && parentPort && Array.isArray(workerData)) {
	void parseFilesLocal(workerData as SessionFile[]).then((results) => parentPort!.postMessage(results));
}
