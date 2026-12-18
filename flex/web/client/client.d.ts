import type { PanelState, PanelModelRow, PanelProjectRow } from "../../panel-state.ts";
import type { SessionScopeId } from "../../session-stats.ts";

type Format = typeof import("./format.js");
type Charts = typeof import("./charts.js");
type Models = typeof import("./models.js");
type Sessions = typeof import("./sessions.js");
type Presence = typeof import("./presence.js");
type Card = typeof import("./card.js");
export type Period = keyof PanelState["stats"]["periods"];
export type BreakdownRow = PanelModelRow | PanelProjectRow;
export type ReadoutPoint = NonNullable<PanelState["stats"]["allDays"]>[number] & { label?: string };
export type ChartPoint = ReadoutPoint & { label: string; current: boolean };
export type PresenceForm = {
	enabled: boolean;
	clientId: string;
	details: string;
	state: string;
	activityType: number;
	showElapsed: boolean;
	largeImage: string;
	largeText: string;
	smallImage: string;
	smallText: string;
	buttons: { label: string; url: string }[];
	updateIntervalSec: number;
};
export type PanelApiResult = PanelState & { ok?: boolean; error?: string; key?: string };
export interface Elements extends
	Record<"models" | "models-head" | "windows" | "session-tools" | "session-breakdown" | "session-breakdown-head", HTMLTableSectionElement>,
	Record<"models-toggle" | "reconnect" | "session-tools-toggle" | "nav-prev" | "nav-next" | "export-card" | "reload" | "save" | "card-close" | "card-copy" | "card-download" | "widget-regenerate", HTMLButtonElement>,
	Record<"details" | "state", HTMLTextAreaElement>,
	Record<"largeImage" | "largeText" | "smallImage" | "smallText" | "btn1Label" | "btn1Url" | "btn2Label" | "btn2Url" | "clientId" | "widget-enabled" | "widget-port" | "widget-key" | "widget-url", HTMLInputElement>,
	Record<"card-canvas", HTMLCanvasElement>,
	Record<"card-modal", HTMLDivElement>,
	Record<"axis-left" | "axis-right" | "breakdown-count" | "card-status" | "breakdown-margin-note" | "cf-config" | "cf-meta" | "chart" | "chart-axis" | "chart-margin-note" | "chart-readout" | "chart-summary" | "chart-wrap" | "chips" | "client-callout" | "guide-max" | "guide-mid" | "heatmap-wrap" | "hero-cents" | "hero-cost" | "hero-full" | "hero-tokens" | "mix" | "mix-bar" | "mix-grid" | "mix-title" | "mix-total" | "models-more" | "page-presence" | "page-sessions" | "page-usage" | "pages" | "periods" | "presence-error" | "presence-pill" | "presence-text" | "preview-assets" | "preview-buttons" | "preview-details" | "preview-empty" | "preview-state" | "preview-time" | "preview-verb" | "proc-count" | "records" | "rhythm-wrap" | "save-status" | "savebar" | "seg-chart-type" | "session" | "session-cf" | "session-cf-meta" | "session-counts" | "session-hero-cost" | "session-hero-count" | "session-hero-sub" | "session-hero-tokens" | "session-list" | "session-list-count" | "session-periods" | "session-records" | "session-shape-note" | "session-time" | "session-tools-count" | "session-tools-more" | "session-breakdown-count" | "session-breakdown-note" | "windows-wrap" | "widget-status", HTMLElement> {}

// Scripts share these bindings inside the page assembler's strict iife.
declare global {
	const renderSessionBreakdown: () => void;
	const renderSessionTools: () => void;
	const token: string;
	const $: <Id extends keyof Elements>(id: Id) => Elements[Id];
	const fields: HTMLInputElement[];
	const targets: (HTMLInputElement | HTMLTextAreaElement)[];
	const radios: HTMLInputElement[];
	const sourceRadios: HTMLInputElement[];
	const chartTypeRadios: HTMLInputElement[];
	const breakdownRadios: HTMLInputElement[];
	const sessionBreakdownRadios: HTMLInputElement[];
	const pageTabsNav: HTMLElement | null;
	const pageTabs: HTMLButtonElement[];
	const pageViews: HTMLElement[];
	const reducedMotion: MediaQueryList;
	const PAGE_META: { id: string; title: string; hash: string }[];
	const CHART_TYPES: Set<string>;
	const BAR_ZERO_RATIO: number;
	const RH_ZERO_RATIO: number;
	const api: (path: string, body?: unknown) => Promise<PanelApiResult>;
	const el: <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className?: string, text?: string | number) => HTMLElementTagNameMap[Tag];
	const syncInk: (container: Element | null, target: Element | null, animate?: boolean) => void;
	const syncSegInk: (seg: Element | null, animate?: boolean) => void;
	const syncAllInks: (animate?: boolean) => void;
	const updateEdgeNav: (id: "nav-prev" | "nav-next", meta?: { id: string; title: string; hash: string }) => void;
	const applyPage: (index: number, animate: boolean) => void;
	const setBar: (kind: string, message: string) => void;
	const edit: () => void;
	const readForm: () => PresenceForm;
	const writeForm: (config: Partial<PresenceForm> | Record<string, unknown>) => void;
	const substitute: (template: unknown, maxLen?: number) => string;
	const PERIOD_META: readonly [readonly [Period, string, string], readonly [Period, string, string], readonly [Period, string, string], readonly [Period, string, string]];
	const MIX_BUCKETS: readonly (readonly ["cacheRead" | "input" | "output" | "cacheWrite" | "reasoning", string, string])[];
	const updateHero: (animate?: boolean) => void;
	let state: PanelState | null;
	let currentPage: number;
	let activePeriod: Period;
	let chartType: "bars" | "cumulative" | "heatmap" | "rhythm";
	let breakdownView: "models" | "projects";
	let showAllModels: boolean;
	let activeSessionScope: SessionScopeId;
	let sessionBreakdownView: "models" | "projects";
	let showAllSessionTools: boolean;
	let expandedSessionId: string;
	let initialLoaded: boolean;
	let lastTarget: HTMLInputElement | HTMLTextAreaElement;
	let dirty: boolean;
	let saving: boolean;
	let editGeneration: number;
	let shown: { details: string; state: string };
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	const RANGE_META: Charts["RANGE_META"];
	const renderMix: Charts["renderMix"];
	const renderLedger: Charts["renderLedger"];
	const renderRecords: Charts["renderRecords"];
	const renderChart: Charts["renderChart"];
	const renderModels: Models["renderModels"];
	const renderSource: Models["renderSource"];
	const renderSession: Models["renderSession"];
	const renderSessions: Sessions["renderSessions"];
	const renderPresence: Presence["renderPresence"];
	const renderPreview: Presence["renderPreview"];
	const elapsed: Presence["elapsed"];
	const renderChips: Presence["renderChips"];
	const readWidget: Presence["readWidget"];
	const writeWidgetForm: Presence["writeWidgetForm"];
	const renderWidget: Presence["renderWidget"];
	const renderFlexCard: Card["renderFlexCard"];
	const num: Format["num"];
	const full: Format["full"];
	const grouped: Format["grouped"];
	const percent: Format["percent"];
	const compact: Format["compact"];
	const cost: Format["cost"];
	const cents: Format["cents"];
	const clock: Format["clock"];
	const duration: Format["duration"];
	const localDateKey: Format["localDateKey"];
	const parseLocalIso: Format["parseLocalIso"];
	const heatmapLevel: Format["heatmapLevel"];
	const buildHeatmapSlots: Format["buildHeatmapSlots"];
	const substituteTemplate: Format["substituteTemplate"];
}
