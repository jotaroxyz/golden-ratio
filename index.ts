import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agents from "./agents/index.ts";
import flex from "./flex/index.ts";
import piutify from "./piutify/index.ts";
import qol from "./qol/index.ts";
import settings from "./settings/index.ts";
import systemPrompt from "./system-prompt/index.ts";

export default function goldenRatio(pi: ExtensionAPI): void {
  settings(pi);
  agents(pi);
  piutify(pi);
  qol(pi);
  flex(pi);
  systemPrompt(pi);
}
