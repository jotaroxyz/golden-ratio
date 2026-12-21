import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import type { PresenceState } from "./processes.ts";
import type { PresenceConfig } from "./config.ts";
import { renderTemplate } from "../format.ts";
import { isRecord } from "../util.ts";

export type Activity = {
	details?: string;
	state?: string;
	timestamps?: { start?: number };
	assets?: { large_image?: string; large_text?: string; small_image?: string; small_text?: string };
	buttons?: Array<{ label: string; url: string }>;
	type: number;
	instance: boolean;
};

/** Discord's field limits. Text longer than this is dropped by the client anyway. */
const MAX_TEXT = 128;
const MAX_BUTTON_LABEL = 32;

const flatten = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
const shorten = (value: string) => (value.length >= 2 ? value : undefined);

export function buildActivity(config: PresenceConfig, vars: Record<string, string>, startedAt: number): Activity {
	// Discord rejects one-character details/state; dropping the field keeps the rest of the card visible.
	const details = shorten(flatten(renderTemplate(config.details, vars)));
	const state = shorten(flatten(renderTemplate(config.state, vars)));
	const largeImage = renderTemplate(config.largeImage, vars).trim();
	const largeText = flatten(renderTemplate(config.largeText, vars));
	const smallImage = renderTemplate(config.smallImage, vars).trim();
	const smallText = flatten(renderTemplate(config.smallText, vars));
	const assets: NonNullable<Activity["assets"]> = {};
	if (largeImage) assets.large_image = largeImage;
	if (largeText) assets.large_text = largeText;
	if (smallImage) assets.small_image = smallImage;
	if (smallText) assets.small_text = smallText;
	const buttons = config.buttons
		.map((button) => ({ label: flatten(renderTemplate(button.label, vars)).slice(0, MAX_BUTTON_LABEL), url: renderTemplate(button.url, vars).trim() }))
		.filter((button) => button.label && /^https?:\/\/\S+$/i.test(button.url));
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

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2 } as const;
/** Discord allows 5 updates per 20 seconds; stay under it so bursts of turns do not drop the last update. */
const MIN_SEND_GAP = 5000;
const RETRY_MS = [2000, 5000, 10000, 30000, 60000];

const frame = (op: number, payload?: unknown): Buffer => {
	const body = Buffer.from(JSON.stringify(payload ?? {}), "utf8");
	const head = Buffer.alloc(8);
	head.writeInt32LE(op, 0);
	head.writeInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
};

const pipes = (prefix: string): string[] => Array.from({ length: 10 }, (_, index) => `${prefix}discord-ipc-${index}`);

/** Discord's local IPC socket, per platform and install flavour. */
function pipePaths(): string[] {
	if (process.platform === "win32") return pipes("\\\\.\\pipe\\");
	const bases = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, process.env.TMP, process.env.TEMP, "/tmp"].filter(
		(base): base is string => typeof base === "string" && !!base,
	);
	const dirs = new Set<string>();
	for (const base of bases) {
		const clean = base.replace(/\/$/, "");
		dirs.add(clean);
		dirs.add(`${clean}/snap.discord`);
		dirs.add(`${clean}/app/com.discordapp.Discord`);
	}
	return [...dirs].filter((dir) => existsSync(dir)).flatMap((dir) => pipes(`${dir}/`));
}

type HandshakeResult = { socket: Socket; rest: Buffer };

/** A pipe that connected but refused the handshake: trying the other pipes cannot help. */
class IpcError extends Error {}

const MAX_FRAME_BYTES = 1024 * 1024;

