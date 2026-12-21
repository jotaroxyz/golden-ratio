import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function gitDir(start: string): string | undefined {
	const path = join(start, ".git");
	try {
		if (statSync(path).isDirectory()) return path;
	} catch {
		// The cached location can disappear or move; re-discover once before reporting unavailable.
		const parent = dirname(start);
		return parent === start ? undefined : gitDir(parent);
	}

	try {
		const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(path, "utf8"))?.[1];
		return pointer ? resolve(start, pointer.trim()) : undefined;
	} catch {
		return undefined;
	}
}

export function gitBranch(cwd: string): string {
	const directory = gitDir(resolve(cwd));
	if (!directory) return "";
	try {
		const head = readFileSync(join(directory, "HEAD"), "utf8").trim();
		return head.startsWith("ref: ") ? head.slice(5).replace(/^refs\/heads\//, "") : /^[a-f\d]+$/i.test(head) ? head.slice(0, 7) : "";
	} catch {
		return "";
	}
}
