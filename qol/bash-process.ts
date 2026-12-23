import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, readdirSync, readFileSync, statSync } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  createLocalBashOperations,
  getPackageDir,
  getShellConfig,
  type BashOperations,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createShellOutput, withShellOutput } from "./output.ts";
import { MAX_TIMEOUT_MS } from "./shell-args.ts";
import { singleLine } from "../tui/text.ts";

const TIMING = { exitOutputGraceMs: 100, sigintGraceMs: 2000, pollIntervalMs: 50, maxPollIntervalMs: 250 } as const;
const JOB_MARKER_ENV = "GOLDEN_RATIO_BASH_JOB";

export interface BackgroundJob {
  readonly pgid: number;
  readonly command: string;
  readonly members: readonly {
    readonly pid: number;
    readonly startTime: string;
    readonly command?: string;
  }[];
}
export interface BackgroundJobs {
  add(this: void, job: BackgroundJob): void;
  list(): BackgroundJob[];
  /** Kill every tracked job and return how many processes were killed. */
  killAll(): number;
  /** Kill the job owning `pid` and return how many processes were killed, or undefined when not found. */
  kill(pid: number): number | undefined;
}

type ProcRead = { ok: true; text: string | undefined } | { ok: false };

function vanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH" || code === "ENOTDIR";
}

function readProcResult(path: string): ProcRead {
  try {
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (error) {
    return vanished(error) ? { ok: true, text: undefined } : { ok: false };
  }
}

async function readProcAsyncResult(path: string): Promise<ProcRead> {
  try {
    return { ok: true, text: await readFile(path, "utf8") };
  } catch (error) {
    return vanished(error) ? { ok: true, text: undefined } : { ok: false };
  }
}

type ProcessStat = {
  state: string;
  ppid: number;
  pgrp: number;
  session: number;
  tpgid: number;
  startTime: string;
};
type ProcessEntry = { pid: number; stat: ProcessStat };

function parseProcessStat(text: string | undefined): ProcessStat | undefined {
  if (!text) return undefined;
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = text.slice(close + 2).split(" ");
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const tpgid = Number(fields[5]);
  const startTime = fields[19];
  return state !== undefined && startTime !== undefined
    && Number.isInteger(ppid) && Number.isInteger(pgrp) && Number.isInteger(session) && Number.isInteger(tpgid)
    ? { state, ppid, pgrp, session, tpgid, startTime }
    : undefined;
}

function readStatResult(pid: number): { ok: true; stat: ProcessStat | undefined } | { ok: false } {
  const result = readProcResult(`/proc/${pid}/stat`);
  return result.ok ? { ok: true, stat: parseProcessStat(result.text) } : { ok: false };
}

async function readStatAsyncResult(pid: number): Promise<{ ok: true; stat: ProcessStat | undefined } | { ok: false }> {
  const result = await readProcAsyncResult(`/proc/${pid}/stat`);
  return result.ok ? { ok: true, stat: parseProcessStat(result.text) } : { ok: false };
}

export function readProcessStat(pid: number): ProcessStat | undefined {
  const result = readStatResult(pid);
  return result.ok ? result.stat : undefined;
}

function processList(): ProcessEntry[] | undefined {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return undefined;
  }
  const entries: ProcessEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const result = readStatResult(pid);
    if (!result.ok) return undefined;
    if (result.stat !== undefined) entries.push({ pid, stat: result.stat });
  }
  return entries;
}

export function processGroupMembers(groupPid: number) {
  return (processList() ?? []).filter(({ stat }) => stat.pgrp === groupPid);
}

async function processListAsync(): Promise<ProcessEntry[] | undefined> {
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return undefined;
  }
  const pids = names.filter((entry) => /^\d+$/.test(entry)).map(Number);
  const entries: ProcessEntry[] = [];
  const scan = { failed: false, next: 0 };
  const worker = async () => {
    while (!scan.failed && scan.next < pids.length) {
      const pid = pids[scan.next++]!;
      const result = await readStatAsyncResult(pid);
      if (!result.ok) {
        scan.failed = true;
        return;
      }
      if (result.stat !== undefined) entries.push({ pid, stat: result.stat });
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, pids.length) }, worker));
  return scan.failed ? undefined : entries;
}

export function isSameLiveProcess(pid: number, pgrp: number, startTime: string): boolean {
  const stat = readProcessStat(pid);
  return stat !== undefined && stat.pgrp === pgrp && stat.startTime === startTime && stat.state !== "Z";
}

async function isSameLiveProcessAsync(pid: number, pgrp: number, startTime: string): Promise<boolean> {
  const result = await readStatAsyncResult(pid);
  const stat = result.ok ? result.stat : undefined;
  return stat !== undefined && stat.pgrp === pgrp && stat.startTime === startTime && stat.state !== "Z";
}

export function killQuietly(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    // The process or process group already exited or cannot be signalled.
    return false;
  }
}

