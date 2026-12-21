import { Container, type Component } from "@earendil-works/pi-tui";
import { hasLayoutNode, patchComponentMethods } from "../host.ts";
const zonePrefix = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const unsupported = () => new Error("piutify: unsupported native conversation layout");

export function installConversationColumn(component: Component | undefined, getWidth: () => number | undefined): () => void {
  if (!(component instanceof Container) || hasLayoutNode(component)) throw unsupported();
  let active = true;
  let cache: { source: readonly string[]; margin: number; lines: readonly string[] } | undefined;
  const geometry = (available: number) => {
    const total = Number.isFinite(available) ? Math.max(0, Math.floor(available)) : 0;
    const configured = active ? getWidth() : undefined;
    const target = configured === undefined ? total : Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : total;
    const width = Math.min(total, target);
    return { width, margin: Math.floor((total - width) / 2) };
  };
  const restore = patchComponentMethods(component, {
    render: (render) => (available) => {
      try {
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
      } catch {
        cache = undefined;
        try { return render.call(component, Number.isFinite(available) ? Math.max(0, Math.floor(available)) : 0); } catch { return []; }
      }
    },
    handleMouse: (handleMouse) => (event) => {
      try {
        const { width, margin } = geometry(event.width);
        if (event.x < margin || event.x >= margin + width) return undefined;
        return handleMouse.call(component, { ...event, x: event.x - margin, width });
      } catch {
        try { return handleMouse.call(component, event); } catch { return undefined; }
      }
    },
  }, unsupported);
  return () => {
    active = false;
    cache = undefined;
    restore();
  };
}
