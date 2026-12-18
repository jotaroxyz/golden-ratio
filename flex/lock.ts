import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isAlive } from "../fs.ts";

const LOCK_STALE_MS = 60_000;

export interface PresenceLock {
	claim(): boolean;
	release(): void;
}

export function createPresenceLock(lockPath: () => string, pid = process.pid): PresenceLock {
	let ownsLock = false;

	const lockFresh = (): boolean => {
		try {
			return Date.now() - statSync(lockPath()).mtimeMs < LOCK_STALE_MS;
		} catch {
			return false;
		}
	};

	const lockOwner = (): number | undefined => {
		try {
			const parsed = Number(readFileSync(lockPath(), "utf8").trim());
			return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
		} catch {
			return undefined;
		}
	};

	return {
		claim(): boolean {
			const owner = lockOwner();
			if (owner === pid) {
				// Refreshing our own lock doubles as the liveness heartbeat other windows check.
				try { writeFileSync(lockPath(), String(pid), { mode: 0o600 }); } catch {}
				ownsLock = true;
				return true;
			}
			if (owner !== undefined && isAlive(owner) && lockFresh()) {
				ownsLock = false;
				return false;
			}
			if (owner !== undefined) {
				try { unlinkSync(lockPath()); } catch {}
			}
			const path = lockPath();
			try {
				mkdirSync(dirname(path), { recursive: true });
				// Exclusive create is the claim; two processes cannot both win.
				writeFileSync(path, String(pid), { flag: "wx", mode: 0o600 });
			} catch {
				ownsLock = false;
				return false;
			}
			if (lockOwner() !== pid) {
				ownsLock = false;
				return false;
			}
			ownsLock = true;
			return true;
		},
		release(): void {
			if (!ownsLock) return;
			ownsLock = false;
			if (lockOwner() !== pid) return;
			try {
				unlinkSync(lockPath());
			} catch {}
		},
	};
}