function readCommand(pid: number): string | undefined {
  const cmdline = readProcResult(`/proc/${pid}/cmdline`);
  const text = cmdline.ok ? cmdline.text : undefined;
  return text?.replace(/\0+/g, " ").replace(/\s+/g, " ").trim() ||
    (() => {
      const comm = readProcResult(`/proc/${pid}/comm`);
      return comm.ok ? comm.text?.trim() || undefined : undefined;
    })();
}

async function readCommandAsync(pid: number): Promise<string | undefined> {
  const cmdline = await readProcAsyncResult(`/proc/${pid}/cmdline`);
  const text = cmdline.ok ? cmdline.text : undefined;
  const command = text?.replace(/\0+/g, " ").replace(/\s+/g, " ").trim();
  if (command) return command;
  const comm = await readProcAsyncResult(`/proc/${pid}/comm`);
  return comm.ok ? comm.text?.trim() || undefined : undefined;
}

function isLive(state: string): boolean {
  return state !== "Z" && state !== "X";
}

interface Anchor {
  pid: number;
  startTime: string | undefined;
  command?: string;
}
type JobMember = BackgroundJob["members"][number];
interface TrackedJob {
  pgid: number;
  command: string;
  anchors: Anchor[];
  members: JobMember[];
}
interface LiveMember {
  pid: number;
  startTime: string;
  command?: string;
}
interface RetainedProcess {
  pid: number;
  startTime: string;
  pgid: number;
}

function anchorFor(member: JobMember | { pid: number; startTime: string; command?: string }): Anchor {
  return { pid: member.pid, startTime: member.startTime, ...(member.command === undefined ? {} : { command: member.command }) };
}

function liveGroupMap(entries: readonly ProcessEntry[], pgids: ReadonlySet<number>): Map<number, ProcessEntry[]> {
  const groups = new Map<number, ProcessEntry[]>();
  for (const entry of entries) {
    const { pid, stat } = entry;
    if (!isLive(stat.state) || stat.pgrp <= 0 || !pgids.has(stat.pgrp)) continue;
    const members = groups.get(stat.pgrp) ?? [];
    members.push({ pid, stat });
    groups.set(stat.pgrp, members);
  }
  return groups;
}

