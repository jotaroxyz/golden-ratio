import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { DEFAULT_PRESENCE } from "./config.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { listProcesses, type ProcessInfo } from "./processes.ts";

const tempDirs: string[] = [];
after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const required = <T>(value: T | undefined): T => {
	assert.ok(value !== undefined);
	return value;
};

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
	const dir = await mkdtemp(join(tmpdir(), "flex-ipc-"));
	tempDirs.push(dir);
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

test("premature closes keep increasing reconnect backoff", { timeout: 15000 }, async () => {
	await withPipeDir(async (dir) => {
		const times: number[] = [];
		const server = await startIpc(dir, 0, (socket) => {
			handleFrames(socket, (op) => {
				if (op !== 0) return;
				times.push(Date.now());
				socket.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
				setImmediate(() => socket.destroy());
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
