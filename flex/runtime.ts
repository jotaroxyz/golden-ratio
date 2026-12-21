import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type Head = { branch: string; signature: string };
type CachedBranch = { kind: "none" } | ({ kind: "repo"; directory: string } & Head);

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

function readHead(directory: string): Head | undefined {
	const path = join(directory, "HEAD");
	const signature = headSignature(path);
	if (!signature) return undefined;
	const branch = readBranch(path);
	return branch === undefined ? undefined : { branch, signature };
}

function hasGitEntry(cwd: string): boolean {
	try {
		statSync(join(cwd, ".git"));
		return true;
	} catch {
		return false;
	}
}

export function gitBranch(cwd: string): string {
	const key = resolve(cwd);
	const cached = branches.get(key);
	if (cached) {
		if (cached.kind === "none") {
			if (!hasGitEntry(key)) return "";
		} else {
			const headPath = join(cached.directory, "HEAD");
			const signature = headSignature(headPath);
			if (signature === cached.signature) return cached.branch;
			if (signature) {
				const branch = readBranch(headPath);
				if (branch !== undefined) {
					cached.signature = signature;
					cached.branch = branch;
					return branch;
				}
			}
		}
		branches.delete(key);
	}
	const directory = gitDir(key);
	const head = directory ? readHead(directory) : undefined;
	if (!directory || !head) {
		branches.set(key, { kind: "none" });
		return "";
	}
	branches.set(key, { kind: "repo", directory, ...head });
	return head.branch;
}