export function createBackgroundJobs(): BackgroundJobs {
  const jobs = new Map<number, TrackedJob>();

  const leaderAnchorFor = (job: BackgroundJob): Anchor => {
    const supplied = job.members.find((member) => member.pid === job.pgid);
    if (supplied) return anchorFor(supplied);
    const stat = readProcessStat(job.pgid);
    return stat?.pgrp === job.pgid
      ? { pid: job.pgid, startTime: stat.startTime, command: readCommand(job.pgid) }
      : { pid: job.pgid, startTime: undefined };
  };

  const scanJob = (job: TrackedJob, groups: Map<number, ProcessEntry[]>, loadCommands: boolean) => {
    if (!Number.isSafeInteger(job.pgid) || job.pgid <= 0) return undefined;
    const group = groups.get(job.pgid) ?? [];
    if (group.length === 0) return undefined;
    const liveByPid = new Map(group.map(({ pid, stat }) => [pid, stat]));
    for (const anchor of job.anchors) {
      // Only the group leader proves group identity. A recycled non-leader pid is a stale slot, not a conflict.
      if (anchor.pid !== job.pgid) continue;
      const live = liveByPid.get(anchor.pid);
      if (live !== undefined && (anchor.startTime === undefined || live.startTime !== anchor.startTime)) return undefined;
    }
    const knownCommands = new Map<string, string | undefined>();
    for (const anchor of job.anchors) if (anchor.startTime !== undefined) knownCommands.set(`${anchor.pid}:${anchor.startTime}`, anchor.command);
    for (const member of job.members) knownCommands.set(`${member.pid}:${member.startTime}`, member.command);
    const live: LiveMember[] = group.map(({ pid, stat }) => {
      const key = `${pid}:${stat.startTime}`;
      const command = knownCommands.get(key) ?? (loadCommands ? readCommand(pid) : undefined);
      return { pid, startTime: stat.startTime, ...(command === undefined ? {} : { command }) };
    });
    // Only live members anchor the group from now on; stale non-leader PIDs are recyclable slots.
    job.anchors = live.map(anchorFor);
    job.members = live;
    return live;
  };

  const prune = (loadCommands: boolean): { jobs: { job: TrackedJob; members: LiveMember[] }[]; complete: boolean } => {
    if (jobs.size === 0) return { jobs: [], complete: true };
    const entries = processList();
    if (entries === undefined) {
      // A failed scan is not an empty process table: keep every tracked job intact.
      return { jobs: [...jobs.values()].map((job) => ({ job, members: job.members })), complete: false };
    }
    const groups = liveGroupMap(entries, new Set(jobs.keys()));
    const liveJobs: { job: TrackedJob; members: LiveMember[] }[] = [];
    for (const [pgid, job] of jobs) {
      const live = scanJob(job, groups, loadCommands);
      if (live === undefined) jobs.delete(pgid);
      else liveJobs.push({ job, members: live });
    }
    return { jobs: liveJobs, complete: true };
  };

  const killJob = (job: TrackedJob): { killed: number; done: boolean } => {
    const entries = processList();
    if (entries === undefined) return { killed: 0, done: false };
    const group = entries.filter(({ stat }) => stat.pgrp === job.pgid && isLive(stat.state));
    if (group.length === 0) return { killed: 0, done: true };
    const leaderAnchor = job.anchors.find((anchor) => anchor.pid === job.pgid);
    const liveLeader = group.find(({ pid }) => pid === job.pgid);
    if (leaderAnchor && liveLeader && (leaderAnchor.startTime === undefined || leaderAnchor.startTime !== liveLeader.stat.startTime)) {
      return { killed: 0, done: true };
    }
    // Re-verify one identity anchor immediately before the group signal so a recycled pgid is never killed.
    const witness = group.find(({ pid, stat }) =>
      job.anchors.some((anchor) => anchor.startTime === stat.startTime && anchor.pid === pid));
    if (!witness || !isSameLiveProcess(witness.pid, job.pgid, witness.stat.startTime)) {
      return { killed: 0, done: false };
    }
    if (killQuietly(-job.pgid, "SIGKILL")) return { killed: group.length, done: true };
    let killed = 0;
    let complete = true;
    for (const { pid, stat } of group) {
      if (!isSameLiveProcess(pid, job.pgid, stat.startTime)) continue;
      if (killQuietly(pid, "SIGKILL")) killed++;
      else complete = false;
    }
    return { killed, done: complete };
  };

  return {
    add(job) {
      prune(false);
      const existing = jobs.get(job.pgid);
      const anchorsByPid = new Map<number, Anchor>();
      for (const anchor of existing?.anchors ?? []) anchorsByPid.set(anchor.pid, anchor);
      for (const anchor of job.members.map(anchorFor)) anchorsByPid.set(anchor.pid, anchor);
      const leader = leaderAnchorFor(job);
      const currentLeader = anchorsByPid.get(job.pgid);
      if (!currentLeader || currentLeader.startTime === undefined) anchorsByPid.set(job.pgid, leader);
      const membersByKey = new Map<string, JobMember>();
      for (const member of [...(existing?.members ?? []), ...job.members]) {
        membersByKey.set(`${member.pid}:${member.startTime}`, member);
      }
      jobs.set(job.pgid, {
        pgid: job.pgid,
        command: job.command,
        anchors: [...anchorsByPid.values()],
        members: [...membersByKey.values()],
      });
    },
    list() {
      return prune(true).jobs.map(({ job, members }) => ({
        pgid: job.pgid,
        command: job.command,
        members: members.map((member) => ({ ...member })),
      }));
    },
    killAll() {
      const { jobs: liveJobs } = prune(false);
      let killed = 0;
      for (const { job } of liveJobs) {
        const result = killJob(job);
        killed += result.killed;
        if (result.done) jobs.delete(job.pgid);
      }
      return killed;
    },
    kill(pid) {
      for (const { job, members } of prune(false).jobs) {
        if (!members.some((member) => member.pid === pid)) continue;
        const result = killJob(job);
        if (result.done) jobs.delete(job.pgid);
        return result.killed;
      }
    },
  };
}

export function registerJobsCommand(pi: ExtensionAPI, jobs: BackgroundJobs): void {
  pi.registerCommand("jobs", {
    description: "list or kill background jobs",
    async handler(args, ctx) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) {
        const lines = jobs.list().flatMap((job) => job.members.map((member) => {
          const line = singleLine(member.command ?? job.command);
          return `  ${member.pid} ${line.length > 160 ? `${line.slice(0, 159)}…` : line}`;
        }));
        ctx.ui.notify(
          lines.length ? `${lines.length} background process${lines.length === 1 ? "" : "es"}:\n${lines.join("\n")}` : "no background jobs",
          "info",
        );
      } else if (tokens[0] !== "kill" || tokens.length > 2) {
        ctx.ui.notify("usage: /jobs [kill [pid]]", "warning");
      } else if (tokens.length === 1) {
        const killed = jobs.killAll();
        ctx.ui.notify(killed === 0 ? "no background jobs" : `killed ${killed} background process${killed === 1 ? "" : "es"}`, "info");
      } else {
        const pid = Number(tokens[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0) ctx.ui.notify(`invalid pid: ${singleLine(tokens[1])}`, "warning");
        else {
          const killed = jobs.kill(pid);
          ctx.ui.notify(
            killed === undefined
              ? `no background job with pid ${pid}`
              : `killed background job ${pid}${killed > 1 ? ` (${killed} processes)` : ""}`,
            killed === undefined ? "warning" : "info",
          );
        }
      }
      return Promise.resolve();
    },
  });
}

