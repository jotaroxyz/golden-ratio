import { Container, type Component } from "@earendil-works/pi-tui";
import { hasLayoutNode, patchComponentMethods } from "../host.ts";
const zonePrefix = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const unsupported = () => new Error("piutify: unsupported native conversation layout");

export function installConversationColumn(component: Component | undefined, getWidth: () => number | undefined): () => void {
  if (!(component instanceof Container) || hasLayoutNode(component)) throw unsupported();
  let active = true;
  let cache: { source: readonly string[]; margin: number; lines: readonly string[] } | undefined;
  const geometry = (available: number) => {
    const width = Math.min(available, active ? getWidth() ?? available : available);
    return { width, margin: Math.floor((available - width) / 2) };
  };
  const restore = patchComponentMethods(component, {
    render: (render) => (available) => {
      const { width, margin } = geometry(available);
      const source = render.call(component, width);
      if (!margin) return source;
      if (cache?.source === source && cache.margin === margin) return cache.lines;
      const padding = " ".repeat(margin);
      const lines = source.map((line) => {
        // keep native prompt zones at column zero and image placeholder rows empty.
        if (!line) return line;
        const prefix = zonePrefix.exec(line)?.[0] ?? "";
        return prefix + padding + line.slice(prefix.length);
      });
      cache = { source, margin, lines };
      return lines;
    },
    handleMouse: (handleMouse) => (event) => {
      const { width, margin } = geometry(event.width);
      if (event.x < margin || event.x >= margin + width) return undefined;
      return handleMouse.call(component, { ...event, x: event.x - margin, width });
    },
  }, unsupported);
  return () => {
    active = false;
    cache = undefined;
    restore();
  };
}
