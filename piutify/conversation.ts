import { Container, type Component } from "@earendil-works/pi-tui";

const layoutNode = Symbol.for("@earendil-works/pi-tui/layout-node");
const zonePrefix = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

export function installConversationColumn(component: Component | undefined, getWidth: () => number | undefined): () => void {
  if (!(component instanceof Container) || layoutNode in component || !Object.isExtensible(component)) {
    throw new Error("piutify: unsupported native conversation layout");
  }
  const descriptors = {
    render: Object.getOwnPropertyDescriptor(component, "render"),
    handleMouse: Object.getOwnPropertyDescriptor(component, "handleMouse"),
  };
  if (Object.values(descriptors).some((descriptor) => descriptor && !descriptor.configurable)) {
    throw new Error("piutify: unsupported native conversation layout");
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with .call(); cleanup preserves the original descriptors.
  const { render, handleMouse } = component;
  let active = true;
  let cache: { source: readonly string[]; margin: number; lines: readonly string[] } | undefined;
  const geometry = (available: number) => {
    const width = Math.min(available, active ? getWidth() ?? available : available);
    return { width, margin: Math.floor((available - width) / 2) };
  };
  const wrappedRender: Container["render"] = (available) => {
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
  };
  const wrappedMouse: Container["handleMouse"] = (event) => {
    const { width, margin } = geometry(event.width);
    if (event.x < margin || event.x >= margin + width) return undefined;
    return handleMouse.call(component, { ...event, x: event.x - margin, width });
  };
  Object.defineProperties(component, {
    render: { configurable: true, enumerable: true, writable: true, value: wrappedRender },
    handleMouse: { configurable: true, enumerable: true, writable: true, value: wrappedMouse },
  });
  return () => {
    active = false;
    cache = undefined;
    for (const key of ["render", "handleMouse"] as const) {
      if (component[key] !== (key === "render" ? wrappedRender : wrappedMouse)) continue;
      const descriptor = descriptors[key];
      if (descriptor) Object.defineProperty(component, key, descriptor);
      else Reflect.deleteProperty(component, key);
    }
  };
}
