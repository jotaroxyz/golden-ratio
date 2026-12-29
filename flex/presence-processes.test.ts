import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { required, tempTracker } from "../tests/support.ts";
import { DEFAULT_PRESENCE } from "./config.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { listProcesses, publish, type ProcessInfo } from "./processes.ts";
import { gitBranch } from "./runtime.ts";

const tmp = tempTracker("flex-");

const encodeFrame = (op: number, payload: unknown): Buffer => {
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	const head = Buffer.alloc(8);
	head.writeInt32LE(op, 0);
	head.writeInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
};

const parseFrames = (buffer: Buffer): { frames: { op: number; data: unknown }[]; rest: Buffer } => {
	const frames: { op: number; data: unknown }[] = [];
	let offset = 0;
	while (buffer.length - offset >= 8) {
		const op = buffer.readInt32LE(offset);
		const length = buffer.readInt32LE(offset + 4);
		if (length < 0 || buffer.length - offset - 8 < length) break;
		frames.push({ op, data: JSON.parse(buffer.subarray(offset + 8, offset + 8 + length).toString("utf8")) as unknown });
		offset += 8 + length;
	}
	return { frames, rest: buffer.subarray(offset) };
};

const handleFrames = (socket: Socket, handle: (op: number, data: Record<string, unknown>) => void): void => {
	let buffer: Buffer = Buffer.alloc(0);
	socket.on("data", (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		const parsed = parseFrames(buffer);
		buffer = parsed.rest;
		for (const frame of parsed.frames) {
			if (frame.data !== null && typeof frame.data === "object" && !Array.isArray(frame.data)) handle(frame.op, frame.data as Record<string, unknown>);
		}
	});
};

interface FakeIpc {
	path: string;
	connections: number;
	sockets: Set<Socket>;
	close(): Promise<void>;
}

async function startIpc(dir: string, index: number, onConnection: (socket: Socket) => void): Promise<FakeIpc> {
	const path = join(dir, `discord-ipc-${index}`);
	const sockets = new Set<Socket>();
	let connections = 0;
	const server = createServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		onConnection(socket);
	});
	const fake: FakeIpc = {
		path,
		get connections() {
			return connections;
		},
		sockets,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => resolve());
	});
	return fake;
}

