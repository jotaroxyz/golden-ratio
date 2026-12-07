import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isRecordOf = <T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T> =>
	isRecord(value) && Object.values(value).every(check);

export async function atomicWriteFile(path: string, content: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
}

export function atomicWriteFileSync(path: string, content: string | Uint8Array): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, content, { mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		try { rmSync(temporary, { force: true }); } catch {}
	}
}

export function gitBranch(cwd: string): string {
	let directory = resolve(cwd);
	for (;;) {
		const git = join(directory, ".git");
		let isDirectory: boolean;
		try {
			isDirectory = statSync(git).isDirectory();
		} catch {
			const parent = dirname(directory);
			if (parent === directory) return "";
			directory = parent;
			continue;
		}
		try {
			const pointer = isDirectory ? undefined : /^gitdir:\s*(.+)$/im.exec(readFileSync(git, "utf8"))?.[1];
			if (!isDirectory && !pointer) return "";
			const gitDir = pointer ? resolve(directory, pointer.trim()) : git;
			const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
			if (head.startsWith("ref: ")) return head.slice(5).replace(/^refs\/heads\//, "");
			return /^[a-f\d]+$/i.test(head) ? head.slice(0, 7) : "";
		} catch {
			return "";
		}
	}
}
