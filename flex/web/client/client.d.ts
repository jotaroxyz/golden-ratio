import type { PanelState, PanelModelRow, PanelProjectRow } from "../../panel-state.ts";
import type { SessionScopeId } from "../../session-stats.ts";

type Format = typeof import("./format.js");
export type Period = keyof PanelState["stats"]["periods"];
export type BreakdownRow = PanelModelRow | PanelProjectRow;
export type ReadoutPoint = NonNullable<PanelState["stats"]["allDays"]>[number] & { label?: string };
export type ChartPoint = ReadoutPoint & { label: string; current: boolean };
type PeriodEntry = readonly [Period, string, string];
type MixEntry = readonly ["cacheRead" | "input" | "output" | "cacheWrite" | "reasoning", string, string];
interface Elements extends
	Record<"models" | "models-head" | "windows" | "session-tools" | "session-breakdown" | "session-breakdown-head", HTMLTableSectionElement>,
	Record<"models-toggle" | "reconnect" | "session-tools-toggle", HTMLButtonElement>,
	Record<"axis-left" | "axis-right" | "breakdown-count" | "breakdown-margin-note" | "chart" | "chart-axis" | "chart-margin-note" | "chart-readout" | "chart-summary" | "chart-wrap" | "guide-max" | "guide-mid" | "heatmap-wrap" | "mix-bar" | "mix-grid" | "mix-title" | "mix-total" | "models-more" | "periods" | "proc-count" | "records" | "rhythm-wrap" | "session" | "windows-wrap" | "page-sessions" | "session-periods" | "session-counts" | "session-hero-count" | "session-hero-cost" | "session-hero-sub" | "session-hero-tokens" | "session-shape-note" | "session-records" | "session-tools-count" | "session-tools-more" | "session-breakdown-note" | "session-breakdown-count" | "session-list" | "session-list-count" | "session-cf" | "session-cf-meta", HTMLElement> {}

// scripts share these bindings inside the page assembler's strict iife.
declare global {
	let state: PanelState | null;
	let activePeriod: Period;
	let chartType: "bars" | "cumulative" | "heatmap" | "rhythm";
	let breakdownView: "models" | "projects";
	let showAllModels: boolean;
	let activeSessionScope: SessionScopeId;
	let sessionBreakdownView: "models" | "projects";
	let showAllSessionTools: boolean;
	let expandedSessionId: string;
	const sourceRadios: HTMLInputElement[];
	const sessionBreakdownRadios: HTMLInputElement[];
	const reducedMotion: MediaQueryList;
	const BAR_ZERO_RATIO: number;
	const RH_ZERO_RATIO: number;
	const PERIOD_META: readonly [PeriodEntry, PeriodEntry, PeriodEntry, PeriodEntry];
	const MIX_BUCKETS: readonly MixEntry[];
	const $: <Id extends keyof Elements>(id: Id) => Elements[Id];
	const el: <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className?: string, text?: string | number) => HTMLElementTagNameMap[Tag];
	const syncInk: (container: HTMLElement, target: Element | null, animate?: boolean) => void;
	const updateHero: (animate?: boolean) => void;
	const renderModels: typeof import("./models.js").renderModels;
	const renderSessions: () => void;
	const renderSessionScope: () => void;
	const renderSessionTools: () => void;
	const renderSessionBreakdown: () => void;
	const renderSessionList: () => void;
	const num: Format["num"];
	const full: Format["full"];
	const grouped: Format["grouped"];
	const compact: Format["compact"];
	const cost: Format["cost"];
	const duration: Format["duration"];
	const parseLocalIso: Format["parseLocalIso"];
	const heatmapLevel: Format["heatmapLevel"];
	const buildHeatmapSlots: Format["buildHeatmapSlots"];
	const RANGE_META: typeof import("./charts.js").RANGE_META;
}