async function withPipeDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await tmp();
	const keys = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] as const;
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	for (const key of keys) process.env[key] = dir;
	try {
		await run(dir);
	} finally {
		for (const key of keys) {
			const value = previous[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function presenceHarness() {
	const waiters: { state: string; resolve: () => void; timer: NodeJS.Timeout }[] = [];
	function onChange(): void {
		for (let index = waiters.length - 1; index >= 0; index--) {
			const waiter = waiters[index];
			if (!waiter || presence.state !== waiter.state) continue;
			waiters.splice(index, 1);
			clearTimeout(waiter.timer);
			waiter.resolve();
		}
	}
	const presence = new DiscordPresence(onChange);
	const waitFor = (state: string, timeout = 6000): Promise<void> => {
		if (presence.state === state) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const waiter = {
				state,
				resolve,
				timer: setTimeout(() => {
					const index = waiters.indexOf(waiter);
					if (index >= 0) waiters.splice(index, 1);
					reject(new Error(`timed out waiting for ${state}; state=${presence.state} error=${presence.error ?? ""}`));
				}, timeout),
			};
			waiters.push(waiter);
		});
	};
	return { presence, waitFor };
}

const waitUntil = async (condition: () => boolean, timeout: number): Promise<void> => {
	const deadline = Date.now() + timeout;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("rendered activity URLs and asset keys stay within Discord field caps", () => {
	const long = "a".repeat(1000);
	const key = "k".repeat(600);
	const activity = buildActivity(
		{
			...DEFAULT_PRESENCE,
			details: "{{long}}",
			state: "{{long}}",
			largeImage: "{{key}}",
			smallImage: "{{key}}",
			largeText: "{{long}}",
			smallText: "{{long}}",
			buttons: [
				{ label: "{{long}}", url: "https://example.com/{{long}}" },
				{ label: "second", url: "https://example.com/{{key}}" },
			],
		},
		{ long, key },
		0,
	);
	assert.equal(activity.details?.length, 128);
	assert.equal(activity.state?.length, 128);
	const assets = required(activity.assets);
	assert.equal(assets.large_image, "k".repeat(256));
	assert.equal(assets.small_image, "k".repeat(256));
	assert.equal(assets.large_text?.length, 128);
	assert.equal(assets.small_text?.length, 128);
	const first = required(activity.buttons?.[0]);
	const second = required(activity.buttons?.[1]);
	assert.equal(first.label.length, 32);
	assert.equal(first.url.length, 512);
	assert.ok(first.url.startsWith("https://example.com/"));
	assert.equal(second.url.length, 512);
	assert.ok(second.url.startsWith("https://example.com/"));

	const rejected = buildActivity(
		{ ...DEFAULT_PRESENCE, buttons: [{ label: "bad", url: "{{target}}" }, { label: "space", url: "https://example.com/{{gap}}" }] },
		{ target: "javascript:alert(1)", gap: "a b" },
		0,
	);
	assert.equal(rejected.buttons, undefined);
});

test("handshake transport close continues scanning later pipes", async () => {
	await withPipeDir(async (dir) => {
		const dead = await startIpc(dir, 0, (socket) => {
			handleFrames(socket, () => socket.destroy());
		});
		const alive = await startIpc(dir, 1, (socket) => {
			handleFrames(socket, (op) => {
				if (op === 0) socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
			});
		});
		const { presence, waitFor } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitFor("connected", 2000);
			assert.equal(alive.connections, 1);
		} finally {
			presence.stop();
			await dead.close();
			await alive.close();
		}
	});
});

test("handshake timeout continues scanning later pipes", { timeout: 12000 }, async () => {
	await withPipeDir(async (dir) => {
		const stalled = await startIpc(dir, 0, () => {});
		const alive = await startIpc(dir, 1, (socket) => {
			handleFrames(socket, (op) => {
				if (op === 0) socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
			});
		});
		const { presence, waitFor } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitFor("connected", 8000);
			assert.equal(alive.connections, 1);
		} finally {
			presence.stop();
			await stalled.close();
			await alive.close();
		}
	});
});

test("explicit protocol rejection stays fatal instead of trying later pipes", async () => {
	await withPipeDir(async (dir) => {
		const rejecting = await startIpc(dir, 0, (socket) => {
			handleFrames(socket, (op) => {
				if (op === 0) socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "ERROR", data: { message: "Invalid Client ID" } }));
			});
		});
		const alive = await startIpc(dir, 1, (socket) => {
			handleFrames(socket, (op) => {
				if (op === 0) socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
			});
		});
		const { presence, waitFor } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitFor("error", 2000);
			assert.equal(presence.error, "Invalid Client ID");
			await delay(100);
			assert.equal(alive.connections, 0);
		} finally {
			presence.stop();
			await rejecting.close();
			await alive.close();
		}
	});
});

test("a connected IPC socket answers PING with an echoing PONG", async () => {
	await withPipeDir(async (dir) => {
		const pongs: { op: number; data: unknown }[] = [];
		let resolvePong!: () => void;
		const gotPong = new Promise<void>((resolve) => { resolvePong = resolve; });
		const server = await startIpc(dir, 0, (socket) => {
			handleFrames(socket, (op, data) => {
				if (op === 0) socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
				if (op === 4) {
					pongs.push({ op, data });
					resolvePong();
				}
			});
		});
		const { presence, waitFor } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitFor("connected", 2000);
			const payload = { nonce: "ping-1", nested: { value: 7 } };
			required([...server.sockets][0]).write(encodeFrame(3, payload));
			await Promise.race([
				gotPong,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for PONG")), 2000)),
			]);
			assert.deepEqual(required(pongs[0]), { op: 4, data: payload });
		} finally {
			presence.stop();
			await server.close();
		}
	});
});

