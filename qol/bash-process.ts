import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants, readFileSync, readdirSync } from "node:fs";
import { access } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalBashOperations, getPackageDir, getShellConfig, type BashOperations } from "@earendil-works/pi-coding-agent";
import type { BackgroundJob } from "./jobs.ts";
import { createShellOutput } from "./output.ts";
import { readProcessCommand, readProcessStat, type ProcessStat, type SurvivingProcess } from "./proc.ts";
import { MAX_TIMEOUT_MS } from "./shell-args.ts";

const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const EXIT_OUTPUT_GRACE_MS = 100;
const SIGINT_GRACE_MS = 2000;
const POLL_INTERVAL_MS = 50;
const MAX_POLL_INTERVAL_MS = 250;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return timeoutMs;
}

interface IgnoredSignals {
  readonly sigint: boolean;
  readonly sigquit: boolean;
}

function readIgnoredSignals(pid: number): IgnoredSignals | undefined {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return undefined;
  }
  const match = /^SigIgn:\s*([0-9a-fA-F]+)/m.exec(status);
  const mask = match?.[1];
  if (mask === undefined) return undefined;
  const bits = BigInt(`0x${mask}`);
  return { sigint: (bits & 2n) !== 0n, sigquit: (bits & 4n) !== 0n };
}

function forEachGroupMember(groupPid: number, visit: (pid: number, stat: ProcessStat) => void): void {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcessStat(pid);
    if (!stat || stat.pgrp !== groupPid) continue;
    visit(pid, stat);
  }
}

interface ProcessMember {
  readonly pid: number;
  readonly state: string;
  readonly startTime: string;
  readonly ignoresSigint: boolean;
  readonly ignoresSigquit: boolean;
}

function scanProcessGroup(groupPid: number): ProcessMember[] {
  const members: ProcessMember[] = [];
  forEachGroupMember(groupPid, (pid, stat) => {
    const ignored = readIgnoredSignals(pid);
    if (ignored === undefined) return;
    members.push({
      pid,
      state: stat.state,
      startTime: stat.startTime,
      ignoresSigint: ignored.sigint,
      ignoresSigquit: ignored.sigquit,
    });
  });
  return members;
}

