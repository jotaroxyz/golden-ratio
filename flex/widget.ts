import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { json } from "../web.ts";
import type { UsageTotals } from "../session.ts";
import { buildVariables, cacheHitRate, type VariableContext } from "./variables.ts";

/** Path the widget site fetches. The host is whatever tunnel fronts the loopback port. */
export const WIDGET_PATH = "/api/widget.json";

export const widgetLocalUrl = (port: number, key: string): string =>
	`http://127.0.0.1:${port}${WIDGET_PATH}?key=${encodeURIComponent(key)}`;

const totals = (value: UsageTotals) => ({
	input: value.input,
	output: value.output,
	cacheRead: value.cacheRead,
	cacheWrite: value.cacheWrite,
	reasoning: value.reasoning,
	total: value.total,
	cost: value.cost,
	messages: value.messages,
});

/**
 * Everything rich presence can render, plus the raw numbers behind the
 * formatted strings. Flat keys mirror the presence variables ({{alltimeusage}});
 * nested paths ({{stats.allTime.total}}) stay numeric so the widget site can
 * format them itself. Served from the last presence-refresh snapshot, so a
 * request never waits on a session scan.
 */
export function buildWidgetPayload(context: VariableContext): Record<string, unknown> {
	const { stats, session } = context;
	const rate = cacheHitRate(stats);
	const updatedAt = new Date(stats.updatedAt).toISOString();
	return {
		...buildVariables(context),
		stats: {
			today: totals(stats.today),
			week: totals(stats.week),
			month: totals(stats.month),
			allTime: totals(stats.allTime),
			sessions: stats.sessions,
			updatedAt,
		},
		sessionTotals: totals(session),
		streaks: {
			current: stats.streaks?.current ?? 0,
			longest: stats.streaks?.longest ?? 0,
			activeDays: stats.streaks?.activeDays ?? 0,
		},
		context: {
			tokens: context.context?.tokens ?? null,
			percent: context.context?.percent ?? null,
			window: context.context?.window ?? 0,
		},
		cacheHitRate: rate === null ? null : Math.round(rate * 10_000) / 10_000,
		updatedAt,
	};
}

export type WidgetServer = {
	port: number;
	key: string;
	setSnapshot: (snapshot: unknown) => void;
	close: () => void;
	closed: () => boolean;
};

/**
 * Loopback-only JSON endpoint for a Discord widget site. The site requires a
 * public https URL, so a tunnel (cloudflared, ngrok, ...) fronts this port;
 * the ?key= check here is the only auth on that public URL.
 */
export async function startWidgetServer(options: { port: number; key: string; onError?: (error: unknown) => void }): Promise<WidgetServer> {
	let snapshot: unknown;
	let closed = false;
	const expectedKey = Buffer.from(options.key);
	const keyMatches = (provided: string | null): boolean => {
		if (!provided) return false;
		const given = Buffer.from(provided);
		return given.length === expectedKey.length && timingSafeEqual(given, expectedKey);
	};
	const server = createServer((req, res) => {
		try {
			const url = new URL(req.url || "/", "http://127.0.0.1");
			if (url.pathname !== WIDGET_PATH) {
				json(res, 404, { error: "not found" });
				return;
			}
			if (!keyMatches(url.searchParams.get("key"))) {
				json(res, 401, { error: "unauthorized" });
				return;
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				json(res, 405, { error: "method not allowed" });
				return;
			}
			if (snapshot === undefined) {
				json(res, 503, { error: "warming up" });
				return;
			}
			if (req.method === "HEAD") {
				res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				res.end();
				return;
			}
			json(res, 200, snapshot);
		} catch {
			if (!res.headersSent) json(res, 500, { error: "internal server error" });
			else res.destroy();
		}
	});
	const close = () => {
		if (closed) return;
		closed = true;
		server.close();
		server.closeAllConnections();
	};
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.unref();
	server.on("error", (error) => {
		if (closed) return;
		try {
			options.onError?.(error);
		} finally {
			close();
		}
	});
	const address = server.address();
	const port = address && typeof address === "object" ? address.port : options.port;
	return {
		port,
		key: options.key,
		setSnapshot: (next) => {
			snapshot = next;
		},
		close,
		closed: () => closed,
	};
}