function findExecutable(name: string, pathValue: string | undefined): string | undefined {
  if (name.includes("/")) {
    try {
      accessSync(name, fsConstants.X_OK);
      return name;
    } catch {
      return undefined;
    }
  }
  for (const directory of (pathValue ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return undefined;
}

let jobControlScript: string | undefined;

async function resolveJobControlScript(): Promise<string | undefined> {
  if (jobControlScript !== undefined) return jobControlScript;
  const candidate = findExecutable("script", process.env.PATH);
  if (candidate === undefined) return undefined;
  const ok = await new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof spawn> | undefined;
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child?.kill("SIGKILL"); } catch {}
      finish(false);
    }, 2000);
    try {
      child = spawn(candidate, ["-q", "-e", "-c", ":", "/dev/null"], { stdio: "ignore", windowsHide: true });
      child.once("error", () => finish(false));
      child.once("close", (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
  // Only a working probe is cached; transient failures retry on the next command.
  if (ok) jobControlScript = candidate;
  return ok ? candidate : undefined;
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

function jobControlCommand(
  shell: { shell: string; args: string[] },
  command: string,
  targetShellEnv: string | undefined,
  marker: string,
): string {
  const wrapped = `{\n${command}\n} >&4 2>&5 </dev/null 4>&- 5>&-`;
  const restore = targetShellEnv === undefined ? "unset SHELL;" : `SHELL=${shellQuote(targetShellEnv)}; export SHELL;`;
  const invocation = [shell.shell, "-m", ...shell.args, wrapped].map(shellQuote).join(" ");
  return `${restore} ${JOB_MARKER_ENV}=${shellQuote(marker)}; export ${JOB_MARKER_ENV}; printf '%s\\n' "$$" >&3; exec 3>&-; exec ${invocation}`;
}

function foregroundGroup(entries: readonly ProcessEntry[], sessionId: number): number | undefined {
  for (const { stat } of entries) {
    if (stat.session === sessionId && isLive(stat.state) && stat.tpgid > 0) return stat.tpgid;
  }
}

async function ignoresSigint(pid: number): Promise<boolean> {
  const result = await readProcAsyncResult(`/proc/${pid}/status`);
  if (!result.ok || result.text === undefined) return true;
  const mask = /^SigIgn:\s*([0-9a-fA-F]+)/m.exec(result.text)?.[1];
  // Unknown process state must not stall termination for the whole grace period.
  return mask === undefined || (BigInt(`0x${mask}`) & 2n) !== 0n;
}

function childPids(pid: number): number[] {
  const result = readProcResult(`/proc/${pid}/task/${pid}/children`);
  if (!result.ok || result.text === undefined) return [];
  return result.text.trim().split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

function descendantProcesses(rootPid: number): { pid: number; pgrp: number | undefined; depth: number }[] {
  const descendants: { pid: number; pgrp: number | undefined; depth: number }[] = [];
  const seen = new Set<number>([rootPid]);
  let frontier = [rootPid];
  for (let depth = 1; frontier.length > 0 && depth < 32; depth++) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of childPids(parent)) {
        if (seen.has(child)) continue;
        seen.add(child);
        descendants.push({ pid: child, pgrp: readProcessStat(child)?.pgrp, depth });
        next.push(child);
      }
    }
    frontier = next;
  }
  return descendants;
}

function fallbackGroups(rootPid: number, extra: number[] = []): Set<number> {
  const groups = new Set<number>(extra.filter((pid) => pid > 0));
  const tpgid = readProcessStat(rootPid)?.tpgid;
  if (tpgid !== undefined && tpgid > 0) groups.add(tpgid);
  for (const descendant of descendantProcesses(rootPid)) {
    if (descendant.pgrp !== undefined && descendant.pgrp > 0) groups.add(descendant.pgrp);
  }
  return groups;
}

async function terminateForeground(sessionId: number, spawnGroupPid: number, jobControl: boolean): Promise<Set<number>> {
  const killedGroups = new Set<number>();
  if (!jobControl || process.platform !== "linux") {
    killedGroups.add(spawnGroupPid);
    if (!killQuietly(-spawnGroupPid, "SIGKILL")) killQuietly(spawnGroupPid, "SIGKILL");
    return killedGroups;
  }
  const initialSnapshot = await processListAsync();
  if (initialSnapshot === undefined) {
    // Incomplete scan: fall back to the terminal foreground group and child groups instead of giving up.
    for (const group of fallbackGroups(sessionId, [spawnGroupPid, sessionId])) {
      killedGroups.add(group);
      killQuietly(-group, "SIGKILL");
    }
    killQuietly(sessionId, "SIGKILL");
    return killedGroups;
  }
  const detectedForeground = foregroundGroup(initialSnapshot, sessionId);
  const initialForeground = detectedForeground ?? sessionId;
  if (initialForeground !== sessionId) killQuietly(-initialForeground, "SIGINT");
  killQuietly(sessionId, "SIGINT");
  const deadline = Date.now() + TIMING.sigintGraceMs;
  let interval: number = TIMING.pollIntervalMs;
  let snapshot = initialSnapshot;
  while (true) {
    const refreshed = await processListAsync();
    if (refreshed !== undefined) snapshot = refreshed;
    const currentForeground = foregroundGroup(snapshot, sessionId);
    const liveTargets = snapshot.filter(({ pid, stat }) => {
      if (stat.session !== sessionId || !isLive(stat.state)) return false;
      if (pid === sessionId) return true;
      return stat.pgrp === initialForeground || (currentForeground !== undefined && stat.pgrp === currentForeground);
    });
    if (liveTargets.length === 0) break;
    const ignored = await Promise.all(liveTargets.map(({ pid }) => ignoresSigint(pid)));
    if (ignored.every(Boolean)) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(interval, remaining));
    interval = Math.min(interval * 2, TIMING.maxPollIntervalMs);
  }
  const currentForeground = foregroundGroup(snapshot, sessionId) ?? initialForeground;
  for (const group of new Set([initialForeground, currentForeground])) {
    if (group <= 0) continue;
    killedGroups.add(group);
    killQuietly(-group, "SIGKILL");
  }
  if (!killedGroups.has(sessionId)) killQuietly(sessionId, "SIGKILL");
  const candidates = snapshot.filter(({ pid, stat }) =>
    stat.session === sessionId && isLive(stat.state) && (pid === sessionId || killedGroups.has(stat.pgrp)));
  const verified = await Promise.all(candidates.map(async ({ pid, stat }) =>
    await isSameLiveProcessAsync(pid, stat.pgrp, stat.startTime) ? pid : undefined));
  for (const pid of verified) if (pid !== undefined) killQuietly(pid, "SIGKILL");
  return killedGroups;
}

