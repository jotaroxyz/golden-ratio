import { spawn } from "node:child_process";
import { constants as fsConstants, readdirSync, readFileSync } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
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

const TIMING = { exitOutputGraceMs: 100, sigintGraceMs: 2000, pollIntervalMs: 50, maxPollIntervalMs: 250 } as const;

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

function readProc(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {}
}

type ProcessStat = {
  state: string;
  pgrp: number;
  session: number;
  tpgid: number;
  startTime: string;
};
type ProcessEntry = { pid: number; stat: ProcessStat };

function parseProcessStat(text: string | undefined): ProcessStat | undefined {
  const fields = text?.slice(text.lastIndexOf(")") + 2).split(" ");
  return fields !== undefined && Number.isInteger(Number(fields[2])) && fields[0] !== undefined && fields[19] !== undefined
    ? {
        state: fields[0],
        pgrp: Number(fields[2]),
        session: Number(fields[3]),
        tpgid: Number(fields[5]),
        startTime: fields[19],
      } : undefined;
}

export function readProcessStat(pid: number): ProcessStat | undefined {
  return parseProcessStat(readProc(`/proc/${pid}/stat`));
}

function processList() {
  try {
    return readdirSync("/proc").flatMap((entry) => {
      if (!/^\d+$/.test(entry)) return [];
      const pid = Number(entry);
      const stat = readProcessStat(pid);
      return stat ? [{ pid, stat }] : [];
    });
  } catch {
    return [];
  }
}

export function processGroupMembers(groupPid: number) {
  return processList().filter(({ stat }) => stat.pgrp === groupPid);
}

async function readProcAsync(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {}
}

async function readProcessStatAsync(pid: number): Promise<ProcessStat | undefined> {
  return parseProcessStat(await readProcAsync(`/proc/${pid}/stat`));
}

async function processListAsync(): Promise<ProcessEntry[]> {
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return [];
  }
  const pids = names.filter((entry) => /^\d+$/.test(entry)).map(Number);
  const stats = await Promise.all(pids.map(async (pid) => ({ pid, stat: await readProcessStatAsync(pid) })));
  const entries: ProcessEntry[] = [];
  for (const { pid, stat } of stats) if (stat !== undefined) entries.push({ pid, stat });
  return entries;
}

export function isSameLiveProcess(pid: number, pgrp: number, startTime: string): boolean {
  const stat = readProcessStat(pid);
  return stat !== undefined && stat.pgrp === pgrp && stat.startTime === startTime && stat.state !== "Z";
}

async function isSameLiveProcessAsync(pid: number, pgrp: number, startTime: string): Promise<boolean> {
  const stat = await readProcessStatAsync(pid);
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
  return readProc(`/proc/${pid}/cmdline`)?.replace(/\0+/g, " ").replace(/\s+/g, " ").trim() ||
    readProc(`/proc/${pid}/comm`)?.trim() || undefined;
}

