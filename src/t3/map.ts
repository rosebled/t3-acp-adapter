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
  /** On user messages: their attachments, without the bytes. */
  readonly attachments?: ReadonlyArray<unknown>;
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
  /** On `user_input_request` items: what the agent asks, and the answer once given. */
  readonly questions?: ReadonlyArray<T3Question>;
  readonly questionAnswer?: { readonly answers?: Record<string, unknown> } | null;
  /** `message`: the provider takes the answer as the next user message, not as a live reply. */
  readonly responseMode?: string;
  /** On `proposed_plan` items. */
  readonly markdown?: string;
  /** On `secret_request`, `link_request`, `handoff_request` and `feedback_request` items. */
  readonly label?: string;
  readonly url?: string;
  readonly secretStatus?: string;
  readonly linkStatus?: string;
  readonly feedbackStatus?: string;
  readonly handoffStatus?: string;
  readonly preview?: unknown;
}

/** One question of a T3 `user_input_request`. */
export interface T3Question {
  readonly id?: string;
  readonly header?: string;
  readonly question?: string;
  readonly options?: ReadonlyArray<{ label?: string; description?: string; value?: string }>;
  readonly multiSelect?: boolean;
  readonly minSelections?: number;
  readonly allowCustomAnswer?: boolean;
  readonly initialAnswer?: string;
  readonly required?: boolean;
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

/** Claude's MCP tool names (`mcp__<server>__<tool>`) as Claude Code shows them; other names as given. */
export function toolDisplayName(name: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match === null ? name : `${match[1]} - ${match[2]} (MCP)`;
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

export function fileChangePaths(item: T3TurnItem, cwd: string): string[] {
  const paths = new Set<string>();
  if (typeof item.fileName === "string" && item.fileName.length > 0) paths.add(absolutePath(cwd, item.fileName));
  for (const change of item.changes ?? []) {
    if (typeof change.path === "string" && change.path.length > 0) paths.add(absolutePath(cwd, change.path));
  }
  return [...paths];
}

type DiffHunk = { oldText: string | null; newText: string };

/** One file's part of a unified diff: the paths from its `---`/`+++` headers and its hunks. */
type FileDiff = { oldPath?: string; newPath?: string; hunks: DiffHunk[] };

/**
 * Splits a unified diff into its files and each file's hunks (the before/after text of each
 * hunk), so editors can draw real diff cards. Line counts from each `@@` header decide where a
 * hunk ends, so content lines that look like headers are read correctly. A new file starts at a
 * `diff --git` line, or at a `---` line once the current file has its own. Returns undefined for
 * anything that doesn't parse as a diff.
 *
 * A file the diff creates (`--- /dev/null` and one hunk adding every line) comes back as a
 * single hunk with `oldText: null` and the file's whole text, final newline included, as ACP
 * describes new files. Editors that review agent edits can then undo it by deleting the file.
 */
function parseDiff(diff: string): FileDiff[] | undefined {
  const files: Array<FileDiff & { hunks: Array<{ oldText: string; newText: string }>; newFileText?: string }> = [];
  const lines = diff.split(/\r?\n/);
  let current: (typeof files)[number] | undefined;
  const startFile = () => {
    current = { hunks: [] };
    files.push(current);
    return current;
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header === null) {
      // Other header lines (git's "new file mode", "rename from", "index", ...) are skipped.
      if (line.startsWith("diff --git ")) startFile();
      else if (line.startsWith("--- ")) {
        const file = current === undefined || current.oldPath !== undefined || current.hunks.length > 0 ? startFile() : current;
        file.oldPath = headerPath(line);
      } else if (line.startsWith("+++ ")) (current ?? startFile()).newPath = headerPath(line);
      index++;
      continue;
    }
    const file = current ?? startFile();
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
        return undefined;
      }
    }
    if (oldLeft > 0 || newLeft > 0) return undefined;
    if (oldLines.length > 0 || newLines.length > 0) {
      if (file.oldPath === "/dev/null" && file.hunks.length === 0 && oldLines.length === 0 && Number(header[1] ?? 1) === 0) {
        // The "\ No newline at end of file" marker, if any, follows the last added line.
        const finalNewline = lines[index]?.startsWith("\\") ? "" : "\n";
        file.newFileText = newLines.join("\n") + finalNewline;
      }
      file.hunks.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n") });
    }
  }
  return files.map(({ newFileText, ...file }) =>
    newFileText !== undefined && file.hunks.length === 1 ? { ...file, hunks: [{ oldText: null, newText: newFileText }] } : file,
  );
}