function descendantEntries(entries: readonly ProcessEntry[], rootPid: number): { entry: ProcessEntry; depth: number }[] {
  const children = new Map<number, ProcessEntry[]>();
  for (const entry of entries) {
    const list = children.get(entry.stat.ppid) ?? [];
    list.push(entry);
    children.set(entry.stat.ppid, list);
  }
  const descendants: { entry: ProcessEntry; depth: number }[] = [];
  const seen = new Set<number>([rootPid]);
  let frontier = [rootPid];
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        descendants.push({ entry: child, depth });
        next.push(child.pid);
      }
    }
    frontier = next;
  }
  return descendants;
}

async function killTreeFromRoot(rootPid: number, marker: string, minStartTime: string | undefined): Promise<void> {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const entries = await processListAsync();
    if (entries === undefined) {
      for (const descendant of descendantProcesses(rootPid).sort((left, right) => right.depth - left.depth)) {
        if (descendant.pgrp !== undefined && descendant.pgrp > 0) killQuietly(-descendant.pgrp, "SIGKILL");
        killQuietly(descendant.pid, "SIGKILL");
      }
      if (!killQuietly(-rootPid, "SIGKILL")) killQuietly(rootPid, "SIGKILL");
      return;
    }
    const byAncestry = new Map<number, ProcessEntry>();
    for (const { entry } of descendantEntries(entries, rootPid)) byAncestry.set(entry.pid, entry);
    const candidates = entries.filter((entry) =>
      entry.pid !== rootPid
      && isLive(entry.stat.state)
      && !byAncestry.has(entry.pid)
      && startedAtOrAfter(entry.stat, minStartTime));
    const marked = await Promise.all(candidates.map(async (entry) => ({ entry, match: await hasMarker(entry.pid, marker) })));
    for (const { entry, match } of marked) if (match) byAncestry.set(entry.pid, entry);
    const descendants = [...byAncestry.values()].filter((entry) => isLive(entry.stat.state));
    if (descendants.length === 0) break;
    const verified = await Promise.all(descendants.map((entry) =>
      isSameLiveProcessAsync(entry.pid, entry.stat.pgrp, entry.stat.startTime)));
    for (const [index, entry] of descendants.entries()) {
      if (verified[index]) killQuietly(entry.pid, "SIGKILL");
    }
    await sleep(10);
  }
  killQuietly(rootPid, "SIGKILL");
}

async function hasMarker(pid: number, marker: string): Promise<boolean> {
  const result = await readProcAsyncResult(`/proc/${pid}/environ`);
  if (!result.ok || result.text === undefined) return false;
  return result.text.split("\0").includes(`${JOB_MARKER_ENV}=${marker}`);
}

function startedAtOrAfter(stat: ProcessStat, minStartTime: string | undefined): boolean {
  if (minStartTime === undefined) return true;
  try {
    return BigInt(stat.startTime) >= BigInt(minStartTime);
  } catch {
    return true;
  }
}

async function collectTargets(
  entries: readonly ProcessEntry[],
  shellPid: number | undefined,
  marker: string,
  excludePid: number | undefined,
  minStartTime: string | undefined,
  retained: ReadonlyMap<number, RetainedProcess> | undefined,
): Promise<ProcessEntry[]> {
  const selected = new Map<number, ProcessEntry>();
  if (shellPid !== undefined) {
    for (const entry of entries) {
      if (entry.pid === excludePid) continue;
      if (entry.stat.session === shellPid && isLive(entry.stat.state)) selected.set(entry.pid, entry);
    }
  }
  if (retained !== undefined) {
    for (const entry of entries) {
      if (entry.pid === excludePid || selected.has(entry.pid) || !isLive(entry.stat.state)) continue;
      const target = retained.get(entry.pid);
      if (target !== undefined && target.startTime === entry.stat.startTime) selected.set(entry.pid, entry);
    }
  }
  const candidates = entries.filter((entry) =>
    entry.pid !== excludePid
    && isLive(entry.stat.state)
    && !selected.has(entry.pid)
    && startedAtOrAfter(entry.stat, minStartTime));
  const marked = await Promise.all(candidates.map(async (entry) => ({ entry, match: await hasMarker(entry.pid, marker) })));
  for (const { entry, match } of marked) if (match) selected.set(entry.pid, entry);
  return [...selected.values()];
}