test("premature closes keep increasing reconnect backoff even after protocol traffic", { timeout: 15000 }, async () => {
	await withPipeDir(async (dir) => {
		const times: number[] = [];
		const server = await startIpc(dir, 0, (socket) => {
			handleFrames(socket, (op) => {
				if (op !== 0) return;
				times.push(Date.now());
				socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
				setTimeout(() => {
					if (socket.destroyed) return;
					socket.write(encodeFrame(1, { cmd: "SET_ACTIVITY", nonce: "ack" }));
					setTimeout(() => socket.destroy(), 10);
				}, 10);
			});
		});
		const { presence } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitUntil(() => times.length >= 2, 5000);
			const gap = required(times[1]) - required(times[0]);
			assert.ok(gap >= 1800, `first retry came too early: ${gap}ms`);
			await delay(3000);
			assert.equal(times.length, 2, `premature closes reset backoff; extra reconnects: ${times.slice(2).length}`);
		} finally {
			presence.stop();
			await server.close();
		}
	});
});

test("frames coalesced after READY are dispatched and an ERROR response surfaces", async () => {
	await withPipeDir(async (dir) => {
		let connections = 0;
		const server = await startIpc(dir, 0, (socket) => {
			connections++;
			handleFrames(socket, (op, data) => {
				if (op === 0) {
					if (connections === 1) {
						socket.write(Buffer.concat([
							encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }),
							encodeFrame(2, {}),
						]));
					} else {
						socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
					}
				} else if (op === 1 && typeof data.nonce === "string") {
					socket.write(encodeFrame(1, {
						cmd: "SET_ACTIVITY",
						evt: "ERROR",
						nonce: data.nonce,
						data: { code: 4000, message: "invalid activity" },
					}));
				}
			});
		});
		const { presence, waitFor } = presenceHarness();
		try {
			presence.start("123456789012345678");
			await waitUntil(() => connections >= 2, 5000);
			await waitFor("connected", 3000);
			presence.setActivity(buildActivity({ ...DEFAULT_PRESENCE, details: "hello", state: "world" }, {}, 0));
			await waitFor("error", 2000);
			assert.equal(presence.error, "invalid activity");
		} finally {
			presence.stop();
			await server.close();
		}
	});
});

interface FakeSocket {
	destroyed: boolean;
	write(chunk: Buffer): boolean;
	destroy(): void;
}

test("rejected activity retries on a fresh setActivity, then accepts a new payload", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	t.after(() => t.mock.timers.reset());
	const writes: { nonce?: string; activity?: unknown }[] = [];
	const socket: FakeSocket = {
		destroyed: false,
		write: (chunk: Buffer) => {
			const frame = required(parseFrames(chunk).frames[0]);
			const data = frame.data as { cmd?: string; nonce?: string; args?: { activity?: unknown } };
			assert.equal(data.cmd, "SET_ACTIVITY");
			assert.equal(typeof data.nonce, "string");
			writes.push({ nonce: data.nonce, activity: data.args?.activity });
			return true;
		},
		destroy() { this.destroyed = true; },
	};
	const presence = new DiscordPresence(() => {});
	const internal = presence as unknown as {
		socket?: FakeSocket;
		dispatch(socket: FakeSocket, message: { op: number; data: Record<string, unknown> }): void;
	};
	internal.socket = socket;
	presence.state = "connected";
	const rejectLast = () => {
		const last = required(writes.at(-1));
		internal.dispatch(socket, {
			op: 1,
			data: { cmd: "SET_ACTIVITY", evt: "ERROR", nonce: last.nonce, data: { code: 4000, message: "invalid activity" } },
		});
	};
	const rejected = buildActivity({ ...DEFAULT_PRESENCE, details: "bad" }, {}, 0);
	presence.setActivity(rejected);
	assert.equal(writes.length, 1);
	rejectLast();
	assert.equal(presence.state, "error");
	assert.equal(presence.error, "invalid activity");

	presence.setActivity(rejected);
	assert.equal(writes.length, 1, "same rejected payload waits for the send gap");
	t.mock.timers.tick(4999);
	assert.equal(writes.length, 1);
	t.mock.timers.tick(1);
	assert.equal(writes.length, 2, "fresh setActivity retries the rejected payload");
	assert.deepEqual(writes[1]?.activity, rejected);
	assert.equal(presence.state, "connected");

	rejectLast();
	t.mock.timers.tick(5000);
	assert.equal(writes.length, 2, "rejection does not auto-retry");

	const recovered = buildActivity({ ...DEFAULT_PRESENCE, details: "good" }, {}, 0);
	presence.setActivity(recovered);
	assert.equal(writes.length, 3, "a different payload sends at the normal cadence");
	assert.deepEqual(writes[2]?.activity, recovered);
	assert.equal(presence.state, "connected");
});

