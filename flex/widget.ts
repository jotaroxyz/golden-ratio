import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { json } from "../web.ts";
import { buildVariables, cacheHitRate, type VariableContext } from "./variables.ts";

/** Path the widget site fetches. The host is whatever tunnel fronts the loopback port. */
export const WIDGET_PATH = "/api/widget.json";

export const widgetLocalUrl = (port: number, key: string): string => `http://127.0.0.1:${port}${WIDGET_PATH}?key=${encodeURIComponent(key)}`;
const NO_STORE_JSON = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } as const;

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
			today: { ...stats.today },
			week: { ...stats.week },
			month: { ...stats.month },
			allTime: { ...stats.allTime },
			sessions: stats.sessions,
			updatedAt,
		},
		sessionTotals: { ...session },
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

/**
 * Loopback-only JSON endpoint for a Discord widget site. The site requires a
 * public https URL, so a tunnel (cloudflared, ngrok, ...) fronts this port;
 * the ?key= check here is the only auth on that public URL.
 */
export async function startWidgetServer(options: { port: number; key: string; onError?: (error: unknown) => void }) {
	let snapshot: unknown;
	let closed = false;
	const expectedKey = Buffer.from(options.key);

	const server = createServer((req, res) => {
		try {
			const url = new URL(req.url || "/", "http://127.0.0.1");
			const provided = url.searchParams.get("key");
			const denied = url.pathname !== WIDGET_PATH ? [404, "not found"] as const
				: !provided || Buffer.byteLength(provided) !== expectedKey.length || !timingSafeEqual(Buffer.from(provided), expectedKey) ? [401, "unauthorized"] as const
				: req.method !== "GET" && req.method !== "HEAD" ? [405, "method not allowed"] as const
				: snapshot === undefined ? [503, "warming up"] as const : undefined;
			if (denied) return json(res, denied[0], { error: denied[1] });
			if (req.method === "HEAD") return void res.writeHead(200, NO_STORE_JSON).end();
			json(res, 200, snapshot);
		} catch {
			if (!res.headersSent) json(res, 500, { error: "internal server error" });
			else res.destroy();
		}
	});

	const close = (): void => {
		if (!closed) {
			closed = true;
			server.close();
			server.closeAllConnections();
		}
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
	return {
		port: address && typeof address === "object" ? address.port : options.port,
		key: options.key,
		setSnapshot: (next: unknown) => void (snapshot = next),
		close,
		closed: () => closed,
	};
}

export type WidgetServer = Awaited<ReturnType<typeof startWidgetServer>>;