async function killSessionTree(
  shellPid: number,
  shellStartTime: string | undefined,
  marker: string,
  fallbackGroupPid: number,
  retained: ReadonlyMap<number, RetainedProcess> | undefined,
): Promise<void> {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const entries = await processListAsync();
    if (entries === undefined) {
      for (const group of fallbackGroups(shellPid, [shellPid, fallbackGroupPid])) killQuietly(-group, "SIGKILL");
      for (const target of retained?.values() ?? []) {
        const stat = readProcessStat(target.pid);
        if (stat === undefined || stat.startTime !== target.startTime || !isLive(stat.state)) continue;
        if (target.pgid > 0 && target.pgid === stat.pgrp) killQuietly(-target.pgid, "SIGKILL");
        killQuietly(target.pid, "SIGKILL");
      }
      killQuietly(shellPid, "SIGKILL");
      return;
    }
    const targets = await collectTargets(entries, shellPid, marker, undefined, shellStartTime, retained);
    if (targets.length === 0) return;
    const verified = await Promise.all(targets.map(({ pid, stat }) =>
      isSameLiveProcessAsync(pid, stat.pgrp, stat.startTime)));
    for (const [index, entry] of targets.entries()) {
      if (verified[index]) killQuietly(entry.pid, "SIGKILL");
    }
    await sleep(10);
  }
}