test("deferred activity flush stops when send ownership is lost", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	t.after(() => t.mock.timers.reset());
	let owned = true;
	let writes = 0;
	const socket: FakeSocket = {
		destroyed: false,
		write: () => {
			writes++;
			return true;
		},
		destroy() { this.destroyed = true; },
	};
	const presence = new DiscordPresence(() => {}, () => owned);
	(presence as unknown as { socket?: FakeSocket }).socket = socket;
	presence.state = "connected";
	presence.setActivity(buildActivity({ ...DEFAULT_PRESENCE, details: "first" }, {}, 0));
	assert.equal(writes, 1);
	presence.setActivity(buildActivity({ ...DEFAULT_PRESENCE, details: "second" }, {}, 0));
	assert.equal(writes, 1);
	owned = false;
	t.mock.timers.tick(5000);
	assert.equal(writes, 1, "queued flush must not write after ownership loss");
	assert.equal(socket.destroyed, true);
	assert.equal(presence.state, "off");
});
const processInfo = (pid: number, overrides: Partial<ProcessInfo> = {}): ProcessInfo => ({
	pid,
	sessionId: `s${pid}`,
	sessionName: "test",
	model: "m",
	provider: "p",
	project: "proj",
	cwd: "/tmp",
	branch: "main",
	thinking: "high",
	contextPercent: null,
	sessionTokens: 1,
	sessionCost: 0,
	lastActivity: 1,
	startedAt: 1,
	updatedAt: Date.now(),
	presence: "off",
	presenceError: "",
	...overrides,
});

test("listProcesses removes stale snapshots and keeps live ones", async () => {
	const { root, restore } = await isolateAgentDir("flex-processes-test-");
	try {
		const dir = join(root, "golden-ratio", "flex", "processes");
		await mkdir(dir, { recursive: true });
		const deadPid = 2_000_000_000;
		const staleFile = join(dir, `${deadPid}.json`);
		const liveFile = join(dir, `${process.pid}.json`);
		await writeFile(staleFile, JSON.stringify(processInfo(deadPid, { updatedAt: 1 })));
		await writeFile(liveFile, JSON.stringify(processInfo(process.pid)));
		const listed = listProcesses(Date.now());
		assert.equal(listed.some((entry) => entry.pid === process.pid), true);
		assert.equal(listed.some((entry) => entry.pid === deadPid), false);
		await assert.rejects(stat(staleFile), { code: "ENOENT" });
		await stat(liveFile);
	} finally {
		await restore();
	}
});

test("listProcesses uses process identity instead of heartbeat age and reaps old temp files", async () => {
	const { root, restore } = await isolateAgentDir("flex-processes-identity-");
	try {
		const dir = join(root, "golden-ratio", "flex", "processes");
		await mkdir(dir, { recursive: true });
		const file = join(dir, `${process.pid}.json`);
		publish(processInfo(process.pid));
		const written = JSON.parse(await readFile(file, "utf8")) as ProcessInfo;
		assert.ok(written.identity);
		written.updatedAt = 1;
		await writeFile(file, JSON.stringify(written));
		assert.equal(listProcesses(Date.now()).some((entry) => entry.pid === process.pid), true,
			"an exact live process identity must not expire by heartbeat age");

		const parts = required(written.identity).split(":");
		if (parts.at(-1) !== "-") {
			const bogusIdentity = [...parts.slice(0, -1), String(Number(parts.at(-1)) + 1)].join(":");
			await writeFile(file, JSON.stringify({ ...written, identity: bogusIdentity, updatedAt: Date.now() }));
			assert.equal(listProcesses(Date.now()).some((entry) => entry.pid === process.pid), false,
				"a reused PID with a different process start time is dead");
			await assert.rejects(stat(file), { code: "ENOENT" });
		}

		const legacyDead = join(dir, "2000000001.json");
		await writeFile(legacyDead, JSON.stringify(processInfo(2_000_000_001, { updatedAt: 1 })));
		assert.equal(listProcesses(Date.now()).some((entry) => entry.pid === 2_000_000_001), false);
		await assert.rejects(stat(legacyDead), { code: "ENOENT" });

		const oldTemp = join(dir, "123.json.1.old.tmp");
		const freshTemp = join(dir, "123.json.1.fresh.tmp");
		await writeFile(oldTemp, "old");
		await writeFile(freshTemp, "fresh");
		const oldTime = new Date(Date.now() - 120_000);
		await utimes(oldTemp, oldTime, oldTime);
		listProcesses(Date.now());
		await assert.rejects(stat(oldTemp), { code: "ENOENT" });
		await stat(freshTemp);
	} finally {
		await restore();
	}
});

