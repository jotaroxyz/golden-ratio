import { readFileSync, statSync, unlinkSync } from "node:fs";
import { isAlive } from "./processes.ts";
import { atomicWriteFileSync } from "./runtime.ts";

const LOCK_STALE_MS = 60_000;
const LOCK_TOUCH_MS = 20_000;

export interface PresenceLock {
	claim(): boolean;
	release(): void;
}

export function createPresenceLock(lockPath: () => string, pid = process.pid): PresenceLock {
	let ownsLock = false;
	let lastLockTouch = 0;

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
			if (owner !== undefined && owner !== pid && isAlive(owner) && lockFresh()) {
				ownsLock = false;
				return false;
			}
			const now = Date.now();
			if (owner === pid && ownsLock && now - lastLockTouch < LOCK_TOUCH_MS) return true;
			try {
				atomicWriteFileSync(lockPath(), String(pid));
				ownsLock = true;
				lastLockTouch = now;
				return true;
			} catch {
				ownsLock = false;
				return false;
			}
		},
		release(): void {
			if (!ownsLock) return;
			ownsLock = false;
			lastLockTouch = 0;
			if (lockOwner() !== pid) return;
			try {
				unlinkSync(lockPath());
			} catch {}
		},
	};
}
