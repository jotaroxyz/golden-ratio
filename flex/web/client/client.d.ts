import type { PresenceConfig, WidgetConfig } from "../../config.ts";
import type { PanelState, PanelModelRow, PanelProjectRow } from "../../panel-state.ts";
import type { SessionScopeId } from "../../session-stats.ts";

export type Period = keyof PanelState["stats"]["periods"];
export type ChartType = "bars" | "cumulative" | "heatmap" | "rhythm";
export type BreakdownView = "models" | "projects";
export type ReadoutPoint = NonNullable<PanelState["stats"]["allDays"]>[number] & { label?: string };
export type ChartPoint = ReadoutPoint & { label: string; current: boolean };
export type PresenceForm = PresenceConfig;
export type WidgetForm = WidgetConfig;
export type PanelStateResponse = PanelState;
export type SaveResponse = { ok: boolean; error?: string };
export type SourceResponse = { ok: boolean; error?: string };
export type WidgetResponse = { ok: boolean; error?: string; key?: string };
export type ReconnectResponse = { ok: boolean };
export type Store = {
	panel: PanelState | null; currentPage: number;
	activePeriod: Period; chartType: ChartType;
	breakdownView: BreakdownView; showAllModels: boolean;
	activeSessionScope: SessionScopeId; sessionBreakdownView: BreakdownView; showAllSessionTools: boolean;
	expandedSessionId: string; initialLoaded: boolean;
	lastTarget: HTMLInputElement | HTMLTextAreaElement | null;
	dirty: boolean; saving: boolean; editGeneration: number; dirtyFields: Map<string, number>;
	shown: { details: string; state: string };
	hideTimer: ReturnType<typeof setTimeout> | undefined;
	heroAnim: { raf: number; tokens: number; cost: number; initialized: boolean };
};
export type Ui = ReturnType<typeof import("./ui.js").createUi>;
export type BreakdownItem = { total: number; cost: number; messages: number; sessions?: number; toolCalls?: number };
export type BreakdownColumn = { label: string; className: string; text: (item: BreakdownItem, total: number) => string };
export type PageContext = {
	env: FlexEnv; store: Store; ui: Ui;
	api: ReturnType<typeof import("./api.js").createApi>;
	reportError: (error: unknown) => void; loadState: (keepForm?: boolean) => Promise<void>; invalidateState: () => void;
};
export type DashboardPage = {
	id: string;
	label: string;
	title: string;
	hash: string;
	viewId: ElementId;
	render(firstLoad: boolean): void;
	bind(): void;
	writeConfig?(panel: PanelState): void;
	readConfig?(): Record<string, unknown>;
	tick?(): void;
};
type ResizeObserverLike = {
	observe(target: Element): void;
	disconnect(): void;
};
export type FlexEnv = {
	document: Document;
	window: Window & { ResizeObserver?: new (callback: () => void) => ResizeObserverLike };
	location: Location;
	history: History;
	localStorage: Storage;
	fetch: typeof fetch;
	URL: typeof URL;
	URLSearchParams: typeof URLSearchParams;
	Blob: typeof Blob;
	ClipboardItem?: typeof ClipboardItem;
	navigator: Navigator;
	getComputedStyle: typeof getComputedStyle;
	performance: Performance;
	requestAnimationFrame: (callback: FrameRequestCallback) => number;
	cancelAnimationFrame: (id: number) => void;
	setTimeout: typeof setTimeout;
	clearTimeout: typeof clearTimeout;
	setInterval: typeof setInterval;
};
export interface Elements extends
	Record<"models" | "models-head" | "windows" | "session-tools" | "session-breakdown" | "session-breakdown-head", HTMLTableSectionElement>,
	Record<"models-toggle" | "reconnect" | "session-tools-toggle" | "nav-prev" | "nav-next" | "export-card" | "reload" | "save" | "card-close" | "card-copy" | "card-download" | "widget-regenerate", HTMLButtonElement>,
	Record<"details" | "state", HTMLTextAreaElement>,
	Record<"largeImage" | "largeText" | "smallImage" | "smallText" | "btn1Label" | "btn1Url" | "btn2Label" | "btn2Url" | "clientId" | "enabled" | "showElapsed" | "updateIntervalSec" | "sessionSwitchIntervalSec" | "widget-enabled" | "widget-port" | "widget-key" | "widget-url", HTMLInputElement>,
	Record<"card-canvas", HTMLCanvasElement>,
	Record<"card-modal", HTMLDivElement>,
	Record<"axis-left" | "axis-right" | "breakdown-count" | "card-status" | "breakdown-margin-note" | "cf-config" | "cf-meta" | "chart" | "chart-axis" | "chart-margin-note" | "chart-readout" | "chart-summary" | "chart-wrap" | "chips" | "client-callout" | "guide-max" | "guide-mid" | "heatmap-wrap" | "hero-cents" | "hero-cost" | "hero-full" | "hero-tokens" | "mix" | "mix-bar" | "mix-grid" | "mix-title" | "mix-total" | "page-presence" | "page-sessions" | "page-usage" | "pages" | "periods" | "presence-error" | "presence-pill" | "presence-text" | "preview-assets" | "preview-buttons" | "preview-details" | "preview-empty" | "preview-state" | "preview-time" | "preview-verb" | "proc-count" | "records" | "rhythm-wrap" | "save-status" | "savebar" | "session" | "session-cf" | "session-cf-meta" | "session-counts" | "session-hero-cost" | "session-hero-count" | "session-hero-sub" | "session-hero-tokens" | "session-list" | "session-list-count" | "session-periods" | "session-records" | "session-shape-note" | "session-time" | "session-tools-count" | "session-breakdown-count" | "session-breakdown-note" | "windows-wrap" | "widget-status", HTMLElement> {}
export type ElementId = keyof Elements;
export type { PanelState, SessionScopeId, PanelModelRow, PanelProjectRow };