function groupHasLiveMembers(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function createBashqolOperations(
  options: { shellPath?: string; onSurvivors?: (job: BackgroundJob) => void } = {},
): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      const timeoutMs = timeout === undefined ? undefined : timeout * 1000;
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      if (timeoutMs !== undefined && timeoutMs > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
      }
      if (process.platform === "win32") {
        return await withShellOutput(createLocalBashOperations({ shellPath: options.shellPath })).exec(command, cwd, {
          onData,
          signal,
          timeout,
          env,
        });
      }
      const startedAt = Date.now();
      const output = createShellOutput(onData);
      try {
        await access(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }
      /** pi does not export its detached child tracker through the extension API. */
      const tracker = (await import(pathToFileURL(join(getPackageDir(), "dist/utils/shell.js")).href)) as Record<
        "trackDetachedChildPid" | "untrackDetachedChildPid",
        (pid: number) => void
      > | null;
      if (
        !tracker ||
        typeof tracker.trackDetachedChildPid !== "function" ||
        typeof tracker.untrackDetachedChildPid !== "function"
      ) {
        throw new Error("this Pi version does not expose detached child tracking");
      }
      const shell = getShellConfig(options.shellPath);
      const targetEnv = env ?? process.env;
      const scriptPath = process.platform === "linux" ? await resolveJobControlScript() : undefined;
      const jobControl = scriptPath !== undefined;
      if (signal?.aborted) throw new Error("aborted");
      if (timeoutMs !== undefined && Date.now() - startedAt >= timeoutMs) {
        throw new Error(`timeout:${timeout}`);
      }
      const marker = randomUUID();
      const session = { shellPid: undefined as number | undefined, shellStartTime: undefined as string | undefined };
      let resolvePid!: (pid: number | undefined) => void;
      const pidReady = new Promise<number | undefined>((resolve) => { resolvePid = resolve; });
      const wrapperEnv: Record<string, string | undefined> = { ...targetEnv, SHELL: "/bin/sh" };
      delete wrapperEnv[JOB_MARKER_ENV];
      const child = jobControl
        ? spawn(scriptPath, ["-q", "-e", "-c", jobControlCommand(shell, command, targetEnv.SHELL, marker), "/dev/null"], {
            cwd,
            detached: true,
            env: wrapperEnv,
            stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(shell.shell, [...shell.args, command], {
            cwd,
            detached: true,
            env: { ...targetEnv, [JOB_MARKER_ENV]: marker },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
      const spawnPid = child.pid;
      const spawnStartTime = spawnPid === undefined ? undefined : readProcessStat(spawnPid)?.startTime;
      const trackedByHost = new Set<number>();
      const dynamicHostGroups = new Set<number>();
      const retainedDescendants = new Map<number, RetainedProcess>();
      const trackHost = (pid: number) => {
        if (!trackedByHost.has(pid)) {
          trackedByHost.add(pid);
          tracker.trackDetachedChildPid(pid);
        }
      };
      if (spawnPid !== undefined) trackHost(spawnPid);
      let hostWatcher: NodeJS.Timeout | undefined;
      const refreshHostGroups = () => {
        if (process.platform !== "linux" || session.shellPid === undefined) return;
        const groups = new Set<number>();
        const shellPid = session.shellPid;
        const shellStat = readProcessStat(shellPid);
        if (shellStat !== undefined && isLive(shellStat.state) && shellStat.tpgid > 0 && shellStat.tpgid !== shellPid) {
          groups.add(shellStat.tpgid);
        }
        const seen = new Set<number>([shellPid]);
        let frontier = [shellPid];
        for (let depth = 0; frontier.length > 0 && depth < 64; depth++) {
          const next: number[] = [];
          for (const parent of frontier) {
            for (const child of childPids(parent)) {
              if (seen.has(child)) continue;
              seen.add(child);
              const stat = readProcessStat(child);
              if (stat === undefined || !isLive(stat.state)) continue;
              retainedDescendants.set(child, { pid: child, startTime: stat.startTime, pgid: stat.pgrp });
              if (stat.pgrp > 0 && stat.pgrp !== shellPid) groups.add(stat.pgrp);
              next.push(child);
            }
          }
          frontier = next;
        }
        for (const [pid, target] of retainedDescendants) {
          const stat = readProcessStat(pid);
          if (stat === undefined || !isLive(stat.state) || stat.startTime !== target.startTime) {
            retainedDescendants.delete(pid);
            continue;
          }
          if (target.pgid !== stat.pgrp) retainedDescendants.set(pid, { pid, startTime: target.startTime, pgid: stat.pgrp });
          if (stat.pgrp > 0 && stat.pgrp !== shellPid) groups.add(stat.pgrp);
        }
        for (const group of groups) {
          if (!trackedByHost.has(group)) {
            trackHost(group);
            dynamicHostGroups.add(group);
          }
        }
        for (const group of [...dynamicHostGroups]) {
          if (groupHasLiveMembers(group)) continue;
          tracker.untrackDetachedChildPid(group);
          trackedByHost.delete(group);
          dynamicHostGroups.delete(group);
        }
      };
      const ensureHostWatcher = () => {
        if (process.platform !== "linux") return;
        refreshHostGroups();
        if (hostWatcher === undefined) {
          hostWatcher = setInterval(refreshHostGroups, 25);
          hostWatcher.unref();
        }
      };
      const extra = child.stdio as (Readable | null)[];
      const streams = (jobControl
        ? [child.stdout, child.stderr, extra[4], extra[5]]
        : [child.stdout, child.stderr]).filter((stream): stream is Readable => stream !== null);
      for (const stream of [...streams, extra[3]]) stream?.on("error", () => {});
      if (jobControl) {
        const pidStream = extra[3];
        let text = "";
        pidStream?.on("data", (chunk: Buffer | string) => {
          text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const line = /^(\d+)/.exec(text)?.[1];
          if (line !== undefined && session.shellPid === undefined) {
            session.shellPid = Number(line);
            session.shellStartTime = readProcessStat(session.shellPid)?.startTime;
            trackHost(session.shellPid);
            ensureHostWatcher();
            resolvePid(session.shellPid);
          }
        });
        pidStream?.on("end", () => { if (session.shellPid === undefined) resolvePid(undefined); });
      } else if (spawnPid !== undefined) {
        session.shellPid = spawnPid;
        session.shellStartTime = readProcessStat(spawnPid)?.startTime;
        ensureHostWatcher();
        resolvePid(spawnPid);
      } else {
        resolvePid(undefined);
      }
      for (const stream of streams) stream.on("data", output.push);

      /**
       * Resolve when the shell exits without hanging on a background process that inherited its stdio.
       * After the shell exits, wait a short fixed grace for output still in flight, then finalize even
       * if a surviving background job keeps writing.
       */
      let cancelExit!: () => void;
      let exitObserved = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      const clearTimeoutTimer = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };
      const exitCodePromise = new Promise<number | null>((resolve, reject) => {
        const watch = {
          settled: false,
          exitCode: undefined as number | null | undefined,
          pendingStreams: streams.length,
          graceTimer: undefined as NodeJS.Timeout | undefined,
        };
        const cleanup = () => {
          if (watch.graceTimer) clearTimeout(watch.graceTimer);
          child.off("error", onError).off("exit", onExit).off("close", onClose);
          for (const stream of streams) stream.off("end", onStreamEnd);
        };
        const settle = (code: number | null, error?: Error) => {
          if (watch.settled) return;
          watch.settled = true;
          cleanup();
          if (error) reject(error);
          else resolve(code);
        };
        const onStreamEnd = () => { if (--watch.pendingStreams === 0 && watch.exitCode !== undefined) settle(watch.exitCode); };
        const onError = (error: Error) => {
          exitObserved = true;
          clearTimeoutTimer();
          resolvePid(undefined);
          settle(null, error);
        };
        const onExit = (code: number | null) => {
          exitObserved = true;
          clearTimeoutTimer();
          watch.exitCode = code;
          if (watch.pendingStreams === 0) settle(code);
          else watch.graceTimer = setTimeout(() => settle(code), TIMING.exitOutputGraceMs);
        };
        const onClose = (code: number | null) => settle(code);
        cancelExit = cleanup;
        child.once("error", onError).once("exit", onExit).once("close", onClose);
        for (const stream of streams) stream.once("end", onStreamEnd);
      });
      // A timeout or abort can observe the race result before the exit promise resolves or rejects.
      void exitCodePromise.catch(() => undefined);

      const timeoutState = {
        timedOut: false,
        termination: Promise.resolve(new Set<number>()),
        timer: undefined as NodeJS.Timeout | undefined,
      };
      let resolveTimeoutDone: (() => void) | undefined;
      const timeoutDone = timeoutMs === undefined ? undefined : new Promise<void>((resolve) => { resolveTimeoutDone = resolve; });
      if (timeoutMs !== undefined) {
        const delay = Math.max(0, timeoutMs - (Date.now() - startedAt));
        timeoutTimer = setTimeout(() => {
          if (exitObserved || child.exitCode !== null || child.signalCode !== null) return;
          timeoutState.timedOut = true;
          timeoutState.termination = (async () => {
            const shellPid = await Promise.race([
              pidReady,
              sleep(200).then(() => session.shellPid),
            ]) ?? session.shellPid;
            refreshHostGroups();
            if (shellPid === undefined) {
              if (spawnPid !== undefined) await killTreeFromRoot(spawnPid, marker, spawnStartTime);
              return new Set<number>();
            }
            return await terminateForeground(shellPid, spawnPid ?? shellPid, jobControl);
          })();
          resolveTimeoutDone?.();
        }, delay);
      }
      const abortState: { requested: boolean; started: boolean; termination: Promise<void> } = {
        requested: false,
        started: false,
        termination: Promise.resolve(),
      };
      const onAbort = () => {
        if (exitObserved) return;
        abortState.requested = true;
        if (abortState.started) return;
        abortState.started = true;
        abortState.termination = (async () => {
          refreshHostGroups();
          const shellPid = session.shellPid;
          if (shellPid !== undefined) {
            await killSessionTree(shellPid, session.shellStartTime, marker, spawnPid ?? shellPid, retainedDescendants);
          } else if (spawnPid !== undefined) {
            await killTreeFromRoot(spawnPid, marker, spawnStartTime);
            if (session.shellPid !== undefined) {
              await killSessionTree(session.shellPid, session.shellStartTime, marker, spawnPid, retainedDescendants);
            }
          }
        })();
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      let survivorScanComplete = true;
      try {
        const outcome = await (timeoutDone === undefined ? exitCodePromise : Promise.race([exitCodePromise, timeoutDone]));
        if (abortState.requested) {
          await abortState.termination;
          throw new Error("aborted");
        }
        let killedGroups = new Set<number>();
        if (timeoutState.timedOut) {
          killedGroups = await timeoutState.termination;
          // Let the killed shell's exit settle so output collection finishes, but never hang on it.
          await Promise.race([exitCodePromise.catch(() => undefined), sleep(500)]);
        }
        if (options.onSurvivors && process.platform === "linux") {
          const entries = await processListAsync();
          if (entries === undefined) {
            // Keep host shutdown tracking active as the fallback for an unreadable process table.
            survivorScanComplete = false;
          } else {
            const survivors = (await collectTargets(
              entries,
              session.shellPid,
              marker,
              session.shellPid,
              session.shellStartTime,
              retainedDescendants,
            ))
              .filter(({ pid, stat }) =>
                isLive(stat.state) && stat.pgrp > 0 && !killedGroups.has(stat.pgrp) && pid !== session.shellPid);
            const commands = await Promise.all(survivors.map(({ pid }) => readCommandAsync(pid)));
            const groups = new Map<number, BackgroundJob["members"][number][]>();
            for (const [index, { pid, stat }] of survivors.entries()) {
              const commandText = commands[index];
              const members = groups.get(stat.pgrp) ?? [];
              members.push({
                pid,
                startTime: stat.startTime,
                ...(commandText === undefined ? {} : { command: commandText }),
              });
              groups.set(stat.pgrp, members);
            }
            for (const [pgid, members] of groups) {
              options.onSurvivors({ pgid, command, members });
            }
          }
        }
        if (timeoutState.timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: outcome ?? (child.signalCode ? 128 + osConstants.signals[child.signalCode] : 1) };
      } finally {
        if (hostWatcher) clearInterval(hostWatcher);
        if (timeoutState.timer) clearTimeout(timeoutState.timer);
        clearTimeoutTimer();
        signal?.removeEventListener("abort", onAbort);
        cancelExit();
        output.flush();
        for (const stream of streams) {
          stream.off("data", output.push);
          if (stream.destroyed || stream.readableEnded) continue;
          // A surviving background job may keep writing: drain its pipe instead of breaking it.
          stream.on("data", () => {});
          (stream as { unref?: () => void }).unref?.();
        }
        child.unref();
        const keepHostTracking = !survivorScanComplete
          || (process.platform !== "linux" && spawnPid !== undefined && groupHasLiveMembers(spawnPid));
        if (!keepHostTracking) {
          for (const pid of trackedByHost) tracker.untrackDetachedChildPid(pid);
        }
      }
    },
  };
}
