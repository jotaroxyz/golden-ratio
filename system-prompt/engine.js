// @ts-check
/** @import { DiffLine, PromptBlock, PromptProfile, PromptConfig, PromptSnapshot, PromptSource, PromptDocument, EditorState, RevisionSummary } from './model.ts' */
/** @import { Task, DocumentTask } from './client.js' */

export class PromptValidationError extends Error {}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const invalid = (/** @type {string} */ message) => { throw new PromptValidationError(message); };
const textOf = (/** @type {unknown} */ value, /** @type {string} */ field) => typeof value === "string" ? value : invalid(`${field} must be a string`);
const controlCharacters = /[\x00-\x1f\x7f]/;
const namedOf = (/** @type {unknown} */ value, /** @type {string} */ field) => {
  if (typeof value !== "string" || !value.trim()) invalid(`${field} must be a nonempty string`);
  if (controlCharacters.test(/** @type {string} */ (value))) invalid(`${field} must not contain control characters`);
  return /** @type {string} */ (value);
};
const boolOf = (/** @type {unknown} */ value, /** @type {string} */ field) => typeof value === "boolean" ? value : invalid(`${field} must be a boolean`);
const listOf = (/** @type {unknown} */ value, /** @type {string} */ message, /** @type {boolean} */ nonempty = false) => Array.isArray(value) && (!nonempty || value.length) ? value : invalid(message);
/** @template T @param {T[]} items @param {string} message @param {(item: T) => unknown} [key] @returns {T[]} */
const uniqueOf = (items, message, key = (item) => item) => new Set(items.map(key)).size === items.length ? items : invalid(message);
const check = (/** @type {unknown} */ condition, /** @type {string} */ message) => (condition ? undefined : invalid(message));

const blockOf = (/** @type {unknown} */ entry) => {
  const block = object(entry) ? entry : invalid("invalid prompt block");
  const source = block.source === null ? null : namedOf(block.source, "block source");
  return { id: namedOf(block.id, "block id"), name: namedOf(block.name, "block name"), source, enabled: boolOf(block.enabled, "block enabled"),
    text: block.text === null && source !== null ? null : textOf(block.text, "block text") };
};
const variableOf = (/** @type {[string, unknown]} */ [key, value]) => /^[\w.:-]+$/.test(key)
  ? /** @type {[string, string]} */ ([key, textOf(value, `variable ${key}`)]) : invalid(`invalid variable name: ${key}`);

export const newProfile = () => /** @type {PromptProfile} */ ({ id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
  includeNew: true, interpolate: false, variables: {}, disabledTools: [] });

export function parseProfile(/** @type {unknown} */ value) {
  const data = object(value) ? value : invalid("invalid profile");
  const id = namedOf(data.id, "profile id");
  const name = namedOf(data.name, "profile name");
  const mode = data.mode === "blocks" || data.mode === "raw" ? data.mode : invalid("profile mode must be blocks or raw");
  const blocks = uniqueOf(listOf(data.blocks, "profile blocks must be an array").map(blockOf), "block ids must be unique within a profile", (block) => block.id);
  const variables = object(data.variables) ? Object.fromEntries(Object.entries(data.variables).map(variableOf)) : invalid("profile variables must be an object");
  const disabledTools = uniqueOf((data.disabledTools === undefined ? [] : listOf(data.disabledTools, "profile disabledTools must be an array")).map((entry) => namedOf(entry, "disabled tool")),
    "disabled tool names must be unique");
  return /** @type {PromptProfile} */ ({ id, name, mode, raw: textOf(data.raw, "raw prompt"), blocks, includeNew: boolOf(data.includeNew, "includeNew"),
    interpolate: boolOf(data.interpolate, "interpolate"), variables, disabledTools });
}

export function parseConfig(/** @type {unknown} */ value) {
  const data = object(value) && value.version === 2 ? value : invalid("expected a version 2 prompt configuration");
  const profiles = uniqueOf(listOf(data.profiles, "at least one profile is required", true).map(parseProfile), "profile ids must be unique", (profile) => profile.id);
  const active = namedOf(data.active, "active profile");
  check(profiles.some((profile) => profile.id === active), "active profile does not exist");
  return /** @type {PromptConfig} */ ({ version: 2, enabled: boolOf(data.enabled, "enabled"), active, profiles });
}

export function migrateConfig(/** @type {unknown} */ section) {
  const data = object(section) ? section : invalid("invalid system-prompt configuration");
  if (data.version !== undefined) return parseConfig(data);
  const enabled = data.enabled === undefined ? false : boolOf(data.enabled, "enabled");
  const prompt = data.prompt === undefined ? undefined : textOf(data.prompt, "prompt");
  const profile = /** @type {PromptProfile} */ (prompt !== undefined ? { ...newProfile(), mode: "raw", raw: prompt }
    : enabled ? invalid("an enabled legacy configuration requires prompt text") : newProfile());
  return /** @type {PromptConfig} */ ({ version: 2, enabled, active: profile.id, profiles: [profile] });
}

