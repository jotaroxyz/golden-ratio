import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { readProcessStat, type SurvivingProcess } from "./proc.ts";

export interface BackgroundJob {
  readonly pgid: number;
  readonly command: string;
  readonly members: SurvivingProcess[];
}

export interface BackgroundJobs {
  add(job: BackgroundJob): void;
  list(): BackgroundJob[];
  /** Kill every tracked job and return how many processes were killed. */
  killAll(): number;
  /** Kill the job owning `pid` and return how many processes were killed, or undefined when not found. */
  kill(pid: number): number | undefined;
}

function liveMembers(job: BackgroundJob): SurvivingProcess[] {
  return job.members.filter((member) => {
    const stat = readProcessStat(member.pid);
    return stat !== undefined && stat.pgrp === job.pgid && stat.startTime === member.startTime && stat.state !== "Z";
  });
}

function killVerified(job: BackgroundJob, live: SurvivingProcess[]): number {
  try {
    process.kill(-job.pgid, "SIGKILL");
  } catch {
    // The group is already gone or cannot be signalled as a group.
  }
  for (const member of live) {
    const stat = readProcessStat(member.pid);
    if (!stat || stat.pgrp !== job.pgid || stat.startTime !== member.startTime || stat.state === "Z") continue;
    try {
      process.kill(member.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  return live.length;
}

export function createBackgroundJobs(): BackgroundJobs {
  const jobs = new Map<number, BackgroundJob>();

  const prune = () => {
    for (const [pgid, job] of jobs) {
      const live = liveMembers(job);
      if (live.length === 0) jobs.delete(pgid);
      else if (live.length !== job.members.length) jobs.set(pgid, { ...job, members: live });
    }
  };

  return {
    add(job) {
      prune();
      const existing = jobs.get(job.pgid);
      const seen = new Map<string, SurvivingProcess>();
      for (const member of [...(existing?.members ?? []), ...job.members]) {
        seen.set(`${member.pid}:${member.startTime}`, member);
      }
      jobs.set(job.pgid, { pgid: job.pgid, command: job.command, members: [...seen.values()] });
    },
    list() {
      prune();
      return [...jobs.values()].map((job) => ({ ...job, members: [...job.members] }));
    },
    killAll() {
      prune();
      let killed = 0;
      for (const job of jobs.values()) {
        const live = liveMembers(job);
        if (live.length > 0) killed += killVerified(job, live);
      }
      jobs.clear();
      return killed;
    },
    kill(pid) {
      prune();
      for (const [pgid, job] of jobs) {
        if (!job.members.some((member) => member.pid === pid)) continue;
        const live = liveMembers(job);
        if (!live.some((member) => member.pid === pid)) return undefined;
        const killed = killVerified(job, live);
        jobs.delete(pgid);
        return killed;
      }
      return undefined;
    },
  };
}

function describeCommand(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function formatJobs(jobs: BackgroundJob[]): string | undefined {
  const lines = jobs.flatMap((job) => job.members.map((member) =>
    `  ${member.pid} ${describeCommand(member.command ?? job.command)}`));
  if (lines.length === 0) return undefined;
  return `${lines.length} background process${lines.length === 1 ? "" : "es"}:\n${lines.join("\n")}`;
}

export function registerJobsCommand(pi: ExtensionAPI, jobs: BackgroundJobs): void {
  const handler = (args: string, ctx: ExtensionCommandContext) => {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      ctx.ui.notify(formatJobs(jobs.list()) ?? "no background jobs", "info");
      return;
    }
    if (tokens[0] !== "kill" || tokens.length > 2) {
      ctx.ui.notify("usage: /jobs [kill [pid]]", "warning");
      return;
    }
    if (tokens.length === 1) {
      const killed = jobs.killAll();
      ctx.ui.notify(killed === 0 ? "no background jobs" : `killed ${killed} background process${killed === 1 ? "" : "es"}`, "info");
      return;
    }
    const pid = Number(tokens[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      ctx.ui.notify(`invalid pid: ${tokens[1]}`, "warning");
      return;
    }
    const killed = jobs.kill(pid);
    if (killed === undefined) {
      ctx.ui.notify(`no background job with pid ${pid}`, "warning");
      return;
    }
    ctx.ui.notify(`killed background job ${pid}${killed > 1 ? ` (${killed} processes)` : ""}`, "info");
  };

  pi.registerCommand("jobs", {
    description: "list or kill background jobs",
    handler: (args, ctx) => {
      handler(args, ctx);
      return Promise.resolve();
    },
  });
}
