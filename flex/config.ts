import { randomBytes } from "node:crypto";
import { defineConfigSection, readSectionSnapshotSync, updateSection } from "../config.ts";
import { isRecord } from "../util.ts";
import type { SessionSource } from "./processes.ts";

type Button = { label: string; url: string };

const bool = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;
const str = (value: unknown, fallback: string, max = Infinity): string => typeof value === "string" ? value.trim().slice(0, max) : fallback;
const finiteNumber = (value: unknown): number | undefined => {
	const number = typeof value === "number" ? value
		: typeof value === "string" && value.trim() !== "" ? Number(value)
		: Number.NaN;
	return Number.isFinite(number) ? number : undefined;
};
const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
	const number = finiteNumber(value);
	return number === undefined ? fallback : Math.min(max, Math.max(min, Math.round(number)));
};

export const DEFAULT_PRESENCE = {
	enabled: true,
	/** Discord application id. The app's name is the top line Discord shows. */
	clientId: "",
	details: "All Time Usage: {{alltimeusage}}",
	state: "Using model: {{model}}",
	/** Discord activity type: 0 playing, 2 listening, 3 watching, 5 competing. */
	activityType: 0,
	showElapsed: true,
	largeImage: "",
	largeText: "",
	smallImage: "",
	smallText: "",
	buttons: [] as Button[],
	updateIntervalSec: 20,
	sessionSwitchIntervalSec: 5,
};

export type PresenceConfig = typeof DEFAULT_PRESENCE;

export const DEFAULT_WIDGET = {
	enabled: false,
	/** Loopback port the widget JSON endpoint listens on; expose it with a tunnel. */
	port: 8787,
	/** Shared secret sent as ?key=; the only thing gating the public tunnel URL. */
	key: "",
};

export type WidgetConfig = typeof DEFAULT_WIDGET;

export type FlexConfig = {
	source: SessionSource;
	presence: PresenceConfig;
	widget: WidgetConfig;
	usage: { extraSessionDirs: string[] };
};

export const DEFAULT_CONFIG: FlexConfig = {
	source: "latest",
	presence: DEFAULT_PRESENCE,
	widget: DEFAULT_WIDGET,
	usage: { extraSessionDirs: [] },
};

export const generateWidgetKey = (): string => randomBytes(32).toString("hex");
export const isValidClientId = (value: string): boolean => /^\d{15,25}$/.test(value);

/** Hand-edited files and web posts both go through here, so nothing downstream re-checks. */
export function sanitizePresence(raw: unknown, defaults: PresenceConfig = DEFAULT_PRESENCE): PresenceConfig {
	const value = isRecord(raw) ? raw : {};
	const buttons = (Array.isArray(value.buttons) ? value.buttons : defaults.buttons).flatMap((button) => {
		const label = isRecord(button) && typeof button.label === "string" ? button.label.trim().slice(0, 32) : "";
		const url = isRecord(button) && typeof button.url === "string" ? button.url.trim() : "";
		return label && /^https?:\/\/\S+$/i.test(url) ? [{ label, url: url.slice(0, 512) }] : [];
	});
	const activityType = finiteNumber(value.activityType);
	return {
		enabled: bool(value.enabled, defaults.enabled),
		clientId: str(value.clientId, defaults.clientId),
		details: str(value.details, defaults.details, 256),
		state: str(value.state, defaults.state, 256),
		activityType: activityType !== undefined && [0, 2, 3, 5].includes(activityType) ? activityType : defaults.activityType,
		showElapsed: bool(value.showElapsed, defaults.showElapsed),
		largeImage: str(value.largeImage, defaults.largeImage, 256),
		largeText: str(value.largeText, defaults.largeText, 128),
		smallImage: str(value.smallImage, defaults.smallImage, 256),
		smallText: str(value.smallText, defaults.smallText, 128),
		buttons: buttons.slice(0, 2),
		updateIntervalSec: clamp(value.updateIntervalSec, 15, 3600, defaults.updateIntervalSec),
		sessionSwitchIntervalSec: clamp(value.sessionSwitchIntervalSec, 5, 3600, defaults.sessionSwitchIntervalSec),
	};
}

/** Hand-edited files and web posts both go through here, so nothing downstream re-checks. */
export function sanitizeWidget(raw: unknown, defaults: WidgetConfig = DEFAULT_WIDGET): WidgetConfig {
	const value = isRecord(raw) ? raw : {};
	return {
		enabled: bool(value.enabled, defaults.enabled),
		port: clamp(value.port, 1024, 65_535, defaults.port),
		key: (typeof value.key === "string" ? value.key.trim() : defaults.key).replace(/\s+/g, "").slice(0, 128),
	};
}

export function sanitizeConfig(raw: unknown, defaults: FlexConfig = DEFAULT_CONFIG): FlexConfig {
	const value = isRecord(raw) ? raw : {};
	const sourceDirs = isRecord(value.usage) && Array.isArray(value.usage.extraSessionDirs) ? value.usage.extraSessionDirs : defaults.usage.extraSessionDirs;
	return {
		source: value.source === "latest" || value.source === "longest" ? value.source : defaults.source,
		presence: sanitizePresence(value.presence, defaults.presence),
		widget: sanitizeWidget(value.widget, defaults.widget),
		usage: { extraSessionDirs: sourceDirs.filter((dir): dir is string => typeof dir === "string" && !!dir.trim()).map((dir) => dir.trim()) },
	};
}

export const withGeneratedWidgetKey = (config: FlexConfig): FlexConfig => ({
	...config,
	widget: { ...config.widget, key: generateWidgetKey() },
});

/** Merge only the config leaves supplied by a panel patch, falling back to the current section for omitted or invalid leaves. */
export function applyConfigPatch(current: FlexConfig, patch: unknown): FlexConfig {
	const value = isRecord(patch) ? patch : {};
	return sanitizeConfig({
		source: value.source === "latest" || value.source === "longest" ? value.source : current.source,
		presence: value.presence,
		widget: value.widget,
		usage: value.usage,
	}, current);
}

defineConfigSection("flex", { parse: sanitizeConfig, serialize: sanitizeConfig });

/** Read the flex section and the stamp of the same document snapshot. */
export function loadConfigSnapshot(): { config: FlexConfig; stamp: string } {
	const { value, stamp } = readSectionSnapshotSync("flex");
	return { config: value, stamp };
}

/** Transactional flex update: the callback receives the latest locked section and returns its replacement. */
export function updateFlexConfig(update: (current: FlexConfig) => FlexConfig): Promise<FlexConfig> {
	return updateSection("flex", (current) => {
		const next = update(current);
		return next.widget.enabled && !next.widget.key.trim() ? withGeneratedWidgetKey(next) : next;
	});
}

export async function saveConfig(config: FlexConfig): Promise<void> {
	await updateFlexConfig(() => config);
}