/** The path in a `---` or `+++` header, without git's quotes or a trailing timestamp. */
function headerPath(line: string): string {
  const raw = line.slice(4).replace(/\t.*$/, "");
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return unquoteGitPath(raw.slice(1, -1));
  return raw;
}

const GIT_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Decodes git's C-style quoting: octal escapes are UTF-8 bytes, as with `core.quotePath`. */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < quoted.length; index++) {
    const char = quoted[index]!;
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(quoted.slice(index + 1));
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8));
      index += 3;
    } else {
      const next = quoted[index + 1] ?? "";
      bytes.push(GIT_ESCAPES[next] ?? next.charCodeAt(0));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Which of an item's files a diff part is about. Git prefixes paths with `a/` and `b/` (Codex
 * writes `b//Users/...`); without both prefixes the path is taken as written.
 */
function matchDiffPath(file: FileDiff, paths: readonly string[], cwd: string): string | undefined {
  const named = file.newPath !== undefined && file.newPath !== "/dev/null" ? file.newPath : file.oldPath;
  if (named === undefined || named === "/dev/null") return undefined;
  // With git's prefixes on both sides, the unprefixed path is the real one; a project folder
  // named `a` or `b` would otherwise claim the file.
  const prefixed = (side: string | undefined, prefix: string) => side === "/dev/null" || side?.startsWith(prefix) === true;
  const gitPrefixes = prefixed(file.oldPath, "a/") && prefixed(file.newPath, "b/") && /^[ab]\//.test(named);
  const candidates = gitPrefixes ? [named.slice(2), named] : [named];
  for (const candidate of candidates) {
    const absolute = absolutePath(cwd, candidate);
    if (paths.includes(absolute)) return absolute;
  }
  return undefined;
}

/** The hunks of a single-file unified diff (see {@link parseDiff}); [] for anything else. */
export function diffHunks(diff: string): DiffHunk[] {
  const files = parseDiff(diff);
  return files?.length === 1 ? files[0]!.hunks : [];
}

/** One change an agent's edit made: in `path`, `newText` replaced `oldText` (null for a file it created). */
export interface FileEdit {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  /** From a diff, so both texts are whole lines; an edit tool's snippets can start or end mid-line. */
  readonly wholeLines: boolean;
}

/**
 * The changes a `file_change` item made, from its snippets or its diff; undefined when it carries
 * neither in a form tied to its files (only a list of changed paths, or a diff that doesn't parse).
 */
export function fileEdits(item: T3TurnItem, cwd: string): FileEdit[] | undefined {
  const paths = fileChangePaths(item, cwd);
  if (paths.length === 0) return undefined;
  if (typeof item.oldStr === "string" && typeof item.newStr === "string") {
    return [{ path: paths[0]!, oldText: item.oldStr, newText: item.newStr, wholeLines: false }];
  }
  if (typeof item.diffStr !== "string" || item.diffStr.length === 0) return undefined;
  return fileDiffContent(item.diffStr, paths, cwd)?.map((content) => {
    const diff = content as acp.Diff;
    return { path: diff.path, oldText: diff.oldText ?? null, newText: diff.newText, wholeLines: true };
  });
}

