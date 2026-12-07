import { statSync } from "node:fs";
import { configPath, readConfig, updateConfig } from "../config.ts";
import type { SessionSource } from "./processes.ts";

const bool = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;
const trimStr = (value: unknown, fallback: string): string => typeof value === "string" ? value.trim() : fallback;

const SECTION = "flex";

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

export type FlexConfig = {
	source: SessionSource;
	presence: PresenceConfig;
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

export const DEFAULT_CONFIG: FlexConfig = {
	source: "latest",
	presence: DEFAULT_PRESENCE,
	usage: { extraSessionDirs: [] },
};

const limit = (value: string, max: number) => value.slice(0, max);

export const isValidClientId = (value: string) => /^\d{15,25}$/.test(value);

function sanitizeButton(value: unknown): Button | undefined {
	if (!value || typeof value !== "object") return;
	const { label, url } = value as Record<string, unknown>;
	if (typeof label !== "string" || typeof url !== "string") return;
	const cleanLabel = limit(label.trim(), 32);
	const cleanUrl = url.trim();
	if (!cleanLabel || !/^https?:\/\/\S+$/i.test(cleanUrl)) return;
	return { label: cleanLabel, url: limit(cleanUrl, 512) };
}

/** Hand-edited files and web posts both go through here, so nothing downstream re-checks. */
export function sanitizePresence(raw: unknown, defaults: PresenceConfig = DEFAULT_PRESENCE): PresenceConfig {
	const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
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

export function sanitizeConfig(raw: unknown, defaults: FlexConfig = DEFAULT_CONFIG): FlexConfig {
	const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const usage = value.usage && typeof value.usage === "object" ? (value.usage as Record<string, unknown>) : {};
	const dirs = Array.isArray(usage.extraSessionDirs) ? usage.extraSessionDirs : defaults.usage.extraSessionDirs;
	return {
		source: value.source === "longest" ? "longest" : value.source === "latest" ? "latest" : defaults.source,
		presence: sanitizePresence(value.presence, defaults.presence),
		usage: {
			extraSessionDirs: dirs.filter((dir): dir is string => typeof dir === "string" && !!dir.trim()).map((dir) => dir.trim()),
		},
	};
}

export const loadConfig = async (): Promise<FlexConfig> => sanitizeConfig((await readConfig())[SECTION]);

export const saveConfig = (config: FlexConfig): Promise<void> => updateConfig(SECTION, sanitizeConfig(config));

export function readConfigStamp(): string {
	try {
		const stat = statSync(configPath());
		return `${stat.mtimeMs}:${stat.size}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}