export const estimateTokens = (/** @type {string} */ text) => Math.ceil(text.length / 3.5);

export const normalizeNewlines = (/** @type {string} */ value) => value.replace(/\r\n?/g, "\n");
export const singleLine = (/** @type {string} */ value) => value.replace(/[\r\n]/g, "");
/** @template T @param {Record<string, T>} record @param {(value: T) => T} map @returns {Record<string, T>} */
const mapRecord = (record, map) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]));
/** @template T @param {T[]} items @param {(item: T) => object} fields @returns {T[]} */
const mapItems = (items, fields) => items.map((item) => ({ ...item, ...fields(item) }));
/** Canonicalize every text surface exactly like the browser renderer. @param {PromptSnapshot} snapshot @returns {PromptSnapshot} */
export function normalizePromptSnapshot(snapshot) {
  return {
    ...snapshot,
    defaultPrompt: normalizeNewlines(snapshot.defaultPrompt),
    variables: mapRecord(snapshot.variables, normalizeNewlines),
    cwd: singleLine(snapshot.cwd),
    model: singleLine(snapshot.model),
    provider: singleLine(snapshot.provider),
    sources: mapItems(snapshot.sources, (source) => ({
      name: singleLine(source.name),
      text: normalizeNewlines(source.text),
      paths: source.paths.map(singleLine),
    })),
    files: mapItems(snapshot.files, (file) => ({ path: singleLine(file.path), content: normalizeNewlines(file.content) })),
    skills: mapItems(snapshot.skills, (skill) => ({
      name: singleLine(skill.name),
      description: normalizeNewlines(skill.description),
      filePath: singleLine(skill.filePath),
    })),
    tools: snapshot.tools.map(singleLine),
    ...(snapshot.toolSnippets ? { toolSnippets: mapRecord(snapshot.toolSnippets, normalizeNewlines) } : {}),
    ...(snapshot.toolGuidelines ? { toolGuidelines: mapRecord(snapshot.toolGuidelines, (value) => value.map(normalizeNewlines)) } : {}),
    ...(snapshot.promptGuidelines ? { promptGuidelines: snapshot.promptGuidelines.map(normalizeNewlines) } : {}),
  };
}

/** @param {string[]} tools @param {Record<string, string[]>} toolGuidelines @param {string[]} promptGuidelines */
function buildRules(tools, toolGuidelines, promptGuidelines) {
  const rules = /** @type {string[]} */ ([]);
  const seen = new Set();
  /** @param {string} rule */
  const add = (rule) => {
    const normalized = String(rule ?? "").trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };
  const hasBash = tools.includes("bash");
  const hasPowerShell = tools.includes("powershell");
  const hasGrep = tools.includes("grep");
  const hasFind = tools.includes("find");
  const hasLs = tools.includes("ls");
  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    add(hasBash && hasPowerShell ? "Use bash or PowerShell for file operations like listing, searching, and finding files"
      : hasPowerShell ? "Use PowerShell for file operations like listing, searching, and finding files"
        : "Use bash for file operations like ls, rg, find");
  }
  for (const name of tools) for (const rule of toolGuidelines[name] ?? []) add(rule);
  for (const rule of promptGuidelines) add(rule);
  add("Be concise in your responses");
  add("Show file paths clearly when working with files");
  return rules.map((rule) => `- ${rule}`).join("\n");
}

const skillUsage = /Use the read tool to load a skill's file when the task matches its description\.|Use bash to load a skill's file when the task matches its description\.|Load a skill's file when the task matches its description\./;

const nativeToolsBody = (/** @type {string[]} */ tools, /** @type {Record<string, string>} */ snippets) => {
  const visible = tools.filter((name) => Boolean(snippets[name]));
  const body = visible.length > 0 ? visible.map((name) => `- ${name}: ${snippets[name]}`).join("\n") : "(none)";
  return `<tools>\n${body}\n\nAdditional tools may be available.\n</tools>`;
};
const nativeRulesBody = (/** @type {string[]} */ tools, /** @type {Record<string, string[]>} */ toolGuidelines, /** @type {string[]} */ promptGuidelines) =>
  `<rules>\n${buildRules(tools, toolGuidelines, promptGuidelines)}\n</rules>`;
