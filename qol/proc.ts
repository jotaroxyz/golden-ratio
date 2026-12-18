import { readFileSync } from "node:fs";

export interface ProcessStat {
  readonly state: string;
  readonly pgrp: number;
  readonly startTime: string;
}

export interface SurvivingProcess {
  readonly pid: number;
  readonly startTime: string;
  readonly command?: string;
}

export function readProcessStat(pid: number): ProcessStat | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const close = text.lastIndexOf(")");
  if (close === -1) return undefined;
  const fields = text.slice(close + 2).split(" ");
  const state = fields[0];
  const pgrp = Number(fields[2]);
  const startTime = fields[19];
  if (state === undefined || !Number.isInteger(pgrp) || startTime === undefined) return undefined;
  return { state, pgrp, startTime };
}

export function readProcessCommand(pid: number): string | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const command = raw.split("\0").filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    if (command) return command;
  } catch {
    // Fall through to comm for processes without a readable cmdline.
  }
  try {
    const command = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    return command || undefined;
  } catch {
    return undefined;
  }
}
