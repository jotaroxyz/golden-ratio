import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type CachedBranch = { directory: string; branch: string; signature: string };

const branches = new Map<string, CachedBranch>();

function gitDir(start: string): string | undefined {
	const path = join(start, ".git");
	try {
		if (statSync(path).isDirectory()) return path;
	} catch {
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

function headSignature(path: string): string | undefined {
	try {
		const info = statSync(path, { bigint: true });
		return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
	} catch {
		return undefined;
	}
}

function readBranch(path: string): string | undefined {
	try {
		const head = readFileSync(path, "utf8").trim();
		return head.startsWith("ref: ") ? head.slice(5).replace(/^refs\/heads\//, "") : /^[a-f\d]+$/i.test(head) ? head.slice(0, 7) : "";
	} catch {
		return undefined;
	}
}

export function gitBranch(cwd: string): string {
	const key = resolve(cwd);
	// Repository discovery is re-run on every lookup so a closer .git appearing, a parent repo
	// materializing later, or a worktree pointer disappearing invalidates the cached resolution.
	const directory = gitDir(key);
	if (!directory) {
		branches.delete(key);
		return "";
	}
	const headPath = join(directory, "HEAD");
	const signature = headSignature(headPath);
	if (!signature) {
		branches.delete(key);
		return "";
	}
	const cached = branches.get(key);
	if (cached && cached.directory === directory && cached.signature === signature) return cached.branch;
	const branch = readBranch(headPath);
	if (branch === undefined) {
		branches.delete(key);
		return "";
	}
	branches.set(key, { directory, branch, signature });
	return branch;
}
