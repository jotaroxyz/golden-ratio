import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import type { PresenceState } from "./processes.ts";
import type { PresenceConfig } from "./config.ts";
import { renderTemplate } from "../format.ts";
import { isRecord } from "../util.ts";

/** Discord's field limits. Text longer than this is dropped by the client anyway. */
const MAX_TEXT = 128;
const MAX_BUTTON_LABEL = 32;
const MAX_BUTTON_URL = 512;
const MAX_ASSET = 256;
const flatten = (value: string): string => value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
const shorten = (value: string): string | undefined => value.length >= 2 ? value : undefined;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const payloadMessage = (data: unknown, fallback: string): string =>
	isRecord(data) && typeof data.message === "string" ? data.message : fallback;

export function buildActivity(config: PresenceConfig, vars: Record<string, string>, startedAt: number) {
	// Discord rejects one-character details/state; dropping the field keeps the rest of the card visible.
	const details = shorten(flatten(renderTemplate(config.details, vars)));
	const state = shorten(flatten(renderTemplate(config.state, vars)));
	const assets: Record<string, string> = Object.fromEntries(([
		["large_image", config.largeImage, true],
		["large_text", config.largeText, false],
		["small_image", config.smallImage, true],
		["small_text", config.smallText, false],
	] as const).flatMap(([key, template, trim]) => {
		const rendered = renderTemplate(template, vars);
		const text = trim ? rendered.trim().slice(0, MAX_ASSET) : flatten(rendered);
		return text ? [[key, text] as const] : [];
	}));
	const buttons = config.buttons
		.map((button) => ({ label: flatten(renderTemplate(button.label, vars)).slice(0, MAX_BUTTON_LABEL), url: renderTemplate(button.url, vars).trim() }))
		.filter((button) => button.label && /^https?:\/\/\S+$/i.test(button.url))
		.map((button) => ({ ...button, url: button.url.slice(0, MAX_BUTTON_URL) }));
	return {
		...(details ? { details } : {}),
		...(state ? { state } : {}),
		type: config.activityType,
		instance: false,
		...(config.showElapsed ? { timestamps: { start: Math.floor(startedAt / 1000) } } : {}),
		...(Object.keys(assets).length ? { assets } : {}),
		...(buttons.length ? { buttons: buttons.slice(0, 2) } : {}),
	};
}

type Activity = ReturnType<typeof buildActivity>;

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 } as const;
/** Discord allows 5 updates per 20 seconds; stay under it so bursts of turns do not drop the last update. */
const MIN_SEND_GAP = 5000;
const RETRY_MS = [2000, 5000, 10000, 30000, 60000];
const STABLE_CONNECTION_MS = 30_000;
const MAX_FRAME_BYTES = 1024 * 1024;

const frame = (op: number, payload?: unknown): Buffer => {
	const body = Buffer.from(JSON.stringify(payload ?? {}), "utf8");
	const head = Buffer.alloc(8);
	head.writeInt32LE(op, 0);
	head.writeInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
};
const pipes = (prefix: string): string[] => Array.from({ length: 10 }, (_, index) => `${prefix}discord-ipc-${index}`);
const pong = (socket: Socket, payload: unknown): void => {
	try {
		socket.write(frame(OP.PONG, payload));
	} catch {
		socket.destroy();
	}
};

/** Discord's local IPC socket, per platform and install flavour. */
function pipePaths(): string[] {
	// Named pipes on Windows are connection endpoints: probing them with existsSync consumes a
	// listening instance. Enumerate them and let connect() be the only probe.
	if (process.platform === "win32") return pipes("\\\\.\\pipe\\");
	const bases = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, process.env.TMP, process.env.TEMP, "/tmp"]
		.filter((base): base is string => Boolean(base));
	const dirs = new Set(
		bases.flatMap((base) => ["", "/snap.discord", "/app/com.discordapp.Discord"].map((suffix) => base.replace(/\/$/, "") + suffix)),
	);
	return [...dirs].filter((dir) => existsSync(dir)).flatMap((dir) => pipes(`${dir}/`));
}

/** An explicit protocol rejection: trying the other pipes cannot help. */
class IpcError extends Error {}

type Frame = { op: number; data: Record<string, unknown> };
type Handshake = { socket: Socket; rest: Buffer; frames: Frame[] };

