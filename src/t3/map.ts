import path from "node:path";

import type * as acp from "@agentclientprotocol/sdk";

/** Lenient views of T3's turn items: unknown fields and types are ignored, never fatal. */
export interface T3TurnItem {
  readonly id?: string;
  readonly type?: string;
  readonly status?: string;
  readonly title?: string | null;
  readonly runId?: string | null;
  readonly text?: string;
  readonly streaming?: boolean;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly exitCode?: number | null;
  readonly outputIndicatesFailure?: boolean;
  readonly pattern?: string;
  readonly patterns?: ReadonlyArray<string>;
  readonly results?: ReadonlyArray<unknown>;
  readonly fileName?: string;
  readonly diffStr?: string;
  readonly oldStr?: string;
  readonly newStr?: string;
  readonly changes?: ReadonlyArray<{ path?: string; operation?: string }>;
  readonly planId?: string;
  readonly steps?: ReadonlyArray<{ id?: string; text?: string; status?: string }>;
  readonly explanation?: string;
  readonly requestId?: string;
  readonly requestKind?: string;
  readonly prompt?: string;
  readonly reason?: string;
  readonly options?: ReadonlyArray<{ decision?: string; label?: string; warning?: string }>;
  readonly toolName?: string | null;
  /** Set when the tool never ran, e.g. a declined approval or a permission rule. */
  readonly toolNonExecutionKind?: string | null;
  readonly nativeItemRef?: { readonly driver?: string; readonly nativeId?: string } | null;
  /** On `subagent` items: the task's node id and the T3 thread it runs in (null when it runs elsewhere). */
  readonly subagentId?: string;
  readonly childThreadId?: string | null;
  readonly origin?: string;
  readonly driver?: string;
  readonly progress?: string;
  readonly result?: string | null;
}

export interface ToolCallDescriptor {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: acp.ToolKind;
  readonly status: acp.ToolCallStatus;
  readonly content?: ReadonlyArray<acp.ToolCallContent>;
  readonly locations?: ReadonlyArray<acp.ToolCallLocation>;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}

const MAX_CONTENT_CHARS = 20_000;

function truncate(text: string): string {
  return text.length > MAX_CONTENT_CHARS ? `${text.slice(0, MAX_CONTENT_CHARS)}\n… (truncated)` : text;
}

export function absolutePath(cwd: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
}

export function toolStatus(status: string | undefined): acp.ToolCallStatus {
  switch (status) {
    case "running":
    case "waiting":
      return "in_progress";
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
    case "cancelled":
      return "failed";
    case "pending":
    case "idle":
    default:
      return "pending";
  }
}

export function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

function textContent(text: string): acp.ToolCallContent {
  return { type: "content", content: { type: "text", text: truncate(text) } };
}

function approvalKind(requestKind: string | undefined): acp.ToolKind {
  switch (requestKind) {
    case "command":
      return "execute";
    case "file-change":
      return "edit";
    case "file-read":
      return "read";
    case "mcp-elicitation":
    case "permission":
    default:
      return "other";
  }
}

function fileChangePaths(item: T3TurnItem, cwd: string): string[] {
  const paths = new Set<string>();
  if (typeof item.fileName === "string" && item.fileName.length > 0) paths.add(absolutePath(cwd, item.fileName));
  for (const change of item.changes ?? []) {
    if (typeof change.path === "string" && change.path.length > 0) paths.add(absolutePath(cwd, change.path));
  }
  return [...paths];
}

/**
 * Splits a single-file unified diff into the before/after text of each hunk, so editors can
 * draw real diff cards. Line counts from each `@@` header decide where a hunk ends, so content
 * lines that look like headers are read correctly. Returns [] for anything else, including
 * diffs that span more than one file.
 */
export function diffHunks(diff: string): Array<{ oldText: string; newText: string }> {
  const hunks: Array<{ oldText: string; newText: string }> = [];
  const lines = diff.split(/\r?\n/);
  let fileHeaders = 0;
  let gitHeaders = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header === null) {
      // Header lines between hunks (git's "new file mode", "rename from", "index", ...) are skipped.
      if (line.startsWith("--- ")) fileHeaders++;
      if (line.startsWith("diff --git ")) gitHeaders++;
      if (fileHeaders > 1 || gitHeaders > 1) return [];
      index++;
      continue;
    }
    let oldLeft = header[1] === undefined ? 1 : Number(header[1]);
    let newLeft = header[2] === undefined ? 1 : Number(header[2]);
    const oldLines: string[] = [];
    const newLines: string[] = [];
    index++;
    while (index < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const content = lines[index]!;
      index++;
      if (content.startsWith("\\")) continue;
      const marker = content[0];
      const text = content.slice(1);
      if (marker === "+" && newLeft > 0) {
        newLines.push(text);
        newLeft--;
      } else if (marker === "-" && oldLeft > 0) {
        oldLines.push(text);
        oldLeft--;
      } else if ((marker === " " || content === "") && oldLeft > 0 && newLeft > 0) {
        oldLines.push(text);
        newLines.push(text);
        oldLeft--;
        newLeft--;
      } else {
        return [];
      }
    }
    if (oldLeft > 0 || newLeft > 0) return [];
    if (oldLines.length > 0 || newLines.length > 0) hunks.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n") });
  }
  return hunks;
}