/** @param {PromptSource} source @param {PromptSnapshot} snapshot */
const isNativeSource = (source, snapshot) => {
  if (source.kind === "pi") return true;
  if (source.kind !== undefined) return false;
  // Legacy snapshots may lack provenance; only rewrite text matching the canonical generated form.
  if (source.id === "tools") {
    if (snapshot.toolSnippets) return source.text === nativeToolsBody(snapshot.tools, snapshot.toolSnippets);
    const sameNames = (/** @type {string[]} */ names) => names.length === snapshot.tools.length
      && new Set(names).size === names.length && names.every((name) => snapshot.tools.includes(name));
    const compact = /^tools:\s*([^\n]*)$/.exec(source.text);
    if (compact) return sameNames((compact[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean));
    if (source.text.startsWith("<tools>\n") && source.text.endsWith("\n\nAdditional tools may be available.\n</tools>")) {
      const body = source.text.slice("<tools>\n".length, -"\n\nAdditional tools may be available.\n</tools>".length);
      return body === "(none)" || (body.split("\n").every((line) => /^- [^:]+: /.test(line))
        && sameNames(body.split("\n").map((line) => /^- ([^:]+): /.exec(line)?.[1] ?? "")));
    }
    return false;
  }
  if (source.id === "rules") return snapshot.toolGuidelines !== undefined
    && source.text === nativeRulesBody(snapshot.tools, snapshot.toolGuidelines, snapshot.promptGuidelines ?? []);
  if (source.id === "skills") return skillUsage.test(source.text)
    && (source.text.includes("<available_skills>") || source.text.startsWith("The following skills provide specialized instructions"));
  return false;
};

const bashCapabilityLine = "bash accepts only these vetted commands:";
const capabilityLine = /^(?:allowed tools: .*\.|no tools are allowed\.|bash accepts only these vetted commands:.*)$/;
/** @param {string} text @param {string[]} knownTools @param {string[]} tools */
function filterPersonaCapabilities(text, knownTools, tools) {
  const known = new Set(knownTools);
  const allowedToolNames = new Set(tools);
  const openTag = "<golden_ratio_persona>\n";
  const closeTag = "\n</golden_ratio_persona>";
  const wrapped = text.startsWith(openTag) && text.endsWith(closeTag);
  const body = wrapped ? text.slice(openTag.length, -closeTag.length) : text;
  const lines = body.split("\n");
  const note = "you are a subagent. complete the assigned task without delegating to other agents.";
  let end = lines.length;
  if (end >= 2 && lines[end - 1] === note && lines[end - 2] === "") end -= 2;
  let start = end;
  while (start > 0 && capabilityLine.test(lines[start - 1] ?? "")) start--;
  if (start === end || (start > 0 && lines[start - 1] !== "")) return text;
  const block = lines.slice(start, end);
  const first = block[0] ?? "";
  const allowedMatch = /^allowed tools: (.*)\.$/.exec(first);
  if (allowedMatch) {
    const allowed = (allowedMatch[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
    // Only canonical generated capability lines can be rewritten; arbitrary persona body text stays intact.
    if (allowed.length === 0 || allowed.some((name) => !known.has(name))) return text;
    if (block.length > 2 || (block.length === 2 && !(block[1] ?? "").startsWith(bashCapabilityLine))) return text;
  } else if (first === "no tools are allowed.") {
    if (block.length !== 1) return text;
  } else {
    return text;
  }
  let changed = false;
  const mapped = block.flatMap((line, lineIndex) => {
    if (lineIndex === 0 && allowedMatch) {
      const allowed = (allowedMatch[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean).filter((name) => allowedToolNames.has(name));
      const next = allowed.length > 0 ? `allowed tools: ${allowed.join(", ")}.` : "no tools are allowed.";
      if (next !== line) changed = true;
      return [next];
    }
    if (line.startsWith(bashCapabilityLine) && !allowedToolNames.has("bash")) {
      changed = true;
      return [];
    }
    return [line];
  });
  if (!changed) return text;
  const prefix = start > 0 ? lines.slice(0, start - 1) : [];
  const tail = lines.slice(end);
  const parts = [];
  if (prefix.length > 0) parts.push(prefix.join("\n"));
  if (mapped.length > 0) parts.push(mapped.join("\n"));
  if (tail.length > 0) {
    const tailText = tail.join("\n").replace(/^\n/, "");
    if (tailText.length > 0) parts.push(tailText);
  }
  const filtered = parts.join("\n\n");
  return wrapped ? `${openTag}${filtered}${closeTag}` : filtered;
}

/** @param {PromptProfile} profile @param {PromptSnapshot} snapshot @returns {{ snapshot: PromptSnapshot, tools: string[] }} */
function effectiveSnapshot(profile, snapshot) {
  const requestedList = profile.disabledTools ?? [];
  const requested = new Set(requestedList);
  const disabled = new Set(requestedList.filter((name) => snapshot.tools.includes(name)));
  const knownTools = [...new Set([...snapshot.tools, ...requestedList])];
  if (requested.size === 0) return { snapshot, tools: snapshot.tools };
  const tools = snapshot.tools.filter((name) => !disabled.has(name));
  let changed = false;
  /** @param {PromptSource} source @param {string} text */
  const mapped = (source, text) => {
    if (text !== source.text) changed = true;
    return [{ ...source, text }];
  };
  const sources = snapshot.sources.flatMap((source) => {
    if (source.id === "golden_ratio_subagents" && requested.has("delegate")) {
      changed = true;
      return [{ ...source, suppressedBy: "disabled-tool:delegate" }];
    }
    if (source.id === "golden_ratio_persona") return mapped(source, filterPersonaCapabilities(source.text, knownTools, tools));
    if (!isNativeSource(source, snapshot)) return [source];
    if (source.id === "tools") {
      const snippets = snapshot.toolSnippets;
      if (snippets) return mapped(source, nativeToolsBody(tools, snippets));
      if (/^tools:\s*[^\n]*$/.test(source.text)) return mapped(source, tools.length > 0 ? `tools: ${tools.join(", ")}` : "");
      const text = source.text.split("\n").filter((line) => {
        const match = /^- ([^:]+): /.exec(line);
        return !match?.[1] || !disabled.has(match[1]);
      }).join("\n");
      return mapped(source, text);
    }
    if (source.id === "rules" && snapshot.toolGuidelines) {
      return mapped(source, nativeRulesBody(tools, snapshot.toolGuidelines, snapshot.promptGuidelines ?? []));
    }
    if (source.id === "skills") {
      const reader = tools.includes("read") ? "Use the read tool to load a skill's file when the task matches its description."
        : tools.includes("bash") ? "Use bash to load a skill's file when the task matches its description."
          : "Load a skill's file when the task matches its description.";
      return mapped(source, source.text.replace(skillUsage, reader));
    }
    return [source];
  });
  const joinSections = (/** @type {PromptSnapshot["sources"]} */ items) =>
    items.filter((source) => !source.suppressedBy).map((source) => source.text).filter((text) => text.length > 0).join("\n\n");
  const defaultPrompt = changed && snapshot.defaultPrompt === joinSections(snapshot.sources) ? joinSections(sources) : snapshot.defaultPrompt;
  return { snapshot: { ...snapshot, sources, defaultPrompt }, tools };
}

/** @param {PromptProfile} profile @param {PromptSnapshot} current */
function resolveBlocksFromEffective(profile, current) {
  const sources = new Map(current.sources.map((source) => [source.id, source]));
  const used = new Set(profile.blocks.map((block) => block.source));
  const ids = new Set(profile.blocks.map((block) => block.id));
  /** @param {string} id */
  const fresh = (id) => {
    while (ids.has(id)) id += ":new";
    ids.add(id);
    return id;
  };
  const added = profile.includeNew ? current.sources.filter((source) => !used.has(source.id) && !source.suppressedBy).map((source) => ({
    id: fresh(`native:${source.id}`), name: source.name, source: source.id, enabled: true, text: null })) : [];
  return [...profile.blocks, ...added].map((block) => {
    const source = block.source === null ? undefined : sources.get(block.source);
    const suppressedBy = source?.suppressedBy;
    return { ...block, content: block.text ?? (suppressedBy ? "" : source?.text ?? ""), live: block.text === null,
      available: block.source === null || !!source, suppressed: Boolean(suppressedBy), suppressedBy,
      kind: source?.kind ?? "custom", paths: source?.paths ?? [] };
  });
}

export function resolveBlocks(/** @type {PromptProfile} */ profile, /** @type {PromptSnapshot} */ snapshot) {
  return resolveBlocksFromEffective(profile, effectiveSnapshot(profile, snapshot).snapshot);
}

const lineCount = (/** @type {string} */ text) => {
  if (!text) return 0;
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
  return lines;
};

export function compose(/** @type {PromptProfile} */ profile, /** @type {PromptSnapshot} */ snapshot) {
  const effective = effectiveSnapshot(profile, snapshot);
  const current = effective.snapshot;
  const values = /** @type {Record<string, string>} */ (profile.interpolate ? Object.fromEntries([...Object.entries(current.variables), ["pi", current.defaultPrompt],
    ...current.sources.map((source) => [`section:${source.id}`, source.suppressedBy ? "" : source.text]), ...Object.entries(profile.variables)]) : {});
  const unresolved = /** @type {Set<string>} */ (new Set());
  // Intentionally stricter than the flex template helper: namespaced keys only, no fallback syntax,
  // and unknown placeholders are preserved so warning diagnostics can point at them.
  const expand = (/** @type {string} */ input, /** @type {boolean} */ collect = true) =>
    !profile.interpolate ? input : input.replace(/\{\{\s*([\w.:-]+)\s*\}\}/g, (match, /** @type {string} */ key) => {
    if (Object.hasOwn(values, key)) return /** @type {string} */ (values[key]);
    collect && unresolved.add(key);
    return match;
  });
  const blocks = resolveBlocksFromEffective(profile, current).map((block) => {
    const rendered = block.live ? block.content : expand(block.content, profile.mode === "blocks" && block.enabled);
    return { ...block, rendered, tokens: estimateTokens(rendered) };
  });
  const prompt = profile.mode === "raw" ? expand(profile.raw) : blocks.filter((block) => block.enabled && block.rendered !== "").map((block) => block.rendered).join("\n\n");
  /** @type {{ tokens: number; characters: number; lines: number; enabled: number; total: number } | undefined} */
  let stats;
  return { prompt, blocks, tools: effective.tools, unresolved: [...unresolved],
    missing: profile.mode === "raw" ? [] : blocks.filter((block) => block.enabled && block.live && !block.available && !block.suppressed).map((block) => block.name),
    get stats() {
      const value = (stats ??= { tokens: estimateTokens(prompt), characters: prompt.length, lines: lineCount(prompt),
        enabled: blocks.filter((block) => block.enabled).length, total: blocks.length });
      return value;
    } };
}

const HTML_ENTITIES = /** @type {Record<string, string>} */ ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" });
export const escapeHtml = (/** @type {string} */ value) => value.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character] ?? character);
/** Find the end of a raw inline tag starting at `<`, honoring quoted attributes; returns -1 when it is not a tag. */
const matchTagEnd = (/** @type {string} */ line, /** @type {number} */ start) => {
  let index = start + 1;
  if (line[index] === "/") index++;
  const nameStart = index;
  while (index < line.length && /[\w:.-]/.test(line[index] ?? "")) index++;
  if (index === nameStart || !/[\s/>]/.test(line[index] ?? "")) return -1;
  while (index < line.length) {
    const character = line[index] ?? "";
    if (character === ">") return index + 1;
    // Another `<` ends this candidate so repeated unclosed tags cannot rescan the line.
    if (character === "<") return -1;
    if (character === "/" || /\s/.test(character)) { index++; continue; }
    const attributeStart = index;
    while (index < line.length && !/[\s=/>]/.test(line[index] ?? "")) {
      if (line[index] === "<") return -1;
      index++;
    }
    if (index === attributeStart) return -1;
    let next = index;
    while (next < line.length && /\s/.test(line[next] ?? "")) next++;
    if (line[next] !== "=") { index = next; continue; }
    next++;
    while (next < line.length && /\s/.test(line[next] ?? "")) next++;
    const quote = line[next];
    if (quote === '"' || quote === "'") {
      next++;
      while (next < line.length && line[next] !== quote && line[next] !== "<") next++;
      if (next >= line.length || line[next] === "<") return -1;
      index = next + 1;
    } else {
      const valueStart = next;
      while (next < line.length && !/[\s>]/.test(line[next] ?? "")) {
        if (line[next] === "<") return -1;
        next++;
      }
      if (next === valueStart) return -1;
      index = next;
    }
  }
  return -1;
};
const nextHighlightToken = (/** @type {string} */ line, /** @type {number} */ from) => {
  for (let index = from; index < line.length; index++) {
    const character = line[index];
    if (character === "<") {
      const end = matchTagEnd(line, index);
      if (end > 0) return { start: index, end, kind: "syntax-tag" };
    } else if (character === "{" && line[index + 1] === "{") {
      let close = index + 2;
      while (close < line.length && line[close] !== "{" && line[close] !== "}") close++;
      if (close > index + 2 && line[close] === "}" && line[close + 1] === "}") return { start: index, end: close + 2, kind: "syntax-variable" };
    } else if (character === "`") {
      const close = line.indexOf("`", index + 1);
      if (close > index + 1) return { start: index, end: close + 1, kind: "syntax-code" };
    }
  }
  return undefined;
};
const highlightLine = (/** @type {string} */ line) => {
  if (/^#{1,6}\s/.test(line)) return `<span class="syntax-heading">${escapeHtml(line)}</span>`;
  let html = "";
  let cursor = 0;
  for (let token = nextHighlightToken(line, 0); token; token = nextHighlightToken(line, cursor)) {
    html += escapeHtml(line.slice(cursor, token.start));
    html += `<span class="${token.kind}">${escapeHtml(line.slice(token.start, token.end))}</span>`;
    cursor = token.end;
  }
  return html + escapeHtml(line.slice(cursor));
};
export const highlight = (/** @type {string} */ text) => text.includes("\n") ? text.split("\n").map(highlightLine).join("\n") : highlightLine(text);
const appendLines = (/** @type {DiffLine[]} */ target, /** @type {DiffLine["type"]} */ type, /** @type {string[]} */ items,
  /** @type {number} */ from = 0, /** @type {number} */ to = items.length) => {
  for (let index = from; index < to; index++) {
    const text = items[index];
    if (text !== undefined) target.push({ type, text });
  }
};

export function diffLines(/** @type {string} */ before, /** @type {string} */ after) {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let suffix = 0;
  while (suffix < a.length - start && suffix < b.length - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const endA = a.length - suffix;
  const endB = b.length - suffix;
  const result = /** @type {DiffLine[]} */ ([]);
  appendLines(result, "same", a, 0, start);
  const n = endA - start;
  const m = endB - start;
  // bound work for unrelated large prompts; common prefixes and suffixes still survive.
  if (n > 0 && m > 0 && n * m <= 1_000_000) {
    const width = m + 1;
    let below = new Uint32Array(width);
    let row = new Uint32Array(width);
    const choices = new Uint8Array(Math.ceil((n * m) / 8));
    // indexes stay within the allocated rows and choice bitset for the trimmed line ranges.
    for (let i = n - 1; i >= 0; i--) {
      row[m] = 0;
      for (let j = m - 1; j >= 0; j--) {
        if (a[start + i] === b[start + j]) row[j] = (below[j + 1] ?? 0) + 1;
        else {
          const down = below[j] ?? 0;
          const right = row[j + 1] ?? 0;
          if (down >= right) {
            row[j] = down;
            const cell = i * m + j;
            choices[cell >> 3] = (choices[cell >> 3] ?? 0) | (1 << (cell & 7));
          } else row[j] = right;
        }
      }
      [below, row] = [row, below];
    }
    let [i, j] = [0, 0];
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        result.push({ type: "same", text: /** @type {string} */ (a[start + i++]) });
        j++;
      } else {
        const cell = i * m + j;
        if (((choices[cell >> 3] ?? 0) & (1 << (cell & 7))) !== 0) result.push({ type: "remove", text: /** @type {string} */ (a[start + i++]) });
        else result.push({ type: "add", text: /** @type {string} */ (b[start + j++]) });
      }
    }
    appendLines(result, "remove", a, start + i, endA);
    appendLines(result, "add", b, start + j, endB);
  } else {
    appendLines(result, "remove", a, start, endA);
    appendLines(result, "add", b, start, endB);
  }
  appendLines(result, "same", a, endA, a.length);
  return result;
}
const serializedValue = (/** @type {unknown} */ value) => JSON.stringify(value);
const copyValue = (/** @type {any} */ value) => structuredClone(value);
const UNDO_LIMIT = 80;
const UNDO_BUDGET = 4 * 1024 * 1024;

export class RequestError extends Error {
  status = 0;
  constructor(/** @type {number} */ status, /** @type {string} */ message) {
    super(message);
    Object.assign(this, { name: "RequestError", status });
  }
}

export class PromptDocumentModel {
  _draft = /** @type {PromptConfig | null} */ (null);
  _saved = /** @type {PromptConfig | null} */ (null);
  _draftText = "";
  _savedText = "";
  _snapshot = /** @type {PromptSnapshot | null} */ (null);
  applied = /** @type {EditorState["applied"]} */ (null);
  remote = /** @type {EditorState | null} */ (null);
  revision = "";
  loaded = false;
  conflict = false;
  history = /** @type {RevisionSummary[]} */ ([]);
  undoStack = /** @type {PromptConfig[]} */ ([]);
  redoStack = /** @type {PromptConfig[]} */ ([]);
  _undoTexts = /** @type {string[]} */ ([]);
  _redoTexts = /** @type {string[]} */ ([]);
  knownTools = /** @type {string[]} */ ([]);
  editGroup = "";
  editTime = 0;
  draftGeneration = 0;
  pendingVariable = { name: "", value: "" };

  constructor(clock = () => Date.now()) { this.clock = clock; }

  get draft() { return this._draft ?? this.missing(); }

  get saved() { return this._saved ?? this.missing(); }

  get snapshot() { return this._snapshot ?? this.missing(); }

  /** @returns {never} */ missing() { throw new Error("document is not loaded"); }
  hasPendingVariable() { return this.pendingVariable.name !== "" || this.pendingVariable.value !== ""; }

  setPendingVariable(/** @type {string} */ name, /** @type {string} */ value) {
    if (this.pendingVariable.name === name && this.pendingVariable.value === value) return;
    this.pendingVariable = { name, value };
    this.noteDraftChange();
  }

  clearPendingVariable() {
    if (!this.hasPendingVariable()) return false;
    this.pendingVariable = { name: "", value: "" };
    this.noteDraftChange();
    return true;
  }

  noteDraftChange() { this.draftGeneration++; }

  differs() { return this._draft !== null && this._saved !== null && this._draftText !== this._savedText; }

  isDirty() { return this.loaded && (this.differs() || (this._draft !== null && this._saved !== null && this.hasPendingVariable())); }

  documentChanged() { return this.loaded && this.differs(); }

  reset(/** @type {EditorState} */ state) {
    const draft = copyValue(state.config);
    const text = serializedValue(draft);
    Object.assign(this, { _draft: draft, _saved: copyValue(state.config), _draftText: text, _savedText: text, _snapshot: state.snapshot, revision: state.revision,
      history: state.history, applied: state.applied, undoStack: [], redoStack: [], _undoTexts: [], _redoTexts: [], editGroup: "", editTime: 0, conflict: false, remote: null, loaded: true,
      knownTools: [...new Set([...state.snapshot.tools, ...state.config.profiles.flatMap((profile) => profile.disabledTools ?? [])])] });
    this.noteDraftChange();
  }

  applyRefresh(/** @type {EditorState} */ state) {
    Object.assign(this, { _snapshot: state.snapshot, applied: state.applied, history: state.history });
    if (state.revision === this.revision) {
      if (this.conflict || this.remote) Object.assign(this, { conflict: false, remote: null });
      return;
    }
    if (this.isDirty() || this.conflict) Object.assign(this, { conflict: true, remote: state });
    else this.reset(state);
  }

  applySave(/** @type {PromptDocument} */ result, /** @type {boolean} */ unchanged) {
    const saved = copyValue(result.config);
    const text = serializedValue(saved);
    if (unchanged) {
      Object.assign(this, { _saved: saved, _savedText: text, _draft: copyValue(result.config), _draftText: text, revision: result.revision, history: result.history });
    } else {
      Object.assign(this, { _saved: saved, _savedText: text, revision: result.revision, history: result.history });
    }
  }

  keepDraft() {
    if (!this.remote) return false;
    const saved = copyValue(this.remote.config);
    Object.assign(this, { _saved: saved, _savedText: serializedValue(saved), revision: this.remote.revision, history: this.remote.history, remote: null, conflict: false, editGroup: "" });
    return true;
  }

  _pushHistory(/** @type {PromptConfig[]} */ stack, /** @type {string[]} */ texts, /** @type {PromptConfig} */ entry, /** @type {string} */ text) {
    stack.push(entry);
    texts.push(text);
    let bytes = texts.reduce((total, item) => total + item.length, 0);
    while (stack.length > UNDO_LIMIT || (stack.length > 1 && bytes > UNDO_BUDGET)) {
      stack.shift();
      bytes -= (texts.shift()?.length ?? 0);
    }
  }

  _commit(/** @type {PromptConfig | null} */ previous, /** @type {string} */ previousText, /** @type {string} */ group,
    /** @type {string} */ nextText, /** @type {number} */ now) {
    if (previous !== null) this._pushHistory(this.undoStack, this._undoTexts, previous, previousText);
    Object.assign(this, { editGroup: group, editTime: now, redoStack: [], _redoTexts: [] });
    if (this.undoStack.length > 0 && this._undoTexts[this._undoTexts.length - 1] === nextText) {
      this.undoStack.pop();
      this._undoTexts.pop();
      this.editGroup = "";
    }
    this._draftText = nextText;
    this.noteDraftChange();
  }

  mutate(/** @type {(config: PromptConfig) => void} */ update, /** @type {string} */ group = "") {
    if (!this.loaded || !this._draft) return false;
    const now = this.clock();
    const previousText = this._draftText;
    const push = !group || group !== this.editGroup || now - this.editTime > 800;
    const previous = push ? copyValue(this._draft) : null;
    try {
      update(this._draft);
    } catch (error) {
      this._draftText = serializedValue(this._draft);
      throw error;
    }
    const nextText = serializedValue(this._draft);
    if (nextText === previousText) return false;
    this._commit(previous, previousText, group, nextText, now);
    return true;
  }

  replaceDraft(/** @type {PromptConfig} */ next, /** @type {string} */ group = "") {
    if (!this.loaded || !this._draft) return false;
    const nextDraft = copyValue(next);
    const nextText = serializedValue(nextDraft);
    if (nextText === this._draftText) {
      this._draft = nextDraft;
      return false;
    }
    const now = this.clock();
    const previousText = this._draftText;
    const push = !group || group !== this.editGroup || now - this.editTime > 800;
    const previous = push ? copyValue(this._draft) : null;
    this._draft = nextDraft;
    this._commit(previous, previousText, group, nextText, now);
    return true;
  }

  undo(/** @type {boolean} */ redo = false) {
    if (!this.loaded || !this._draft) return false;
    const from = redo ? this.redoStack : this.undoStack;
    const fromTexts = redo ? this._redoTexts : this._undoTexts;
    const next = from.pop();
    if (!next) return false;
    const nextText = fromTexts.pop() ?? serializedValue(next);
    const to = redo ? this.undoStack : this.redoStack;
    const toTexts = redo ? this._undoTexts : this._redoTexts;
    this._pushHistory(to, toTexts, copyValue(this._draft), this._draftText);
    Object.assign(this, { _draft: next, _draftText: nextText, editGroup: "" });
    this.noteDraftChange();
    return true;
  }
}

/** @typedef {object} DocumentTransport
 * @property {() => Promise<EditorState>} state
 * @property {(submitted: { config: PromptConfig; revision: string }) => Promise<PromptDocument>} save
 * @property {(id: string) => Promise<PromptConfig>} history
 */

let failureSequence = 0;
/** @returns {number} */
export const nextFailureSequence = () => ++failureSequence;

/** @typedef {{ task: Task; message: string; retry: (() => unknown) | null; seq: number }} DocumentFailure */

const CHANGED_MESSAGES = /** @type {Partial<Record<DocumentTask, string>>} */ ({
  Reload: "draft changed during reload; try again",
  Recovery: "draft changed while loading revision; recover again",
});

export class DocumentOperations {
  /** @type {PromptDocumentModel} */ model = /** @type {any} */ (null);
  /** @type {DocumentTransport} */ transport = /** @type {any} */ (null);
  /** @type {(error: unknown) => string} */ describeError = /** @type {any} */ (null);
  /** @type {() => void} */ onChange = /** @type {any} */ (null);
  /** @type {DocumentFailure | null} */ failure = null;
  notice = "";
  /** @type {{ task: DocumentTask; generation: number; id: string } | null} */ operation = null;
  /** @param {object} options
   * @param {PromptDocumentModel} options.model @param {DocumentTransport} options.transport
   * @param {(error: unknown) => string} [options.describeError] @param {() => void} [options.onChange] */
  constructor(options) {
    Object.assign(this, { model: options.model, transport: options.transport,
      describeError: options.describeError ?? ((error) => error instanceof Error ? error.message : String(error)), onChange: options.onChange ?? (() => {}) });
  }

  operationIs(/** @type {DocumentTask} */ task) { return this.operation?.task === task; }

  reportFailure(/** @type {Task} */ task, /** @type {unknown} */ error, /** @type {(() => unknown) | null} */ retry = null) {
    this.failure = { task, message: `${task} failed · ${this.describeError(error)}`, retry, seq: nextFailureSequence() };
    this.onChange();
  }

  /** @template T @param {DocumentTask} task @param {() => Promise<T>} load
   * @param {(value: T, unchanged: boolean) => void} commit @param {() => unknown} retry @param {string} [id] */
  async run(task, load, commit, retry, id = "") {
    if (this.operationIs("Save") || ((task === "Load" || task === "Refresh") && this.operation)) return;
    const owner = { task, generation: this.model.draftGeneration, id };
    const changedMessage = CHANGED_MESSAGES[task] ?? "";
    this.operation = owner;
    this.onChange();
    try {
      const value = await load();
      if (this.operation !== owner) return;
      const unchanged = owner.generation === this.model.draftGeneration;
      if (changedMessage && !unchanged) throw new Error(changedMessage);
      commit(value, unchanged);
    } catch (error) {
      if (this.operation !== owner) return;
      const unchanged = owner.generation === this.model.draftGeneration;
      if (task === "Refresh" && !unchanged) return;
      if (task === "Save" && error instanceof RequestError && error.status === 409) Object.assign(this.model, { conflict: true, remote: null });
      this.reportFailure(task, changedMessage && !unchanged ? new Error(changedMessage) : error, retry);
    } finally {
      if (this.operation === owner) {
        Object.assign(this, { operation: null });
        this.onChange();
        task === "Save" && this.model.conflict && void this.refresh();
      }
    }
  }

  async load() {
    if (this.model.loaded) return;
    await this.run("Load", () => this.transport.state(), (state) => {
      this.model.reset(state);
      this.failure = null;
    }, () => this.load());
  }

  async refresh() {
    if (!this.model.loaded) return;
    await this.run("Refresh", () => this.transport.state(), (state) => {
      this.model.applyRefresh(state);
      if (this.failure?.task === "Refresh") this.failure = null;
    }, () => this.refresh());
  }

  async save() {
    if (!this.model.loaded || this.operationIs("Save") || this.model.conflict) return;
    const submitted = copyValue(this.model.draft);
    const submittedRevision = this.model.revision;
    Object.assign(this, { failure: null, notice: "" });
    this.model.editGroup = "";
    await this.run("Save", () => this.transport.save({ config: submitted, revision: submittedRevision }), (result, unchanged) => {
      this.model.applySave(result, unchanged);
      this.notice = submitted.enabled ? "Applied" : "Pi default restored";
    }, () => this.save());
  }

  async reload() {
    if (!this.model.loaded) return;
    await this.run("Reload", () => this.transport.state(), (state) => {
      this.model.clearPendingVariable();
      this.model.reset(state);
      Object.assign(this, { notice: "Reloaded saved configuration", failure: null });
    }, () => this.reload());
  }

  async recover(/** @type {string} */ id) {
    if (!this.model.loaded) return;
    await this.run("Recovery", () => this.transport.history(id), (recovered) => {
      this.model.clearPendingVariable();
      this.model.replaceDraft(recovered);
      Object.assign(this, { notice: "Revision recovered to draft", failure: null });
    }, () => this.recover(id), id);
  }

  keepDraft() {
    if (!this.model.remote || this.operationIs("Save")) return false;
    Object.assign(this, { operation: null, failure: null, notice: "Draft retained · apply to replace saved configuration" });
    this.model.keepDraft();
    this.onChange();
    return true;
  }
}
