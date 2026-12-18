import { randomBytes } from "node:crypto";
import { defineConfigSection, readSectionSnapshotSync, updateSection, type ConfigSection } from "../config.ts";
import { isRecord } from "../util.ts";
import type { SessionSource } from "./processes.ts";

const bool = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;
const trimStr = (value: unknown, fallback: string): string => typeof value === "string" ? value.trim() : fallback;


export type Button = { label: string; url: string };

export type PresenceConfig = {
	enabled: boolean;
	/** Discord application id. The app's name is the top line Discord shows. */
	clientId: string;
	details: string;
	state: string;
	/** Discord activity type: 0 playing, 2 listening, 3 watching, 5 competing. */
	activityType: number;
	showElapsed: boolean;
	largeImage: string;
	largeText: string;
	smallImage: string;
	smallText: string;
	buttons: Button[];
	updateIntervalSec: number;
};

export type WidgetConfig = {
	enabled: boolean;
	/** Loopback port the widget JSON endpoint listens on; expose it with a tunnel. */
	port: number;
	/** Shared secret sent as ?key=; the only thing gating the public tunnel URL. */
	key: string;
};

export type FlexConfig = {
	source: SessionSource;
	presence: PresenceConfig;
	widget: WidgetConfig;
	usage: { extraSessionDirs: string[] };
};

export const DEFAULT_PRESENCE: PresenceConfig = {
	enabled: true,
	clientId: "",
	details: "All Time Usage: {{alltimeusage}}",
	state: "Using model: {{model}}",
	activityType: 0,
	showElapsed: true,
	largeImage: "",
	largeText: "",
	smallImage: "",
	smallText: "",
	buttons: [],
	updateIntervalSec: 20,
};

export const DEFAULT_WIDGET: WidgetConfig = {
	enabled: false,
	port: 8787,
	key: "",
};

export const DEFAULT_CONFIG: FlexConfig = {
	source: "latest",
	presence: DEFAULT_PRESENCE,
	widget: DEFAULT_WIDGET,
	usage: { extraSessionDirs: [] },
};

export const generateWidgetKey = (): string => randomBytes(32).toString("hex");

const limit = (value: string, max: number) => value.slice(0, max);

export const isValidClientId = (value: string) => /^\d{15,25}$/.test(value);

function sanitizeButton(value: unknown): Button | undefined {
	if (!isRecord(value)) return;
	const { label, url } = value;
	if (typeof label !== "string" || typeof url !== "string") return;
	const cleanLabel = limit(label.trim(), 32);
	const cleanUrl = url.trim();
	if (!cleanLabel || !/^https?:\/\/\S+$/i.test(cleanUrl)) return;
	return { label: cleanLabel, url: limit(cleanUrl, 512) };
}

/** Hand-edited files and web posts both go through here, so nothing downstream re-checks. */
export function sanitizePresence(raw: unknown, defaults: PresenceConfig = DEFAULT_PRESENCE): PresenceConfig {
	const value = isRecord(raw) ? raw : {};
	const interval = Number(value.updateIntervalSec);
	const buttons = (Array.isArray(value.buttons) ? value.buttons : defaults.buttons).flatMap((button) => {
		const clean = sanitizeButton(button);
		return clean ? [clean] : [];
	});
	const activityType = Number(value.activityType);
	return {
		enabled: bool(value.enabled, defaults.enabled),
		clientId: trimStr(value.clientId, defaults.clientId),
		details: limit(trimStr(value.details, defaults.details), 256),
		state: limit(trimStr(value.state, defaults.state), 256),
		activityType: [0, 2, 3, 5].includes(activityType) ? activityType : defaults.activityType,
		showElapsed: bool(value.showElapsed, defaults.showElapsed),
		largeImage: limit(trimStr(value.largeImage, defaults.largeImage), 256),
		largeText: limit(trimStr(value.largeText, defaults.largeText), 128),
		smallImage: limit(trimStr(value.smallImage, defaults.smallImage), 256),
		smallText: limit(trimStr(value.smallText, defaults.smallText), 128),
		buttons: buttons.slice(0, 2),
		updateIntervalSec: Number.isFinite(interval) ? Math.min(3600, Math.max(15, Math.round(interval))) : defaults.updateIntervalSec,
	};
}

/** Hand-edited files and web posts both go through here, so nothing downstream re-checks. */
export function sanitizeWidget(raw: unknown, defaults: WidgetConfig = DEFAULT_WIDGET): WidgetConfig {
	const value = isRecord(raw) ? raw : {};
	const port = Number(value.port);
	return {
		enabled: bool(value.enabled, defaults.enabled),
		port: Number.isFinite(port) ? Math.min(65_535, Math.max(1024, Math.round(port))) : defaults.port,
		key: trimStr(value.key, defaults.key).replace(/\s+/g, "").slice(0, 128),
	};
}

export function sanitizeConfig(raw: unknown, defaults: FlexConfig = DEFAULT_CONFIG): FlexConfig {
	const value = isRecord(raw) ? raw : {};
	const usage = isRecord(value.usage) ? value.usage : {};
	const dirs = Array.isArray(usage.extraSessionDirs) ? usage.extraSessionDirs : defaults.usage.extraSessionDirs;
	return {
		source: value.source === "latest" || value.source === "longest" ? value.source : defaults.source,
		presence: sanitizePresence(value.presence, defaults.presence),
		widget: sanitizeWidget(value.widget, defaults.widget),
		usage: {
			extraSessionDirs: dirs.filter((dir): dir is string => typeof dir === "string" && !!dir.trim()).map((dir) => dir.trim()),
		},
	};
}

export const withGeneratedWidgetKey = (config: FlexConfig): FlexConfig =>
	sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config);

export const flexConfigSchema: ConfigSection<FlexConfig> = {
	parse: (value) => sanitizeConfig(value),
	serialize: (value) => sanitizeConfig(value),
};
defineConfigSection("flex", flexConfigSchema);

/** Read the flex section and the stamp of the same document snapshot. */
export function loadConfigSnapshot(): { config: FlexConfig; stamp: string } {
	const { value, stamp } = readSectionSnapshotSync("flex");
	return { config: value, stamp };
}

export async function saveConfig(config: FlexConfig): Promise<void> {
	await updateSection("flex", sanitizeConfig(config));
}