function describeFileChange(item: T3TurnItem, cwd: string): ToolCallDescriptor | undefined {
  const paths = fileChangePaths(item, cwd);
  if (paths.length === 0) return undefined;
  const primary = paths[0]!;
  const content: acp.ToolCallContent[] = [];
  const edits = fileEdits(item, cwd);
  if (edits !== undefined) {
    for (const edit of edits) content.push({ type: "diff", path: edit.path, oldText: edit.oldText, newText: edit.newText });
  } else if (typeof item.diffStr === "string" && item.diffStr.length > 0) {
    content.push(textContent(item.diffStr));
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

/**
 * Diff cards for each file in a diff, or undefined when any part can't be tied to one of the
 * item's files or has no hunks, so the caller shows the raw diff instead of a partial picture.
 * A single-file diff belongs to the item's only file whatever its headers say.
 */
function fileDiffContent(diff: string, paths: readonly string[], cwd: string): acp.ToolCallContent[] | undefined {
  const files = parseDiff(diff);
  if (files === undefined || files.length === 0) return undefined;
  const content: acp.ToolCallContent[] = [];
  for (const file of files) {
    const filePath = files.length === 1 && paths.length === 1 ? paths[0] : matchDiffPath(file, paths, cwd);
    if (filePath === undefined || file.hunks.length === 0) return undefined;
    for (const hunk of file.hunks) content.push({ type: "diff", path: filePath, oldText: hunk.oldText, newText: hunk.newText });
  }
  return content;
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
export function describeToolItem(item: T3TurnItem, cwd: string, options: DescribeOptions = {}): ToolCallDescriptor | undefined {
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
        title: toolDisplayName(item.title ?? item.toolName ?? "Tool call"),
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
      const toolCallId = `approval:${requestId ?? item.id ?? "request"}`;
      // Editors draw a command card's title as the command and its content as output, so the whole
      // command goes in the title and nothing in the content until it has run.
      if (item.requestKind === "command") {
        const command = (item.prompt ?? item.reason ?? "").trim();
        const status = toolStatus(item.status);
        const title = command.length > 0 ? truncate(command) : "Run a command";
        // Declined or cancelled: editors draw a failed command card as one that ran.
        if (status === "failed") {
          return { toolCallId, title: `Not run: ${title}`, kind: "other", status, rawInput: { command, requestKind: item.requestKind, requestId } };
        }
        return {
          toolCallId,
          title,
          kind: "execute",
          status,
          rawInput: { command, requestKind: item.requestKind, requestId },
        };
      }
      const text = item.prompt ?? item.reason ?? "The agent needs permission to continue.";
      return {
        toolCallId,
        title: firstLine(text) || "Approval required",
        kind: approvalKind(item.requestKind),
        status: toolStatus(item.status),
        content: [textContent(text)],
        rawInput: { requestKind: item.requestKind, requestId },
      };
    }
    case "user_input_request":
      return describeQuestions(item, options);
    case "proposed_plan": {
      const markdown = typeof item.markdown === "string" ? item.markdown : "";
      return {
        toolCallId: toolCallIdFor(item),
        title: "Proposed plan",
        kind: "think",
        status: item.streaming === true ? "in_progress" : item.status === "failed" || item.status === "cancelled" || item.status === "interrupted" ? "failed" : "completed",
        ...(markdown.length > 0 ? { content: [textContent(markdown)] } : {}),
      };
    }
    case "secret_request": {
      const label = typeof item.label === "string" && item.label.length > 0 ? item.label : "a secret";
      const reason = typeof item.reason === "string" ? item.reason.trim() : "";
      const note = "Enter it in T3 Code. Secrets never pass through the editor.";
      return {
        toolCallId: toolCallIdFor(item),
        title: `T3 needs ${label}`,
        kind: "other",
        status: requestCardStatus(item.secretStatus, "saved"),
        content: [textContent(reason.length > 0 ? `${reason}\n\n${note}` : note)],
      };
    }
    case "link_request": {
      const reason = typeof item.reason === "string" ? item.reason.trim() : "";
      const note = "Answer it in T3 Code.";
      return {
        toolCallId: toolCallIdFor(item),
        title: "T3 wants to link another machine",
        kind: "other",
        status: requestCardStatus(item.linkStatus, "linked"),
        content: [textContent(reason.length > 0 ? `${reason}\n\n${note}` : note)],
      };
    }
    case "handoff_request": {
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const note = "Answer it in T3 Code.";
      return {
        toolCallId: toolCallIdFor(item),
        title: label.length > 0 ? `T3 wants to move this thread to ${label}` : "T3 wants to move this thread to another machine",
        kind: "other",
        status: requestCardStatus(item.handoffStatus, "accepted"),
        content: [textContent(note)],
      };
    }
    case "feedback_request": {
      const preview = isRecord(item.preview) ? item.preview : undefined;
      const summary = preview !== undefined && typeof preview.subject === "string" ? preview.subject.trim() : "";
      const note = "Send or decline it in T3 Code.";
      return {
        toolCallId: toolCallIdFor(item),
        title: "The agent wrote a feedback report for T3 Code",
        kind: "other",
        status: requestCardStatus(item.feedbackStatus, "sent"),
        content: [textContent(summary.length > 0 ? `${summary}\n\n${note}` : note)],
      };
    }
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A card for something only T3 can answer: waiting, done, or turned down. */
function requestCardStatus(status: string | undefined, done: string): acp.ToolCallStatus {
  if (status === undefined || status === "pending") return "in_progress";
  return status === done ? "completed" : "failed";
}

export interface DescribeOptions {
  /** The editor shows question forms, so a question's card doesn't send the user to T3. */
  readonly questionForms?: boolean;
}

function questionText(question: T3Question): string {
  return (question.question ?? question.header ?? "").trim();
}

/** A question's answer as text, from the values T3 stores. */
function answerText(question: T3Question, answer: unknown): string {
  const values = Array.isArray(answer) ? answer : answer === undefined || answer === null ? [] : [answer];
  const labels = values.map((value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const option = question.options?.find((candidate) => (candidate.value ?? candidate.label) === text);
    return option?.label ?? text;
  });
  return labels.length > 0 ? labels.join(", ") : "(no answer)";
}

function describeQuestions(item: T3TurnItem, options: DescribeOptions): ToolCallDescriptor {
  const questions = item.questions ?? [];
  const answers = item.questionAnswer?.answers;
  const open = item.status === undefined || item.status === "pending" || item.status === "waiting" || item.status === "running";
  const lines: string[] = [];
  for (const question of questions) {
    if (lines.length > 0) lines.push("");
    lines.push(questionText(question));
    if (answers !== undefined && typeof question.id === "string" && Object.hasOwn(answers, question.id)) {
      lines.push(`Answer: ${answerText(question, answers[question.id])}`);
      continue;
    }
    for (const option of question.options ?? []) {
      const description = option.description?.trim();
      lines.push(description !== undefined && description.length > 0 && description !== option.label ? `- ${option.label}: ${description}` : `- ${option.label}`);
    }
  }
  const note = !open
    ? undefined
    : item.responseMode === "message"
      ? "Reply in your next message, or answer it in T3 Code."
      : options.questionForms !== true || questionForm(item) === undefined
        ? "Answer it in T3 Code, or stop the turn."
        : undefined;
  if (note !== undefined) {
    if (lines.length > 0) lines.push("");
    lines.push(note);
  }
  const first = questions[0];
  const title = questions.length === 1 && first !== undefined ? firstLine(questionText(first)) || "Question" : `${questions.length} questions`;
  return {
    toolCallId: `question:${item.requestId ?? item.id ?? "request"}`,
    title: `Question: ${title}`,
    kind: "other",
    status: open ? "in_progress" : item.status === "completed" ? "completed" : "failed",
    ...(lines.length > 0 ? { content: [textContent(lines.join("\n"))] } : {}),
    rawInput: { requestId: item.requestId, questions },
  };
}

export interface QuestionForm {
  readonly message: string;
  readonly requestedSchema: acp.ElicitationSchema;
  /** T3's answers from the form's content, keyed by question id; undefined when a required answer is missing. */
  readonly answers: (content: Record<string, unknown>) => Record<string, string | string[]> | undefined;
}

/**
 * An ACP form for a T3 question, matching how T3's own app answers: a single choice is the option's
 * value (or label), a multi-select is a list of them, and typed text replaces any choice. Undefined
 * when the question can't be asked as a form.
 *
 * `typedChoices`: the editor lets the user type an answer straight into a choice field (Devin's
 * question panel), so no separate "type your own answer" field is added.
 */
export function questionForm(item: T3TurnItem, options: { typedChoices?: boolean } = {}): QuestionForm | undefined {
  const questions = item.questions ?? [];
  if (questions.length === 0 || item.responseMode === "message") return undefined;
  const properties: Record<string, acp.ElicitationPropertySchema> = {};
  const required: string[] = [];
  const readers: Array<(content: Record<string, unknown>) => { id: string; answer: string | string[] | undefined; required: boolean }> = [];
  for (const [index, question] of questions.entries()) {
    const id = question.id;
    if (typeof id !== "string" || id.length === 0) return undefined;
    const title = questionText(question);
    if (title.length === 0) return undefined;
    const choices = (question.options ?? []).flatMap((option) => {
      const label = option.label?.trim();
      if (label === undefined || label.length === 0) return [];
      const description = option.description?.trim();
      return [{ value: option.value ?? label, title: label, ...(description !== undefined && description.length > 0 && description !== label ? { description } : {}) }];
    });
    const multi = question.multiSelect === true;
    // As in T3: a multi-select may be left empty unless marked required; other questions need an answer
    // unless marked optional.
    const isRequired = multi ? question.required === true : question.required !== false;
    // A required multi-select with a minimum count takes only checked options.
    const custom = question.allowCustomAnswer !== false && !(multi && question.required === true && question.minSelections !== undefined);
    const choiceKey = `q${index}`;
    const otherKey = `q${index}_other`;
    const initial = typeof question.initialAnswer === "string" && question.initialAnswer.length > 0 ? question.initialAnswer : undefined;
    if (choices.length === 0) {
      properties[choiceKey] = { type: "string", title, ...(initial === undefined ? {} : { default: initial }) };
      if (isRequired) required.push(choiceKey);
      readers.push((content) => {
        const text = typeof content[choiceKey] === "string" ? (content[choiceKey] as string).trim() : "";
        return { id, answer: text.length > 0 ? text : isRequired ? undefined : "", required: isRequired };
      });
      continue;
    }
    const values = new Set(choices.map((choice) => choice.value));
    const oneOf = choices.map((choice) => ({ const: choice.value, title: choice.title, ...(choice.description === undefined ? {} : { description: choice.description }) }));
    const minimum = multi ? Math.max(1, question.minSelections ?? 1) : 1;
    if (multi) {
      properties[choiceKey] = {
        type: "array",
        title,
        items: { anyOf: oneOf },
        ...(!custom && isRequired ? { minItems: minimum } : {}),
      };
    }
    // Typed straight into the choice field (Devin), which then also carries T3's suggested answer.
    const typedInChoice = custom && options.typedChoices === true && !multi;
    if (!multi) {
      properties[choiceKey] = { type: "string", title, oneOf, ...(typedInChoice && initial !== undefined ? { default: initial } : {}) };
    }
    // Without a typed alternative, the choice itself must be made; typed into the choice, it must be filled.
    if ((!custom || typedInChoice) && isRequired) required.push(choiceKey);
    if (custom && !typedInChoice) {
      properties[otherKey] = {
        type: "string",
        title: choices.length > 0 ? "Or type your own answer" : title,
        ...(initial === undefined ? {} : { default: initial }),
      };
    }
    readers.push((content) => {
      const typed = custom && typeof content[otherKey] === "string" ? (content[otherKey] as string).trim() : "";
      if (typed.length > 0) return { id, answer: typed, required: isRequired };
      const raw = content[choiceKey];
      if (multi) {
        const picked = Array.isArray(raw) ? [...new Set(raw.filter((value): value is string => typeof value === "string" && values.has(value)))] : [];
        if (picked.length >= minimum) return { id, answer: picked, required: isRequired };
        // None checked is fine when optional; some but too few never is.
        if (picked.length === 0 && !isRequired) return { id, answer: [], required: false };
        return { id, answer: undefined, required: true };
      }
      if (typeof raw === "string" && values.has(raw)) return { id, answer: raw, required: isRequired };
      // An editor that lets the user type into the choice itself (Devin) sends the text there.
      const typedChoice = custom && typeof raw === "string" ? raw.trim() : "";
      return { id, answer: typedChoice.length > 0 ? typedChoice : undefined, required: isRequired };
    });
  }
  const first = questions[0]!;
  const header = first.header?.trim();
  return {
    message: questions.length === 1 ? (header !== undefined && header.length > 0 && header !== questionText(first) ? header : "The agent has a question") : `The agent has ${questions.length} questions`,
    requestedSchema: { type: "object", properties, ...(required.length > 0 ? { required } : {}) },
    answers: (content) => {
      const answers: Record<string, string | string[]> = {};
      for (const read of readers) {
        const { id, answer, required: needed } = read(content);
        if (answer === undefined) {
          if (needed) return undefined;
          continue;
        }
        answers[id] = answer;
      }
      return answers;
    },
  };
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
      case "image":
        // The image itself goes as an attachment; a file's path also helps the agent find it.
        if (block.uri !== undefined && block.uri !== null && parseUrl(block.uri)?.protocol === "file:") text += mentionLabel(block.uri);
        break;
      default:
        // Audio isn't advertised, so editors shouldn't send it.
        break;
    }
  }
  return text;
}

/** Image types T3's providers accept; T3 also caps each image at 10 MiB and a message's images at 80 MiB. */
const T3_IMAGE_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;

/** An image as T3's `assets.persistChatAttachments` takes it. */
export interface ImageUpload {
  readonly type: "image";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly dataUrl: string;
}

/** An image in the prompt that T3 can't take; its message is meant for the user. */
export class PromptImageError extends Error {}

function imageName(uri: string | null | undefined, index: number, extension: string): string {
  const url = uri === undefined || uri === null ? undefined : parseUrl(uri);
  let name: string | undefined;
  if (url?.protocol === "file:") name = path.basename(filePathFromUrl(url).replaceAll("\\", "/"));
  else if (url !== undefined) name = url.searchParams.get("name") ?? undefined;
  name = name?.trim();
  if (name === undefined || name.length === 0) name = `image-${index}`;
  if (!/\.[A-Za-z0-9]+$/.test(name)) name = `${name}.${extension}`;
  return name.length > 255 ? `${name.slice(0, 250 - extension.length)}.${extension}` : name;
}

/**
 * The prompt's images, ready to upload to T3: pasted or mentioned images, and embedded image
 * resources. Throws PromptImageError for a type or size T3 refuses, so the user hears why.
 */
export function imagesFromBlocks(blocks: ReadonlyArray<acp.ContentBlock>): ImageUpload[] {
  const images: ImageUpload[] = [];
  let total = 0;
  for (const block of blocks) {
    let data: string;
    let mimeType: string;
    let uri: string | null | undefined;
    if (block.type === "image") {
      ({ data, mimeType, uri } = block);
    } else if (block.type === "resource" && "blob" in block.resource && typeof block.resource.mimeType === "string" && /^image\//i.test(block.resource.mimeType)) {
      ({ blob: data, mimeType, uri } = block.resource);
    } else {
      continue;
    }
    const type = mimeType.split(";")[0]!.trim().toLowerCase();
    const extension = Object.hasOwn(T3_IMAGE_TYPES, type) ? T3_IMAGE_TYPES[type] : undefined;
    const name = imageName(uri, images.length + 1, extension ?? "img");
    if (extension === undefined) {
      throw new PromptImageError(`T3 can't take ${name} (${mimeType}): it accepts PNG, JPEG, GIF and WebP images.`);
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength === 0) throw new PromptImageError(`${name} is empty.`);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new PromptImageError(`${name} is ${megabytes(bytes.byteLength)}; T3 takes images up to 10 MB.`);
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_IMAGE_BYTES) throw new PromptImageError("The images total more than 80 MB, T3's limit per message. Send fewer or smaller ones.");
    const normalized = type === "image/jpg" ? "image/jpeg" : type;
    // Re-encoded so T3's strict base64 check sees canonical data whose size matches sizeBytes.
    images.push({ type: "image", name, mimeType: normalized, sizeBytes: bytes.byteLength, dataUrl: `data:${normalized};base64,${bytes.toString("base64")}` });
  }
  return images;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** When T3 made an item: its start, else its last change. */
export function itemTime(item: Record<string, unknown>): string | undefined {
  const time = typeof item.startedAt === "string" ? item.startedAt : item.updatedAt;
  return typeof time === "string" && !Number.isNaN(Date.parse(time)) ? time : undefined;
}
