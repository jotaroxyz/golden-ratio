import { spawn } from "node:child_process";
import { constants as fsConstants, readdirSync, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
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

export function readProcessStat(pid: number) {
  const text = readProc(`/proc/${pid}/stat`);
  const fields = text?.slice(text.lastIndexOf(")") + 2).split(" ");
  return fields !== undefined && Number.isInteger(Number(fields[2])) && fields[0] !== undefined && fields[19] !== undefined
    ? { state: fields[0], pgrp: Number(fields[2]), startTime: fields[19] } : undefined;
}

export function processGroupMembers(groupPid: number) {
  try {
    return readdirSync("/proc").flatMap((entry) => {
      if (!/^\d+$/.test(entry)) return [];
      const pid = Number(entry);
      const stat = readProcessStat(pid);
      return stat?.pgrp === groupPid ? [{ pid, stat }] : [];
    });
  } catch {
    return [];
  }
}

export function isSameLiveProcess(pid: number, pgrp: number, startTime: string): boolean {
  const stat = readProcessStat(pid);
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

function killVerified(job: BackgroundJob, live: BackgroundJob["members"]): number {
  // The group is already gone or cannot be signalled as a group.
  killQuietly(-job.pgid, "SIGKILL");
  for (const member of live) {
    if (isSameLiveProcess(member.pid, job.pgid, member.startTime)) killQuietly(member.pid, "SIGKILL");
  }
  return live.length;
}

export function createBackgroundJobs(): BackgroundJobs {
  const jobs = new Map<number, BackgroundJob>();
  const prune = () => {
    for (const [pgid, job] of jobs) {
      const live = job.members.filter((member) => isSameLiveProcess(member.pid, job.pgid, member.startTime));
      if (live.length === 0) jobs.delete(pgid);
      else if (live.length !== job.members.length) jobs.set(pgid, { ...job, members: live });
    }
  };
  return {
    add(job) {
      prune();
      const unique = new Map(
        [...(jobs.get(job.pgid)?.members ?? []), ...job.members].map((member) => [`${member.pid}:${member.startTime}`, member] as const),
      );
      jobs.set(job.pgid, { pgid: job.pgid, command: job.command, members: [...unique.values()] });
    },
    list() {
      prune();
      return [...jobs.values()].map((job) => ({ ...job, members: [...job.members] }));
    },
    killAll() {
      prune();
      const killed = [...jobs.values()].reduce((total, job) => total + killVerified(job, job.members), 0);
      jobs.clear();
      return killed;
    },
    kill(pid) {
      prune();
      for (const [pgid, job] of jobs) {
        if (!job.members.some((member) => member.pid === pid)) continue;
        const killed = killVerified(job, job.members);
        jobs.delete(pgid);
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

function processGroupExists(groupPid: number): boolean {
  try {
    process.kill(-groupPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Non-interactive shells launch `&` jobs with SIGINT and SIGQUIT ignored. A foreground process can
 * ignore SIGINT too (or both), so require both ignored signals and exclude the spawned group leader
 * (which is always the foreground shell or its exec'd command) when preserving background jobs.
 * End a timed-out command without killing background jobs the command started with `&` (Linux only).
 * SIGINT reaches the whole group; background jobs are left alive, everything else is killed.
 * Processes that ignore SIGINT cannot benefit from the grace period, so they are killed right away.
 */
async function terminateProcessGroup(groupPid: number): Promise<void> {
  if (process.platform !== "linux") {
    // No /proc to tell background jobs apart: kill the whole group instead of pretending to preserve it.
    if (!killQuietly(-groupPid, "SIGKILL")) killQuietly(groupPid, "SIGKILL");
    return;
  }
  // The group may already have exited.
  killQuietly(-groupPid, "SIGINT");
  const loop = { deadline: Date.now() + TIMING.sigintGraceMs, pollInterval: TIMING.pollIntervalMs as number };
  while (processGroupExists(groupPid)) {
    const foreground = processGroupMembers(groupPid).flatMap(({ pid, stat }) => {
      const mask = /^SigIgn:\s*([0-9a-fA-F]+)/m.exec(readProc(`/proc/${pid}/status`) ?? "")?.[1];
      if (!mask || stat.state === "Z") return [];
      const bits = BigInt(`0x${mask}`);
      if (pid !== groupPid && (bits & 6n) === 6n) return [];
      return [{ pid, startTime: stat.startTime, ignoresSigint: (bits & 2n) !== 0n }];
    });
    const remaining = loop.deadline - Date.now();
    if (foreground.every((member) => member.ignoresSigint) || remaining <= 0) {
      for (const member of foreground) {
        if (isSameLiveProcess(member.pid, groupPid, member.startTime)) killQuietly(member.pid, "SIGKILL");
      }
      return;
    }
    await sleep(Math.min(loop.pollInterval, remaining));
    loop.pollInterval = Math.min(loop.pollInterval * 2, TIMING.maxPollIntervalMs);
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
      const child = spawn(shell.shell, [...shell.args, command], {
        cwd,
        detached: true,
        env: env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const pid = child.pid;
      if (pid !== undefined) tracker.trackDetachedChildPid(pid);
      for (const stream of [child, child.stdout, child.stderr]) stream.on("error", () => {});
      child.stdout.on("data", output.push);
      child.stderr.on("data", output.push);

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
          pendingStreams: 2,
          graceTimer: undefined as NodeJS.Timeout | undefined,
        };
        const cleanup = () => {
          if (watch.graceTimer) clearTimeout(watch.graceTimer);
          child.off("error", onError).off("exit", onExit).off("close", onClose);
          for (const stream of [child.stdout, child.stderr]) stream.off("end", onStreamEnd);
        };
        const settle = (code: number | null, error?: Error) => {
          if (watch.settled) return;
          watch.settled = true;
          cleanup();
          if (error) reject(error);
          else resolve(code);
        };
        const onStreamEnd = () => { if (--watch.pendingStreams === 0 && watch.exitCode !== undefined) settle(watch.exitCode); };
        const onError = (error: Error) => settle(null, error);
        const onExit = (code: number | null) => {
          watch.exitCode = code;
          if (watch.pendingStreams === 0) settle(code);
          else watch.graceTimer = setTimeout(() => settle(code), TIMING.exitOutputGraceMs);
        };
        const onClose = (code: number | null) => settle(code);
        cancelExit = cleanup;
        child.once("error", onError).once("exit", onExit).once("close", onClose);
        for (const stream of [child.stdout, child.stderr]) stream.once("end", onStreamEnd);
      });

      const timeoutState = {
        timedOut: false,
        termination: Promise.resolve(),
        timer: undefined as NodeJS.Timeout | undefined,
      };
      const timeoutDone = timeoutMs === undefined ? undefined : new Promise<undefined>((resolve) => {
        timeoutState.timer = setTimeout(() => {
          timeoutState.timedOut = true;
          timeoutState.termination = pid === undefined ? Promise.resolve() : terminateProcessGroup(pid);
          resolve(undefined);
        }, timeoutMs);
      });
      const onAbort = () => pid !== undefined && (killQuietly(-pid, "SIGKILL") || killQuietly(pid, "SIGKILL"));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const outcome = await (timeoutDone === undefined ? exitCodePromise : Promise.race([exitCodePromise, timeoutDone]));
        if (signal?.aborted) throw new Error("aborted");
        if (timeoutState.timedOut) await timeoutState.termination;
        if (pid !== undefined && options.onSurvivors && process.platform === "linux" && processGroupExists(pid)) {
          const members = processGroupMembers(pid)
            .filter(({ stat }) => stat.state !== "Z")
            .map(({ pid: memberPid, stat }) => ({
              pid: memberPid,
              startTime: stat.startTime,
              command:
                readProc(`/proc/${memberPid}/cmdline`)?.replace(/\0+/g, " ").replace(/\s+/g, " ").trim() ||
                readProc(`/proc/${memberPid}/comm`)?.trim() ||
                undefined,
            }));
          if (members.length) options.onSurvivors({ pgid: pid, command, members });
        }
        if (timeoutState.timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: outcome ?? (child.signalCode ? 128 + osConstants.signals[child.signalCode] : 1) };
      } finally {
        if (pid !== undefined) tracker.untrackDetachedChildPid(pid);
        if (timeoutState.timer) clearTimeout(timeoutState.timer);
        signal?.removeEventListener("abort", onAbort);
        cancelExit();
        output.flush();
        for (const stream of [child.stdout, child.stderr]) {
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