export const remainingFrames = (buffer: Buffer) => {
	const frames: Frame[] = [];
	let offset = 0;
	while (buffer.length - offset >= 8) {
		const op = buffer.readInt32LE(offset);
		const length = buffer.readInt32LE(offset + 4);
		if (length < 0 || length > MAX_FRAME_BYTES) return { frames, rest: Buffer.alloc(0) };
		if (buffer.length - offset - 8 < length) break;
		try {
			const data: unknown = JSON.parse(buffer.subarray(offset + 8, offset + 8 + length).toString("utf8"));
			if (isRecord(data)) frames.push({ op, data });
		} catch {
			// A malformed frame is not worth tearing the connection down over.
		}
		offset += 8 + length;
	}
	return { frames, rest: buffer.subarray(offset) };
};

/**
 * Minimal Discord RPC client.
 */
export class DiscordPresence {
	state: PresenceState = "off";
	error?: string;
	clientId = "";
	/** A handshake still in flight; stop() must abort it too. */
	private socket?: Socket;
	private buffer: Buffer = Buffer.alloc(0);
	private activity?: Activity;
	private lastSent = 0;
	get nextSendAt(): number {
		return this.lastSent + MIN_SEND_GAP;
	}
	private sentPayload = "";
	private sentNonce?: string;
	private connectedAt?: number;
	private sendTimer?: NodeJS.Timeout;
	private retryTimer?: NodeJS.Timeout;
	private stableTimer?: NodeJS.Timeout;
	private attempts = 0;
	private epoch = 0;

	constructor(private readonly onChange: () => void, private readonly maySend: () => boolean = () => true) {}

	/** Connect and stay connected. */
	start(clientId: string): void {
		if (clientId === this.clientId && this.state !== "off" && this.state !== "error") return;
		this.stop();
		this.clientId = clientId;
		const epoch = ++this.epoch;
		this.setState("connecting");
		void this.connect(epoch).catch((error) => this.fail(epoch, error));
	}

	private fail(epoch: number, error: unknown): void {
		if (epoch !== this.epoch) return;
		this.setState("error", errorText(error));
		this.scheduleRetry(epoch);
	}

	stop(): void {
		this.epoch++;
		this.socket?.destroy();
		clearTimeout(this.sendTimer);
		clearTimeout(this.retryTimer);
		clearTimeout(this.stableTimer);
		Object.assign(this, { attempts: 0, connectedAt: undefined, sentNonce: undefined, sendTimer: undefined, retryTimer: undefined, stableTimer: undefined, socket: undefined, buffer: Buffer.alloc(0) });
		this.setState("off");
	}

	setActivity(activity: Activity): void {
		this.activity = activity;
		this.flush(true);
	}

	private setState(state: PresenceState, error?: string): void {
		if (this.state === state && this.error === error) return;
		Object.assign(this, { state, error });
		this.onChange();
	}

	private async connect(epoch: number): Promise<void> {
		let lastError = "Discord is not running";
		for (const path of pipePaths()) {
			if (epoch !== this.epoch) return;
			try {
				const { socket, rest, frames } = await this.handshake(path);
				if (epoch !== this.epoch) {
					socket.destroy();
					return;
				}
				this.attach(socket, rest);
				const alive = (): boolean => this.socket === socket && !socket.destroyed;
				if (!alive()) return;
				this.setState("connected");
				for (const message of frames) {
					if (!alive()) break;
					this.dispatch(socket, message);
				}
				if (!alive() || this.state !== "connected") return;
				this.flush();
				return;
			} catch (error) {
				if (epoch !== this.epoch) return;
				lastError = errorText(error);
				if (error instanceof IpcError) break;
			}
		}
		if (lastError.includes("ENOENT")) lastError = "Discord is not running";
		this.fail(epoch, lastError);
	}

