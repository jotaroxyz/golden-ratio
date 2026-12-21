import {Container, type Component} from "@earendil-works/pi-tui";
import {hasLayoutNode, patchComponentMethods} from "../host.ts";
import {attempt, columns} from "./support.ts";

const zonePrefix = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const unsupported = () => new Error("piutify: unsupported native conversation layout");

export function installConversationColumn(component: Component | undefined, getWidth: () => number | undefined): () => void {
  if (!(component instanceof Container) || hasLayoutNode(component)) throw unsupported();
  let active = true;
  let cache: { source?: readonly string[]; margin: number; lines: readonly string[] } = { margin: 0, lines: [] };

  const geometry = (available: number): [width: number, margin: number] => {
    const total = columns(available);
    const configured = active ? getWidth() : undefined;
    const target = configured === undefined ? total : Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : total;
    const width = Math.min(total, target);
    return [width, Math.floor((total - width) / 2)];
  };

  const restore = patchComponentMethods(component, {
    render: (render) => (available) => {
      try {
        const [width, margin] = geometry(available);
        const source = render.call(component, width);
        if (!margin) return source;
        if (cache.source === source && cache.margin === margin) return cache.lines;
        const previous = cache;
        const padding = " ".repeat(margin);
        cache = { source, margin, lines: source.map((line, index) => {
          if (previous.margin === margin && previous.source?.[index] === line) {
            const prior = previous.lines[index];
            if (prior !== undefined) return prior;
          }
          // keep native prompt zones at column zero and image placeholder rows empty.
          if (!line) return line;
          const prefix = zonePrefix.exec(line)?.[0] ?? "";
          return prefix + padding + line.slice(prefix.length);
        }) };
        return cache.lines;
      } catch {
        cache = { margin: 0, lines: [] };
        return attempt(() => render.call(component, columns(available)), []);
      }
    },
    handleMouse: (handleMouse) => (event) => attempt(() => {
      const [width, margin] = geometry(event.width);
      if (event.x < margin || event.x >= margin + width) return undefined;
      return handleMouse.call(component, { ...event, x: event.x - margin, width });
    }, undefined),
  }, unsupported);

  return () => {
    active = false;
    cache = { margin: 0, lines: [] };
    restore();
  };
}