function describeFileChange(item: T3TurnItem, cwd: string): ToolCallDescriptor | undefined {
  const paths = fileChangePaths(item, cwd);
  if (paths.length === 0) return undefined;
  const primary = paths[0]!;
  const content: acp.ToolCallContent[] = [];
  if (typeof item.oldStr === "string" && typeof item.newStr === "string") {
    content.push({ type: "diff", path: primary, oldText: item.oldStr, newText: item.newStr });
  } else if (typeof item.diffStr === "string" && item.diffStr.length > 0) {
    const hunks = diffHunks(item.diffStr);
    if (hunks.length > 0 && paths.length === 1) {
      for (const hunk of hunks) content.push({ type: "diff", path: primary, oldText: hunk.oldText, newText: hunk.newText });
    } else {
      content.push(textContent(item.diffStr));
    }
  }
  return {
    toolCallId: toolCallIdFor(item),
    title: item.title ?? `Edit ${path.basename(primary)}`,
    kind: "edit",
    status: toolStatus(item.status),
    ...(content.length > 0 ? { content } : {}),
    locations: paths.map((path) => ({ path })),
    rawInput: { changes: item.changes ?? [], fileName: item.fileName },
  };
}

/** The provider's own id for the tool use behind an item; an approval and the command it gates share it. */
export function nativeItemKey(item: T3TurnItem): string | undefined {
  const ref = item.nativeItemRef;
  if (ref === null || ref === undefined) return undefined;
  if (typeof ref.nativeId !== "string" || ref.nativeId.length === 0) return undefined;
  return `${typeof ref.driver === "string" ? ref.driver : ""}:${ref.nativeId}`;
}

export function toolCallIdFor(item: T3TurnItem): string {
  return `t3:${item.id ?? `${item.type ?? "item"}:${Math.random().toString(36).slice(2)}`}`;
}

/** Maps a T3 turn item to an ACP tool call, or undefined when the item is not tool-shaped. */
export function describeToolItem(item: T3TurnItem, cwd: string): ToolCallDescriptor | undefined {
  switch (item.type) {
    case "command_execution": {
      const command = typeof item.input === "string" ? item.input : "";
      const output = typeof item.output === "string" ? item.output : "";
      const failed = item.outputIndicatesFailure === true || (typeof item.exitCode === "number" && item.exitCode !== 0);
      const status = failed && item.status === "completed" ? "failed" : toolStatus(item.status);
      const title = item.title ?? (firstLine(command) || "Run command");
      const hasOutput = output.length > 0 || typeof item.exitCode === "number";
      // Editors draw command cards without a failure mark, so a command that never ran gets a plain card.
      if (typeof item.toolNonExecutionKind === "string" && item.toolNonExecutionKind.length > 0) {
        return {
          toolCallId: toolCallIdFor(item),
          title: `Not run: ${title}`,
          kind: "other",
          status: "failed",
          ...(output.length > 0 ? { content: [textContent(output)] } : {}),
          rawInput: { command },
        };
      }
      return {
        toolCallId: toolCallIdFor(item),
        title,
        kind: "execute",
        status,
        ...(output.length > 0 ? { content: [textContent(output)] } : {}),
        rawInput: { command },
        ...(hasOutput ? { rawOutput: { output, exitCode: item.exitCode } } : {}),
      };
    }
    case "file_search": {
      const pattern = item.pattern ?? "*";
      const results = item.results ?? [];
      return {
        toolCallId: toolCallIdFor(item),
        title: item.title ?? `Search files for "${pattern}"`,
        kind: "search",
        status: toolStatus(item.status),
        ...(results.length > 0 ? { content: [textContent(JSON.stringify(results, null, 2))] } : {}),
        rawInput: { pattern },
        rawOutput: results,
      };
    }
    case "web_search": {
      const patterns = item.patterns ?? [];
      const results = item.results ?? [];
      return {
        toolCallId: toolCallIdFor(item),
        title: item.title ?? (patterns.length > 0 ? `Search the web for ${patterns.join(", ")}` : "Search the web"),
        kind: "fetch",
        status: toolStatus(item.status),
        ...(results.length > 0 ? { content: [textContent(JSON.stringify(results, null, 2))] } : {}),
        rawInput: { patterns },
        rawOutput: results,
      };
    }
    case "file_change":
      return describeFileChange(item, cwd);
    case "dynamic_tool": {
      const output = item.output;
      return {
        toolCallId: toolCallIdFor(item),
        title: item.title ?? item.toolName ?? "Tool call",
        kind: "other",
        status: toolStatus(item.status),
        ...(output === undefined ? {} : { content: [textContent(typeof output === "string" ? output : JSON.stringify(output, null, 2))] }),
        rawInput: item.input,
        rawOutput: output,
      };
    }
    case "subagent": {
      // Only for editors without ACP subagents, or tasks with no thread here (run on another machine).
      const result = typeof item.result === "string" ? item.result : "";
      const progress = typeof item.progress === "string" ? item.progress : "";
      const shown = result.length > 0 ? result : progress !== item.title ? progress : "";
      return {
        toolCallId: toolCallIdFor(item),
        title: item.title ?? (firstLine(item.prompt ?? "") || "Subagent"),
        kind: "think",
        status: toolStatus(item.status),
        ...(shown.length > 0 ? { content: [textContent(shown)] } : {}),
        rawInput: { prompt: item.prompt },
        ...(result.length > 0 ? { rawOutput: { result } } : {}),
      };
    }
    case "approval_request": {
      const requestId = item.requestId;
      const text = item.prompt ?? item.reason ?? "The agent needs permission to continue.";
      return {
        toolCallId: `approval:${requestId ?? item.id ?? "request"}`,
        title: firstLine(text) || "Approval required",
        kind: approvalKind(item.requestKind),
        status: toolStatus(item.status),
        content: [textContent(text)],
        rawInput: { requestKind: item.requestKind, requestId },
      };
    }
    default:
      return undefined;
  }
}