	private handshake(path: string): Promise<Handshake> {
		return new Promise((resolve, reject) => {
			const socket = connect(path);
			this.socket = socket;
			let buffer: Buffer = Buffer.alloc(0);
			let settled = false;
			const finish = (error?: Error, frames: Frame[] = []): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.removeAllListeners();
				if (!error) return resolve({ socket, rest: buffer, frames });
				this.socket = this.socket === socket ? undefined : this.socket;
				socket.destroy();
				reject(error);
			};
			const timer = setTimeout(() => finish(new Error("Discord handshake timed out")), 5000).unref();
			socket.on("data", (chunk: Buffer) => {
				const parsed = remainingFrames(Buffer.concat([buffer, chunk]));
				buffer = parsed.rest;
				let ready = false;
				const after: Frame[] = [];
				for (const message of parsed.frames) {
					if (message.op === OP.PING) {
						pong(socket, message.data);
						continue;
					}
					if (!ready) {
						if (message.op === OP.FRAME && message.data.evt === "READY") ready = true;
						else if (message.op === OP.FRAME && message.data.evt === "ERROR") {
							return finish(new IpcError(payloadMessage(message.data.data, "Discord refused the handshake")));
						} else if (message.op === OP.CLOSE) {
							return finish(new Error("Discord connection closed during handshake"));
						}
						continue;
					}
					after.push(message);
				}
				if (ready) finish(undefined, after);
			});
			socket.on("error", finish);
			socket.on("close", () => finish(new Error("Discord connection closed during handshake")));
			socket.once("connect", () => {
				try {
					socket.write(frame(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
		});
	}

	private dispatch(socket: Socket, message: Frame): void {
		if (message.op === OP.CLOSE) {
			socket.destroy();
			return;
		}
		if (message.op === OP.PING) {
			pong(socket, message.data);
			return;
		}
		if (message.op !== OP.FRAME || message.data.evt !== "ERROR") return;
		const nonce = typeof message.data.nonce === "string" ? message.data.nonce : undefined;
		const isActivity = message.data.cmd === "SET_ACTIVITY" || (nonce !== undefined && nonce === this.sentNonce);
		if (!isActivity) return;
		if (nonce !== undefined && this.sentNonce !== undefined && nonce !== this.sentNonce) return;
		this.sentNonce = undefined;
		this.setState("error", payloadMessage(message.data.data, "Discord rejected the activity"));
	}

	private consume(socket: Socket, data: Buffer): void {
		const parsed = remainingFrames(data);
		this.buffer = parsed.rest;
		for (const message of parsed.frames) {
			if (this.socket !== socket) return;
			this.dispatch(socket, message);
		}
	}

	private attach(socket: Socket, initial: Buffer = Buffer.alloc(0)): void {
		clearTimeout(this.stableTimer);
		Object.assign(this, { socket, buffer: initial, sentPayload: "", sentNonce: undefined, connectedAt: Date.now() });
		this.stableTimer = setTimeout(() => {
			this.stableTimer = undefined;
			if (this.socket !== socket || this.state !== "connected") return;
			this.attempts = 0;
		}, STABLE_CONNECTION_MS).unref();
		socket.on("data", (chunk: Buffer) => {
			if (this.socket !== socket) return;
			this.consume(socket, Buffer.concat([this.buffer, chunk]));
		});
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			if (this.socket !== socket) return;
			clearTimeout(this.stableTimer);
			this.stableTimer = undefined;
			if (this.connectedAt !== undefined && Date.now() - this.connectedAt >= STABLE_CONNECTION_MS) this.attempts = 0;
			this.connectedAt = undefined;
			this.socket = undefined;
			this.setState("connecting");
			this.scheduleRetry(this.epoch);
		});
	}

	private scheduleRetry(epoch: number): void {
		if (epoch !== this.epoch) return;
		clearTimeout(this.retryTimer);
		const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)];
		this.retryTimer = setTimeout(() => void this.connect(epoch).catch((error) => this.fail(epoch, error)), delay).unref();
	}

	private flush(explicit = false): void {
		const socket = this.socket;
		if (!this.activity || !socket || socket.destroyed || (this.state !== "connected" && this.state !== "error")) return;
		clearTimeout(this.sendTimer);
		const wait = this.nextSendAt - Date.now();
		if (wait > 0) {
			this.sendTimer = setTimeout(() => this.flush(explicit), wait).unref();
			return;
		}
		const payload = JSON.stringify(this.activity);
		// The timer fires even when nothing changed; Discord counts every SET_ACTIVITY against its limit.
		if (payload === this.sentPayload && !(explicit && this.state === "error")) return;
		if (!this.maySend()) {
			this.stop();
			return;
		}
		this.sentPayload = payload;
		this.lastSent = Date.now();
		const nonce = randomUUID();
		this.sentNonce = nonce;
		this.setState("connected");
		try {
			socket.write(
				frame(OP.FRAME, { cmd: "SET_ACTIVITY", args: { pid: process.pid, activity: this.activity }, nonce }),
			);
		} catch {
			socket.destroy();
		}
	}
}