async function readCommandAsync(pid: number): Promise<string | undefined> {
  const cmdline = await readProcAsync(`/proc/${pid}/cmdline`);
  return cmdline?.replace(/\0+/g, " ").replace(/\s+/g, " ").trim() ||
    (await readProcAsync(`/proc/${pid}/comm`))?.trim() || undefined;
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

function isLive(state: string): boolean {
  return state !== "Z" && state !== "X";
}

function liveGroupMap(pgids: ReadonlySet<number>): Map<number, ProcessEntry[]> {
  const groups = new Map<number, ProcessEntry[]>();
  for (const entry of processList()) {
    const { pid, stat } = entry;
    if (!isLive(stat.state) || stat.pgrp <= 0 || !pgids.has(stat.pgrp)) continue;
    const members = groups.get(stat.pgrp) ?? [];
    members.push({ pid, stat });
    groups.set(stat.pgrp, members);
  }
  return groups;
}

function memberKey(member: { pid: number; startTime: string | undefined }): string {
  return `${member.pid}:${member.startTime ?? "?"}`;
}

function anchorFor(member: JobMember | { pid: number; startTime: string; command?: string }): Anchor {
  return { pid: member.pid, startTime: member.startTime, ...(member.command === undefined ? {} : { command: member.command }) };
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

  const scanJob = (job: TrackedJob, groups: ReturnType<typeof liveGroupMap>, loadCommands: boolean) => {
    if (!Number.isSafeInteger(job.pgid) || job.pgid <= 0) return undefined;
    const group = groups.get(job.pgid) ?? [];
    const liveByPid = new Map(group.map(({ pid, stat }) => [pid, stat]));
    let conflict = false;
    for (const anchor of job.anchors) {
      const live = liveByPid.get(anchor.pid);
      if (!live) continue;
      if (anchor.startTime === undefined || live.startTime !== anchor.startTime) {
        conflict = true;
        break;
      }
    }
    if (conflict || group.length === 0) return undefined;
    const knownCommands = new Map<string, string | undefined>();
    for (const anchor of job.anchors) if (anchor.startTime !== undefined) knownCommands.set(`${anchor.pid}:${anchor.startTime}`, anchor.command);
    for (const member of job.members) knownCommands.set(`${member.pid}:${member.startTime}`, member.command);
    const live: LiveMember[] = group.map(({ pid, stat }) => {
      const key = `${pid}:${stat.startTime}`;
      const command = knownCommands.get(key) ?? (loadCommands ? readCommand(pid) : undefined);
      return { pid, startTime: stat.startTime, ...(command === undefined ? {} : { command }) };
    });
    const leader = job.anchors.find((anchor) => anchor.pid === job.pgid) ?? { pid: job.pgid, startTime: undefined };
    const anchors: Anchor[] = [];
    const seen = new Set<string>();
    for (const anchor of [leader, ...live]) {
      const key = memberKey(anchor);
      if (seen.has(key)) continue;
      seen.add(key);
      anchors.push({ pid: anchor.pid, startTime: anchor.startTime, ...(anchor.command === undefined ? {} : { command: anchor.command }) });
    }
    job.anchors = anchors;
    job.members = live;
    return live;
  };

  const prune = (loadCommands: boolean): { job: TrackedJob; members: LiveMember[] }[] => {
    if (jobs.size === 0) return [];
    const groups = liveGroupMap(new Set(jobs.keys()));
    const liveJobs: { job: TrackedJob; members: LiveMember[] }[] = [];
    for (const [pgid, job] of jobs) {
      const live = scanJob(job, groups, loadCommands);
      if (live === undefined) jobs.delete(pgid);
      else liveJobs.push({ job, members: live });
    }
    return liveJobs;
  };

  const killJob = (pgid: number, live: readonly LiveMember[]): number => {
    killQuietly(-pgid, "SIGKILL");
    for (const member of live) killQuietly(member.pid, "SIGKILL");
    return live.length;
  };

  return {
    add(job) {
      prune(false);
      const existing = jobs.get(job.pgid);
      const incoming = job.members.map(anchorFor);
      const anchorMap = new Map<string, Anchor>();
      for (const anchor of [...(existing?.anchors ?? []), ...incoming]) anchorMap.set(memberKey(anchor), anchor);
      const anchorForPid = (pid: number) => [...anchorMap.values()].filter((anchor) => anchor.pid === pid);
      const merged: TrackedJob = {
        pgid: job.pgid,
        command: job.command,
        anchors: [...anchorMap.values()],
        members: [...(existing?.members ?? []), ...job.members],
      };
      if (anchorForPid(job.pgid).length === 0) merged.anchors.unshift(leaderAnchorFor(job));
      jobs.set(job.pgid, merged);
    },
    list() {
      return prune(true).map(({ job, members }) => ({ pgid: job.pgid, command: job.command, members: members.map((member) => ({ ...member })) }));
    },
    killAll() {
      const liveJobs = prune(false);
      const killed = liveJobs.reduce((total, { job, members }) => total + killJob(job.pgid, members), 0);
      jobs.clear();
      return killed;
    },
    kill(pid) {
      for (const { job, members } of prune(false)) {
        if (!members.some((member) => member.pid === pid)) continue;
        const killed = killJob(job.pgid, members);
        jobs.delete(job.pgid);
        return killed;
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
          const line = (member.command ?? job.command).replace(/\s+/g, " ").trim();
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
        if (!Number.isSafeInteger(pid) || pid <= 0) ctx.ui.notify(`invalid pid: ${tokens[1]}`, "warning");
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

async function ignoresSigint(pid: number): Promise<boolean> {
  const mask = /^SigIgn:\s*([0-9a-fA-F]+)/m.exec(await readProcAsync(`/proc/${pid}/status`) ?? "")?.[1];
  return mask !== undefined && (BigInt(`0x${mask}`) & 2n) !== 0n;
}

function foregroundGroup(entries: readonly ProcessEntry[], sessionId: number): number | undefined {
  for (const { stat } of entries) {
    if (stat.session === sessionId && isLive(stat.state) && stat.tpgid > 0) return stat.tpgid;
  }
}

async function terminateForeground(sessionId: number, spawnGroupPid: number, jobControl: boolean): Promise<Set<number>> {
  const killedGroups = new Set<number>();
  if (!jobControl || process.platform !== "linux") {
    killedGroups.add(spawnGroupPid);
    if (!killQuietly(-spawnGroupPid, "SIGKILL")) killQuietly(spawnGroupPid, "SIGKILL");
    return killedGroups;
  }
  const initialForeground = foregroundGroup(await processListAsync(), sessionId) ?? sessionId;
  killQuietly(-initialForeground, "SIGINT");
  killQuietly(-sessionId, "SIGINT");
  const deadline = Date.now() + TIMING.sigintGraceMs;
  let interval: number = TIMING.pollIntervalMs;
  let snapshot: ProcessEntry[];
  while (true) {
    snapshot = await processListAsync();
    const currentForeground = foregroundGroup(snapshot, sessionId) ?? initialForeground;
    const liveTargets = snapshot.filter(({ pid, stat }) => {
      if (stat.session !== sessionId || !isLive(stat.state)) return false;
      if (pid === sessionId) return true;
      return stat.pgrp === initialForeground || stat.pgrp === currentForeground;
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
  for (const group of new Set([initialForeground, currentForeground, sessionId])) {
    if (group <= 0) continue;
    killedGroups.add(group);
    killQuietly(-group, "SIGKILL");
  }
  const candidates = snapshot.filter(({ stat }) => stat.session === sessionId && killedGroups.has(stat.pgrp));
  const verified = await Promise.all(candidates.map(async ({ pid, stat }) =>
    await isSameLiveProcessAsync(pid, stat.pgrp, stat.startTime) ? pid : undefined));
  for (const pid of verified) if (pid !== undefined) killQuietly(pid, "SIGKILL");
  return killedGroups;
}

let scriptChecked: Promise<boolean> | undefined;
function hasJobControlTerminal(): Promise<boolean> {
  if (scriptChecked !== undefined) return scriptChecked;
  scriptChecked = new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof spawn> | undefined;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try { child?.kill("SIGKILL"); } catch {}
      finish(false);
    }, 2000);
    try {
      child = spawn("script", ["-q", "-e", "-c", ":", "/dev/null"], { stdio: "ignore", windowsHide: true });
      child.once("error", () => finish(false));
      child.once("close", (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
  return scriptChecked;
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

function jobControlCommand(shell: { shell: string; args: string[] }, command: string, targetShellEnv: string | undefined): string {
  const wrapped = `{\n${command}\n} >&4 2>&5 </dev/null 4>&- 5>&-`;
  const restore = targetShellEnv === undefined ? "unset SHELL;" : `SHELL=${shellQuote(targetShellEnv)}; export SHELL;`;
  const invocation = [shell.shell, "-m", ...shell.args, wrapped].map(shellQuote).join(" ");
  return `${restore} printf '%s\\n' "$$" >&3; exec 3>&-; exec ${invocation}`;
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
      const jobControl = process.platform === "linux" && await hasJobControlTerminal();
      const session = { shellPid: undefined as number | undefined };
      let resolvePid!: (pid: number | undefined) => void;
      const pidReady = new Promise<number | undefined>((resolve) => { resolvePid = resolve; });
      const child = jobControl
        ? spawn("script", ["-q", "-e", "-c", jobControlCommand(shell, command, targetEnv.SHELL), "/dev/null"], {
            cwd,
            detached: true,
            env: { ...targetEnv, SHELL: "/bin/sh" },
            stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(shell.shell, [...shell.args, command], {
            cwd,
            detached: true,
            env: targetEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
      const spawnPid = child.pid;
      if (spawnPid !== undefined) tracker.trackDetachedChildPid(spawnPid);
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
            resolvePid(session.shellPid);
          }
        });
        pidStream?.on("end", () => { if (session.shellPid === undefined) resolvePid(undefined); });
      } else if (spawnPid !== undefined) {
        session.shellPid = spawnPid;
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
          resolvePid(undefined);
          settle(null, error);
        };
        const onExit = (code: number | null) => {
          watch.exitCode = code;
          if (watch.pendingStreams === 0) settle(code);
          else watch.graceTimer = setTimeout(() => settle(code), TIMING.exitOutputGraceMs);
        };
        const onClose = (code: number | null) => settle(code);
        cancelExit = cleanup;
        child.once("error", onError).once("exit", onExit).once("close", onClose);
        for (const stream of streams) stream.once("end", onStreamEnd);
      });

      const timeoutState = {
        timedOut: false,
        termination: Promise.resolve(new Set<number>()),
        timer: undefined as NodeJS.Timeout | undefined,
      };
      const timeoutDone = timeoutMs === undefined ? undefined : new Promise<undefined>((resolve) => {
        timeoutState.timer = setTimeout(() => {
          timeoutState.timedOut = true;
          timeoutState.termination = (async () => {
            const shellPid = await Promise.race([
              pidReady,
              sleep(200).then(() => session.shellPid),
            ]);
            const spawnGroup = spawnPid ?? shellPid;
            if (shellPid === undefined) {
              if (spawnGroup !== undefined) killQuietly(-spawnGroup, "SIGKILL");
              return new Set<number>();
            }
            return await terminateForeground(shellPid, spawnGroup ?? shellPid, jobControl);
          })();
          resolve(undefined);
        }, timeoutMs);
      });
      const onAbort = () => {
        const shellPid = session.shellPid;
        if (shellPid !== undefined) {
          void (async () => {
            const snapshot = await processListAsync();
            const groups = new Set<number>();
            for (const { stat } of snapshot) {
              if (stat.session === shellPid && isLive(stat.state) && stat.pgrp > 0) groups.add(stat.pgrp);
            }
            groups.add(shellPid);
            for (const group of groups) killQuietly(-group, "SIGKILL");
            for (const { pid, stat } of snapshot) {
              if (stat.session === shellPid && isLive(stat.state) && groups.has(stat.pgrp)) killQuietly(pid, "SIGKILL");
            }
          })();
        } else if (spawnPid !== undefined) {
          if (!killQuietly(-spawnPid, "SIGKILL")) killQuietly(spawnPid, "SIGKILL");
        }
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const outcome = await (timeoutDone === undefined ? exitCodePromise : Promise.race([exitCodePromise, timeoutDone]));
        if (signal?.aborted) throw new Error("aborted");
        let killedGroups = new Set<number>();
        if (timeoutState.timedOut) killedGroups = await timeoutState.termination;
        if (
          options.onSurvivors &&
          jobControl &&
          process.platform === "linux" &&
          session.shellPid !== undefined
        ) {
          const shellPid = session.shellPid;
          const snapshot = await processListAsync();
          const survivors = snapshot.filter(({ stat }) =>
            stat.session === shellPid && isLive(stat.state) && stat.pgrp > 0 && !killedGroups.has(stat.pgrp) && stat.pgrp !== shellPid);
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
        if (timeoutState.timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: outcome ?? (child.signalCode ? 128 + osConstants.signals[child.signalCode] : 1) };
      } finally {
        if (spawnPid !== undefined) tracker.untrackDetachedChildPid(spawnPid);
        if (timeoutState.timer) clearTimeout(timeoutState.timer);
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
      }
    },
  };
}