export const remainingFrames = (buffer: Buffer): { frames: Array<{ op: number; data: Record<string, unknown> }>; rest: Buffer } => {
	const frames: Array<{ op: number; data: Record<string, unknown> }> = [];
	let offset = 0;
	while (buffer.length - offset >= 8) {
		const op = buffer.readInt32LE(offset);
		const length = buffer.readInt32LE(offset + 4);
		if (length < 0 || length > MAX_FRAME_BYTES) return { frames, rest: Buffer.alloc(0) };
		if (buffer.length - offset - 8 < length) break;
		const body = buffer.subarray(offset + 8, offset + 8 + length);
		offset += 8 + length;
		try {
			const data: unknown = JSON.parse(body.toString("utf8"));
			if (isRecord(data)) frames.push({ op, data });
		} catch {
			// A malformed frame is not worth tearing the connection down over.
		}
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

	private socket?: Socket;
	/** A handshake still in flight; stop() must abort it too. */
	private pending?: Socket;
	private buffer: Buffer = Buffer.alloc(0);
	private activity?: Activity;
	private lastSent = 0;
	private sentPayload = "";
	private sendTimer?: NodeJS.Timeout;
	private retryTimer?: NodeJS.Timeout;
	private attempts = 0;
	private stopped = true;
	private epoch = 0;

	private readonly onChange: () => void;

	constructor(onChange: () => void) {
		this.onChange = onChange;
	}

	/** Connect and stay connected. */
	start(clientId: string): void {
		if (clientId === this.clientId && this.state !== "off" && this.state !== "error") return;
		this.stop();
		this.clientId = clientId;
		this.stopped = false;
		this.epoch++;
		this.setState("connecting");
		this.connectLater(this.epoch);
	}

	private connectLater(epoch: number): void {
		void this.connect(epoch).catch((error) => {
			if (this.stopped || epoch !== this.epoch) return;
			this.setState("error", error instanceof Error ? error.message : String(error));
			this.scheduleRetry(epoch);
		});
	}

	stop(): void {
		this.stopped = true;
		this.epoch++;
		this.attempts = 0;
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		clearTimeout(this.sendTimer);
		this.sendTimer = undefined;
		this.pending?.destroy();
		this.pending = undefined;
		this.socket?.destroy();
		this.socket = undefined;
		this.buffer = Buffer.alloc(0);
		this.setState("off");
	}

	setActivity(activity: Activity): void {
		this.activity = activity;
		this.flush();
	}

	private setState(state: PresenceState, error?: string): void {
		if (this.state === state && this.error === error) return;
		this.state = state;
		this.error = error;
		this.onChange();
	}

	private async connect(epoch: number): Promise<void> {
		const stale = (): boolean => this.stopped || epoch !== this.epoch;
		const paths = pipePaths();
		let lastError = "Discord is not running";
		for (const path of paths) {
			if (stale()) return;
			try {
				const { socket, rest } = await this.handshake(path);
				if (stale()) {
					socket.destroy();
					return;
				}
				this.attach(socket, rest);
				this.attempts = 0;
				if (this.socket !== socket) return;
				this.setState("connected");
				this.flush();
				return;
			} catch (error) {
				if (stale()) return;
				lastError = error instanceof Error ? error.message : String(error);
				if (error instanceof IpcError) break;
			}
		}
		if (stale()) return;
		if (lastError.includes("ENOENT")) lastError = "Discord is not running";
		this.setState("error", lastError);
		this.scheduleRetry(epoch);
	}

	private handshake(path: string): Promise<HandshakeResult> {
		return new Promise((resolve, reject) => {
			const socket = connect(path);
			this.pending = socket;
			let buffer: Buffer = Buffer.alloc(0);
			let settled = false;
			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				if (this.pending === socket) this.pending = undefined;
				clearTimeout(timer);
				socket.off("data", onData);
				socket.off("error", onError);
				socket.off("close", onClose);
				if (error) {
					socket.destroy();
					reject(error);
				} else {
					resolve({ socket, rest: buffer });
				}
			};
			const onData = (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				const { frames, rest } = remainingFrames(buffer);
				buffer = rest;
				for (const message of frames) {
					if (message.op !== OP.FRAME) continue;
					if (message.data.evt === "READY") return finish();
					if (message.data.evt === "ERROR") {
						const data = message.data.data;
						return finish(new IpcError(isRecord(data) && typeof data.message === "string" ? data.message : "Discord refused the handshake"));
					}
				}
			};
			const onError = (error: Error) => finish(error);
			const onClose = () => finish(new IpcError("Discord refused the handshake: check the application id"));
			const timer = setTimeout(() => finish(new IpcError("Discord handshake timed out")), 5000);
			socket.on("data", onData);
			socket.on("error", onError);
			socket.on("close", onClose);
			socket.once("connect", () => {
				try {
					socket.write(frame(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
		});
	}

	private consumeFrames(socket: Socket): void {
		const { frames, rest } = remainingFrames(this.buffer);
		this.buffer = rest;
		for (const message of frames) if (message.op === OP.CLOSE) socket.destroy();
	}

	private attach(socket: Socket, initial: Buffer = Buffer.alloc(0)): void {
		this.socket = socket;
		this.buffer = initial;
		socket.on("data", (chunk: Buffer) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.consumeFrames(socket);
		});
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			if (this.stopped) return;
			this.setState("connecting");
			this.scheduleRetry(this.epoch);
		});
		this.sentPayload = "";
		if (initial.length > 0) this.consumeFrames(socket);
	}

	private scheduleRetry(epoch: number): void {
		if (this.stopped || epoch !== this.epoch) return;
		clearTimeout(this.retryTimer);
		const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)];
		this.retryTimer = setTimeout(() => { this.connectLater(epoch); }, delay);
		this.retryTimer.unref();
	}

	private flush(): void {
		if (!this.activity || !this.socket || this.state !== "connected") return;
		clearTimeout(this.sendTimer);
		this.sendTimer = undefined;
		const wait = this.lastSent + MIN_SEND_GAP - Date.now();
		if (wait > 0) {
			this.sendTimer = setTimeout(() => this.flush(), wait);
			this.sendTimer.unref();
			return;
		}
		const payload = JSON.stringify(this.activity);
		// The timer fires even when nothing changed; Discord counts every SET_ACTIVITY against its limit.
		if (payload === this.sentPayload) return;
		this.sentPayload = payload;
		this.lastSent = Date.now();
		try {
			this.socket.write(
				frame(OP.FRAME, {
					cmd: "SET_ACTIVITY",
					args: { pid: process.pid, activity: this.activity },
					nonce: randomUUID(),
				}),
			);
		} catch {
			this.socket.destroy();
		}
	}
}