const DECISION_KIND: Record<string, acp.PermissionOptionKind> = {
  accept: "allow_once",
  acceptForSession: "allow_always",
  acceptAlways: "allow_always",
  decline: "reject_once",
  cancel: "reject_always",
};

const DECISION_LABEL: Record<string, string> = {
  accept: "Allow once",
  acceptForSession: "Allow for this session",
  acceptAlways: "Always allow",
  decline: "Deny",
  cancel: "Cancel",
};

export interface ApprovalOptions {
  readonly options: acp.PermissionOption[];
  readonly decisionByOptionId: ReadonlyMap<string, string>;
}

/** Builds ACP permission options from a T3 approval request; the option id is the T3 decision. */
export function approvalOptions(item: T3TurnItem): ApprovalOptions {
  const decisions = new Set<string>();
  for (const option of item.options ?? []) {
    if (typeof option.decision === "string") decisions.add(option.decision);
  }
  if (decisions.size === 0) {
    decisions.add("accept");
    decisions.add("decline");
  }
  const options: acp.PermissionOption[] = [];
  const decisionByOptionId = new Map<string, string>();
  for (const decision of decisions) {
    const kind = DECISION_KIND[decision] ?? "allow_once";
    const label = item.options?.find((option) => option.decision === decision)?.label ?? DECISION_LABEL[decision] ?? decision;
    const optionId = `t3:${decision}`;
    decisionByOptionId.set(optionId, decision);
    options.push({ optionId, name: label, kind });
  }
  return { options, decisionByOptionId };
}

export interface PlanDescriptor {
  readonly entries: acp.PlanEntry[];
}

function planStatus(status: string | undefined): acp.PlanEntryStatus {
  switch (status) {
    case "running":
      return "in_progress";
    case "completed":
      return "completed";
    default:
      return "pending";
  }
}

export function planFromSteps(steps: ReadonlyArray<{ text?: string; status?: string }>): PlanDescriptor | undefined {
  const entries: acp.PlanEntry[] = [];
  for (const step of steps) {
    if (typeof step.text !== "string" || step.text.length === 0) continue;
    entries.push({ content: step.text, priority: "medium", status: planStatus(step.status) });
  }
  return entries.length > 0 ? { entries } : undefined;
}

export function planFromTurnItem(item: T3TurnItem): PlanDescriptor | undefined {
  if (item.type !== "todo_list" || !Array.isArray(item.steps)) return undefined;
  return planFromSteps(item.steps);
}

/** Maps a `plan.updated` event payload to ACP plan entries when it carries a todo list. */
export function planFromArtifact(payload: unknown): PlanDescriptor | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const artifact = payload as { kind?: unknown; steps?: unknown };
  if (artifact.kind !== "todo_list" || !Array.isArray(artifact.steps)) return undefined;
  return planFromSteps(artifact.steps as ReadonlyArray<{ text?: string; status?: string }>);
}

