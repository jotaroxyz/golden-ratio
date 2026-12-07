import { spawn } from "node:child_process";

function launch(cwd: string, command: string, args: string[], waitForExit = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, detached: true, stdio: "ignore", shell: false, windowsHide: waitForExit,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      if (!waitForExit) resolve();
    });
    if (waitForExit) child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

export async function openProjectTerminal(cwd: string): Promise<void> {
  if (process.platform === "win32") {
    try {
      await launch(cwd, "wt.exe", ["-w", "new", "new-tab", "-d", "."]);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      await launch(cwd, "powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Start-Process powershell.exe -WorkingDirectory $PWD.ProviderPath -ErrorAction Stop",
      ], true);
    }
    return;
  }
  if (process.platform === "darwin") return launch(cwd, "/usr/bin/open", ["-n", "-a", "Terminal", "."], true);
  if (process.platform === "linux") return launch(cwd, "x-terminal-emulator", []);
  throw new Error(`Opening a project terminal is unsupported on ${process.platform}`);
}