test("gitBranch revalidates repository discovery and worktree pointers", async () => {
	const base = await tmp();
	const writeHead = async (directory: string, branch: string): Promise<void> => {
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "HEAD"), `ref: refs/heads/${branch}\n`);
	};
	const first = join(base, "first", "sub");
	await mkdir(first, { recursive: true });
	assert.equal(gitBranch(first), "");
	await writeHead(join(base, "first", ".git"), "later");
	assert.equal(gitBranch(first), "later");

	const second = join(base, "second", "sub");
	await mkdir(second, { recursive: true });
	await writeHead(join(base, "second", ".git"), "parent");
	assert.equal(gitBranch(second), "parent");
	await writeHead(join(second, ".git"), "nested");
	assert.equal(gitBranch(second), "nested");

	const external = join(base, "gitdir");
	await writeHead(external, "worktree");
	const worktree = join(base, "worktree");
	await mkdir(worktree, { recursive: true });
	await writeFile(join(worktree, ".git"), `gitdir: ${external}\n`);
	assert.equal(gitBranch(worktree), "worktree");
	await rm(join(worktree, ".git"));
	assert.equal(gitBranch(worktree), "");
});

test("listProcesses never unlinks a fresh snapshot that replaced a stale read", { timeout: 15000 }, async () => {
	const { root, restore } = await isolateAgentDir("flex-processes-race-");
	let child: ChildProcess | undefined;
	try {
		const dir = join(root, "golden-ratio", "flex", "processes");
		await mkdir(dir, { recursive: true });
		const script = `
import { writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
const file = process.env.PROCESSES_DIR + "/" + process.pid + ".json";
const info = {
	pid: process.pid, sessionId: "fresh", sessionName: "fresh", model: "m", provider: "p",
	project: "proj", cwd: "/tmp", branch: "main", thinking: "high", contextPercent: null,
	sessionTokens: 42, sessionCost: 0, lastActivity: 1, startedAt: 1, updatedAt: Date.now(),
	presence: "off", presenceError: "",
};
process.stdout.write("ready\\n");
process.stdin.once("data", () => {
	setTimeout(() => {
		const temp = file + "." + randomUUID() + ".tmp";
		writeFileSync(temp, JSON.stringify(info) + "\\n");
		renameSync(temp, file);
		process.stdout.write("done\\n", () => process.exit(0));
	}, 5);
});
`;
		child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, PROCESSES_DIR: dir },
			stdio: ["pipe", "pipe", "inherit"],
		});
		let output = "";
		let ready!: () => void;
		let done!: () => void;
		const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
		const donePromise = new Promise<void>((resolve) => { done = resolve; });
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.includes("ready\n")) ready();
			if (output.includes("done\n")) done();
		});
		await readyPromise;
		const pid = required(child.pid);
		const file = join(dir, `${pid}.json`);
		const stale = JSON.stringify(processInfo(pid, { updatedAt: 0, sessionName: "x".repeat(16_000_000) }));
		await writeFile(file, stale);
		child.stdin?.write("go\n");
		const listed = listProcesses(Date.now());
		assert.equal(listed.some((entry) => entry.pid === pid), false);
		await donePromise;
		const fresh = JSON.parse(await readFile(file, "utf8")) as ProcessInfo;
		assert.equal(fresh.sessionId, "fresh");
		assert.equal(fresh.sessionTokens, 42);
	} finally {
		child?.kill("SIGKILL");
		await restore();
	}
});