/** Turns T3's cumulative streaming text into a delta for ACP chunk updates. */
export class DeltaTracker {
  private text = "";

  update(next: string): string {
    if (next.length === 0) return "";
    if (next.startsWith(this.text)) {
      const delta = next.slice(this.text.length);
      this.text = next;
      return delta;
    }
    // ACP chunks can't be retracted, so a shorter update keeps what was already sent.
    if (this.text.startsWith(next) || this.text.endsWith(next)) return "";
    // A rewrite: send everything after the shared prefix, so nothing new is lost.
    let shared = 0;
    while (shared < next.length && shared < this.text.length && next[shared] === this.text[shared]) shared++;
    this.text = next;
    return next.slice(shared);
  }

  get value(): string {
    return this.text;
  }
}

/** Decodes valid percent-escapes and leaves a literal `%` (allowed in file names) alone. */
function decodePath(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (sequence) => {
    try {
      return decodeURIComponent(sequence);
    } catch {
      return sequence;
    }
  });
}

/** The local path a file: URL names, including Windows drive (`/C:/x`) and network (`//host/x`) forms. */
export function filePathFromUrl(url: URL): string {
  const decoded = decodePath(url.pathname);
  if (url.host !== "") return `\\\\${url.host}${decoded.replaceAll("/", "\\")}`;
  if (/^\/[A-Za-z]:/.test(decoded)) return decoded.slice(1).replaceAll("/", "\\");
  return decoded;
}

/** Inline code that stays intact when the text itself contains backticks. */
function inlineCode(text: string): string {
  let longestRun = 0;
  for (const match of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length);
  const fence = "`".repeat(longestRun + 1);
  const padding = longestRun > 0 ? " " : "";
  return `${fence}${padding}${text}${padding}${fence}`;
}

function lineRange(hash: string): string {
  const match = /^L(\d+)(?:[:-]L?(\d+))?$/.exec(hash.replace(/^#/, ""));
  if (match === null) return "";
  return match[2] === undefined || match[2] === match[1] ? ` (line ${match[1]})` : ` (lines ${match[1]}-${match[2]})`;
}

function parseUrl(uri: string): URL | undefined {
  try {
    return new URL(uri);
  } catch {
    return undefined;
  }
}

/**
 * How a mention reads in T3's message: an inline-code path with its line range or symbol,
 * or the URI itself for anything that isn't a file.
 */
export function mentionLabel(uri: string, name?: string | null): string {
  const url = parseUrl(uri);
  if (url === undefined) return name ?? uri;
  const range = lineRange(url.hash);
  if (url.protocol === "file:") {
    const symbol = url.searchParams.get("symbol");
    return `${inlineCode(filePathFromUrl(url))}${symbol === null ? "" : ` (symbol ${inlineCode(symbol)})`}${range}`;
  }
  if (url.protocol === "zed:" && url.pathname.endsWith("/untitled-buffer")) return `a selection from an unsaved tab${range}`;
  return uri;
}

function fenced(text: string): string {
  let longestRun = 2;
  for (const match of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length);
  const fence = "`".repeat(longestRun + 1);
  return `${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** Reads a file's saved contents, or undefined when it can't be read here. */
export type DiskReader = (filePath: string) => string | undefined;

/**
 * Flattens an ACP prompt into T3 message text. Editors split text around mentions, so text
 * blocks join without separators. A whole file becomes just its path when the editor's copy
 * matches the saved file (the agent reads it itself); otherwise, as with unsaved edits or a
 * file this machine can't read, and for selections, symbols and other context, the text is kept.
 */
export function promptFromBlocks(blocks: ReadonlyArray<acp.ContentBlock>, readDisk: DiskReader = () => undefined): string {
  let text = "";
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        text += block.text;
        break;
      case "resource_link":
        text += mentionLabel(block.uri, block.name);
        break;
      case "resource": {
        const resource = block.resource;
        const label = mentionLabel(resource.uri);
        if (!("text" in resource) || typeof resource.text !== "string") {
          text += label;
          break;
        }
        const url = parseUrl(resource.uri);
        const wholeFile = url !== undefined && url.protocol === "file:" && url.hash === "" && url.search === "";
        if (wholeFile && readDisk(filePathFromUrl(url)) === resource.text) {
          text += label;
        } else {
          text += `${label}${wholeFile ? " (as open in the editor, including unsaved changes)" : ""}:\n${fenced(resource.text)}\n`;
        }
        break;
      }
      default:
        // Images and audio aren't advertised, so editors shouldn't send them.
        break;
    }
  }
  return text;
}