function processGroupExists(groupPid: number): boolean {
  try {
    process.kill(-groupPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function scanSurvivors(groupPid: number, command: string): BackgroundJob | undefined {
  if (process.platform !== "linux" || !processGroupExists(groupPid)) return undefined;
  const members: SurvivingProcess[] = [];
  forEachGroupMember(groupPid, (pid, stat) => {
    if (stat.state === "Z") return;
    members.push({ pid, startTime: stat.startTime, command: readProcessCommand(pid) });
  });
  return members.length === 0 ? undefined : { pgid: groupPid, command, members };
}

function killGroup(groupPid: number): void {
  try {
    process.kill(-groupPid, "SIGKILL");
  } catch {
    try {
      process.kill(groupPid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function killForegroundMember(groupPid: number, member: ProcessMember): void {
  const stat = readProcessStat(member.pid);
  if (!stat || stat.pgrp !== groupPid || stat.startTime !== member.startTime || stat.state === "Z") return;
  try {
    process.kill(member.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Non-interactive shells launch `&` jobs with SIGINT and SIGQUIT ignored. A foreground process can
 * ignore SIGINT too (or both), so require both ignored signals and exclude the spawned group leader
 * (which is always the foreground shell or its exec'd command) when preserving background jobs.
 */
function isBackgroundJob(groupPid: number, member: ProcessMember): boolean {
  return member.pid !== groupPid && member.ignoresSigint && member.ignoresSigquit;
}

/**
 * End a timed-out command without killing background jobs the command started with `&` (Linux only).
 * SIGINT reaches the whole group; background jobs are left alive, everything else is killed.
 * Processes that ignore SIGINT cannot benefit from the grace period, so they are killed right away.
 */
async function terminateProcessGroup(groupPid: number): Promise<void> {
  if (process.platform !== "linux") {
    // No /proc to tell background jobs apart: kill the whole group instead of pretending to preserve it.
    killGroup(groupPid);
    return;
  }
  try {
    process.kill(-groupPid, "SIGINT");
  } catch {
    // The group already exited.
  }
  const deadline = Date.now() + SIGINT_GRACE_MS;
  let pollInterval = POLL_INTERVAL_MS;
  for (;;) {
    if (!processGroupExists(groupPid)) return;
    const foreground = scanProcessGroup(groupPid).filter((member) =>
      member.state !== "Z" && !isBackgroundJob(groupPid, member));
    if (foreground.length === 0) return;
    const remaining = deadline - Date.now();
    if (foreground.every((member) => member.ignoresSigint) || remaining <= 0) {
      for (const member of foreground) killForegroundMember(groupPid, member);
      return;
    }
    await sleep(Math.min(pollInterval, remaining));
    pollInterval = Math.min(pollInterval * 2, MAX_POLL_INTERVAL_MS);
  }
}

interface ExitWatch {
  readonly promise: Promise<number | null>;
  cancel(): void;
}

/**
 * Resolve when the shell exits without hanging on a background process that inherited its stdio.
 * After the shell exits, wait a short fixed grace for output still in flight, then finalize even
 * if a surviving background job keeps writing.
 */
function watchExit(child: ChildProcess): ExitWatch {
  let cancel: () => void = () => {};
  const promise = new Promise<number | null>((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    let graceTimer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = undefined;
      child.off("error", onError);
      child.off("exit", onExit);
      child.off("close", onClose);
      child.stdout?.off("end", onStdoutEnd);
      child.stderr?.off("end", onStderrEnd);
    };
    cancel = cleanup;
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(code);
    };
    const finishIfEnded = () => {
      if (exited && stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      finishIfEnded();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      finishIfEnded();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      if (stdoutEnded && stderrEnded) {
        finalize(exitCode);
        return;
      }
      graceTimer = setTimeout(() => { finalize(exitCode); }, EXIT_OUTPUT_GRACE_MS);
    };
    const onClose = (code: number | null) => { finalize(code); };
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
  return { promise, cancel: () => { cancel(); } };
}

interface DetachedChildTracker {
  trackDetachedChildPid(pid: number): void;
  untrackDetachedChildPid(pid: number): void;
}

let detachedChildTracker: Promise<DetachedChildTracker> | undefined;

/** pi does not export its detached child tracker through the extension API. */
function loadDetachedChildTracker(): Promise<DetachedChildTracker> {
  detachedChildTracker ??= import(pathToFileURL(join(getPackageDir(), "dist/utils/shell.js")).href).then((module: unknown) => {
    if (module === null || typeof module !== "object"
      || !("trackDetachedChildPid" in module) || typeof module.trackDetachedChildPid !== "function"
      || !("untrackDetachedChildPid" in module) || typeof module.untrackDetachedChildPid !== "function") {
      throw new Error("this Pi version does not expose detached child tracking");
    }
    const shell = module as {
      trackDetachedChildPid(pid: number): void;
      untrackDetachedChildPid(pid: number): void;
    };
    return {
      trackDetachedChildPid: (pid) => { shell.trackDetachedChildPid(pid); },
      untrackDetachedChildPid: (pid) => { shell.untrackDetachedChildPid(pid); },
    };
  });
  return detachedChildTracker;
}

export interface BashqolOperationsOptions {
  shellPath?: string;
  onSurvivors?: (job: BackgroundJob) => void;
}

export function createBashqolOperations(options: BashqolOperationsOptions = {}): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      const timeoutMs = resolveTimeoutMs(timeout);
      const output = createShellOutput(onData);
      const forward = (data: Buffer) => { output.push(data); };
      const flush = () => { output.flush(); };

      if (process.platform === "win32") {
        const local = createLocalBashOperations({ shellPath: options.shellPath });
        try {
          return await local.exec(command, cwd, { onData: forward, signal, timeout, env });
        } finally {
          flush();
        }
      }

      try {
        await access(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }
      const tracker = await loadDetachedChildTracker();
      const shell = getShellConfig(options.shellPath);
      const child = spawn(shell.shell, [...shell.args, command], {
        cwd,
        detached: true,
        env: env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const trackedPid = child.pid;
      if (trackedPid !== undefined) tracker.trackDetachedChildPid(trackedPid);
      const stdout = child.stdout;
      const stderr = child.stderr;
      const ignoreStreamError = () => {};
      child.on("error", ignoreStreamError);
      stdout.on("error", ignoreStreamError);
      stderr.on("error", ignoreStreamError);
      const onRaw = (data: Buffer) => { forward(data); };
      stdout.on("data", onRaw);
      stderr.on("data", onRaw);

      const reportSurvivors = () => {
        if (!options.onSurvivors || child.pid === undefined) return;
        const job = scanSurvivors(child.pid, command);
        if (job) options.onSurvivors(job);
      };

      const exit = watchExit(child);
      let timeoutSettled: () => void = () => {};
      const timeoutDone = new Promise<"timeout">((resolve) => {
        timeoutSettled = () => { resolve("timeout"); };
      });
      const state: { timedOut: boolean; termination: Promise<void> | undefined } = {
        timedOut: false,
        termination: undefined,
      };
      let timeoutTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (child.pid !== undefined) killGroup(child.pid);
      };
      const onTimeout = () => {
        state.timedOut = true;
        const termination = child.pid !== undefined ? terminateProcessGroup(child.pid) : Promise.resolve();
        state.termination = termination;
        void termination.then(timeoutSettled, timeoutSettled);
      };
      if (timeoutMs !== undefined) timeoutTimer = setTimeout(onTimeout, timeoutMs);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        const outcome = await Promise.race([
          exit.promise.then((code) => ({ kind: "exit" as const, code })),
          timeoutDone.then(() => ({ kind: "timeout" as const })),
        ]);
        if (signal?.aborted) throw new Error("aborted");
        if (state.timedOut || outcome.kind === "timeout") {
          await state.termination;
          reportSurvivors();
          throw new Error(`timeout:${timeout}`);
        }
        const signalCode = child.signalCode;
        const resolvedExitCode = outcome.code ?? (signalCode ? 128 + osConstants.signals[signalCode] : 1);
        reportSurvivors();
        return { exitCode: resolvedExitCode };
      } finally {
        if (trackedPid !== undefined) tracker.untrackDetachedChildPid(trackedPid);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onAbort);
        exit.cancel();
        flush();
        for (const stream of [stdout, stderr]) {
          stream.off("data", onRaw);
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
