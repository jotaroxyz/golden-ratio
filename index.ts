import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { initSubsystems } from "./subsystems.ts";

export default function goldenRatio(pi: ExtensionAPI): void {
  initSubsystems(pi);
}
