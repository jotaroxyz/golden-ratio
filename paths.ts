import { resolve, win32 } from "node:path";

export function projectKey(directory: string): string {
  const windows = process.platform === "win32" || /^[a-z]:[\\/]|^[\\/]{2}/i.test(directory);
  const normalized = windows ? win32.normalize(directory).replaceAll("\\", "/").toLowerCase() : resolve(directory);
  return normalized.replace(/\/+$/, "") || "/";
}

export const projectLabel = (cwd: string): string => {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).pop() || "unknown";
};
