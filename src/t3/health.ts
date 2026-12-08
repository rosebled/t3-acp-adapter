/**
 * Watches for T3 changes the adapter can't follow. The adapter reads T3 leniently, so a renamed
 * item, a new run status or a reshaped command would otherwise just turn a feature off without a
 * word. This reports each such problem once, through the shared notice board (a pop-up with the
 * Devin companion extension, otherwise a short notice in the chat).
 *
 * The known names below are T3's own (packages/contracts/src/orchestrationV2.ts), as of the T3
 * build this adapter was last checked against. Everything here is best effort: no error and no
 * wait may reach the adapter's protocol.
 */

import { debug, describeError } from "../log.js";
import type { NoticeBoard } from "../notices.js";

/** The orchestration protocol the adapter speaks (`?orchestrationProtocol=` on the websocket). */
export const T3_ORCHESTRATION_PROTOCOL = 2;

/** The T3 build the lists below were last checked against. */
export const T3_VERIFIED_VERSION = "0.1.15-nightly.20261208.5887";

/** Every thread event type T3 sends, whether the adapter acts on it or not. */
export const KNOWN_T3_EVENT_TYPES: ReadonlySet<string> = new Set([
  "checkpoint-scope.created",
  "checkpoint.captured",
  "checkpoint.rollback-requested",
  "context-handoff.updated",
  "context-transfer.created",
  "context-transfer.updated",
  "message.updated",
  "node.updated",
  "plan.updated",
  "provider-session.attached",
  "provider-session.detached",
  "provider-session.updated",
  "provider-thread.updated",
  "provider-turn.updated",
  "run-attempt.created",
  "run-attempt.updated",
  "run.background-work-cancelled",
  "run.created",
  "run.output-submitted",
  "run.updated",
  "runtime-request.updated",
  "subagent.updated",
  "thread.active-reordered",
  "thread.archived",
  "thread.auto-settle-set",
  "thread.created",
  "thread.deleted",
  "thread.guest-share-updated",
  "thread.interaction-mode-updated",
  "thread.issue-synced",
  "thread.marked-unread",
  "thread.metadata-updated",
  "thread.model-selection-updated",
  "thread.pin-reordered",
  "thread.pinned",
  "thread.provider-switched",
  "thread.pull-request-link-updated",
  "thread.pull-request-synced",
  "thread.runtime-mode-updated",
  "thread.settled",
  "thread.snoozed",
  "thread.tags-updated",
  "thread.tool-overrides-updated",
  "thread.unarchived",
  "thread.unpinned",
  "thread.unsettled",
  "thread.unsnoozed",
  // Older servers.
  "thread.updated",
  "thread.visit-recorded",
  "thread.visited",
  "turn-item.updated",
]);

/** Every turn item type T3 sends; the adapter shows or deliberately skips each. */
export const KNOWN_T3_ITEM_TYPES: ReadonlySet<string> = new Set([
  "approval_request",
  "assistant_message",
  "checkpoint",
  "command_execution",
  "compaction",
  "dynamic_tool",
  "error",
  "feedback_request",
  "file_change",
  "file_search",
  "fork",
  "handoff",
  "handoff_request",
  "link_request",
  "notification",
  "proposed_plan",
  "reasoning",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "subagent",
  "system_notice",
  "thread_created",
  "todo_list",
  "user_input_request",
  "user_message",
  "web_search",
]);

/** T3's run statuses; the adapter ends a prompt on the terminal ones. */
export const KNOWN_T3_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/** Why T3 refused a request in a way that means T3 changed, not that the request failed. */
export type T3Incompatibility = "unknown-method" | "bad-shape";

/**
 * Reads a refusal T3 sends as an RPC defect: `Unknown request tag: …` for a method it no longer
 * has, and its schema errors (`Expected …`, `Missing key`, with an `at [path]` line) for a payload
 * shape it no longer accepts.
 */
export function classifyT3Defect(defect: unknown): T3Incompatibility | undefined {
  if (typeof defect !== "string") return undefined;
  if (defect.startsWith("Unknown request tag:")) return "unknown-method";
  // Only schema-shaped text: a handler's own "Expected a git repository at …" is an ordinary failure.
  if (/\n\s+at \[/.test(defect) || /^(Missing key|Unexpected key)\b/.test(defect)) return "bad-shape";
  if (/^Expected (\{|"|(string|number|boolean|integer|bigint|array|object|null|undefined)\b)/.test(defect) || /^Expected .*, got /s.test(defect)) return "bad-shape";
  return undefined;
}

/** What T3 says about itself at `/.well-known/t3/environment`, without signing in. */
export interface T3Descriptor {
  readonly serverVersion?: string;
  readonly orchestrationProtocolVersion?: number;
}

export type DescriptorFetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface T3HealthOptions {
  readonly board: NoticeBoard;
  /** The T3 server; without it the descriptor isn't read (test fakes). */
  readonly serverUrl?: string;
  readonly fetch?: DescriptorFetch;
  readonly timeoutMs?: number;
}

const DESCRIPTOR_TIMEOUT_MS = 3_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Inline code for a T3 name in a notice; T3's names never hold backticks, but stay safe. */
function code(name: string): string {
  const clean = name.replace(/`/g, "'").slice(0, 80);
  return `\`${clean}\``;
}

export class T3Health {
  private readonly board: NoticeBoard;
  private readonly serverUrl: string | undefined;
  private readonly fetch: DescriptorFetch;
  private readonly timeoutMs: number;
  private descriptor: Promise<T3Descriptor | undefined> | undefined;
  private version: string | undefined;

  constructor(options: T3HealthOptions) {
    this.board = options.board;
    this.serverUrl = options.serverUrl;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DESCRIPTOR_TIMEOUT_MS;
  }

  /** Reads T3's descriptor once in the background and checks its protocol. */
  begin(): Promise<void> {
    return this.readDescriptor().then(() => undefined);
  }

  /** T3's version, once the descriptor was read. */
  get serverVersion(): string | undefined {
    return this.version;
  }

  /**
   * After the websocket failed to open: a clear reason when T3 moved to another protocol, which
   * T3 otherwise only reports as a refused upgrade. Reads the descriptor afresh, since T3 may have
   * updated since launch.
   */
  async explainConnectFailure(): Promise<string | undefined> {
    this.descriptor = undefined;
    const descriptor = await this.readDescriptor();
    const protocol = descriptor?.orchestrationProtocolVersion;
    return protocol !== undefined && protocol !== T3_ORCHESTRATION_PROTOCOL ? this.protocolMessage(protocol) : undefined;
  }

  /** A thread event of a type T3 didn't send when the adapter was last checked. */
  eventType(type: unknown): void {
    if (typeof type !== "string" || KNOWN_T3_EVENT_TYPES.has(type)) return;
    this.offer(
      `t3:event:${type}`,
      "info",
      `T3 adapter: T3${this.at()} sent a ${code(type)} update the adapter doesn't know. If something T3 shows is missing in the editor, the adapter may need an update.`,
    );
  }

  /** A turn item the adapter can't show, because T3 added or renamed its type. */
  itemType(type: unknown): void {
    if (typeof type === "string" && KNOWN_T3_ITEM_TYPES.has(type)) return;
    const name = typeof type === "string" ? type : "(no type)";
    this.offer(
      `t3:item:${name}`,
      "warning",
      `T3 adapter: T3${this.at()} sent a ${code(name)} item the adapter doesn't know, so the editor doesn't show it. T3 may have changed; the adapter may need an update.`,
    );
  }

  /** A run status the adapter can't judge, so a prompt may not end when T3's run does. */
  runStatus(status: unknown): void {
    if (typeof status !== "string" || KNOWN_T3_RUN_STATUSES.has(status)) return;
    this.offer(
      `t3:run-status:${status}`,
      "warning",
      `T3 adapter: T3${this.at()} reported a run status ${code(status)} the adapter doesn't know, so a prompt may not end when T3's run does. The adapter may need an update.`,
    );
  }

  /** T3 refused a request because it no longer has the method or no longer accepts its shape. */
  rejected(tag: string, kind: T3Incompatibility, commandType?: string): void {
    const what = commandType === undefined ? tag : `${tag} ${commandType}`;
    const message =
      kind === "unknown-method"
        ? `T3 adapter: T3${this.at()} no longer has the adapter's ${code(what)} request, so what uses it won't work. The adapter needs an update.`
        : `T3 adapter: T3${this.at()} refused the adapter's ${code(what)} request as malformed; T3 may have changed it. The adapter needs an update.`;
    this.offer(`t3:rejected:${kind}:${what}`, "warning", message);
  }

  /** A websocket message the adapter couldn't read at all. */
  unreadableFrame(): void {
    this.offer(
      "t3:frame",
      "warning",
      `T3 adapter: T3${this.at()} sent a message the adapter couldn't read; T3 may have changed how it talks to clients. The adapter may need an update.`,
    );
  }

  private readDescriptor(): Promise<T3Descriptor | undefined> {
    this.descriptor ??= this.fetchDescriptor().then((descriptor) => {
      if (descriptor?.serverVersion !== undefined) this.version = descriptor.serverVersion;
      const protocol = descriptor?.orchestrationProtocolVersion;
      if (protocol !== undefined && protocol !== T3_ORCHESTRATION_PROTOCOL) {
        this.offer(`t3:protocol:${protocol}`, "warning", this.protocolMessage(protocol));
      }
      return descriptor;
    });
    return this.descriptor;
  }

  private async fetchDescriptor(): Promise<T3Descriptor | undefined> {
    if (this.serverUrl === undefined) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetch(new URL("/.well-known/t3/environment", this.serverUrl).toString(), { signal: controller.signal });
      if (!response.ok) return undefined;
      const body: unknown = await response.json();
      if (!isObject(body)) return undefined;
      const descriptor: T3Descriptor = {
        ...(typeof body.serverVersion === "string" && body.serverVersion.length > 0 ? { serverVersion: body.serverVersion } : {}),
        ...(typeof body.orchestrationProtocolVersion === "number" ? { orchestrationProtocolVersion: body.orchestrationProtocolVersion } : {}),
      };
      debug(`T3 ${descriptor.serverVersion ?? "(unknown version)"}, orchestration protocol ${descriptor.orchestrationProtocolVersion ?? "unknown"}`);
      return descriptor;
    } catch (error) {
      debug(`can't read T3's environment descriptor: ${describeError(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private protocolMessage(protocol: number): string {
    return `T3 adapter: T3${this.at()} now speaks orchestration protocol ${protocol}, but the adapter speaks ${T3_ORCHESTRATION_PROTOCOL}, so it can't connect. The adapter needs an update.`;
  }

  /** " 0.1.15-nightly…" when T3's version is known, for the notices. */
  private at(): string {
    return this.version === undefined ? "" : ` ${this.version}`;
  }

  private offer(id: string, level: "warning" | "info", message: string): void {
    try {
      this.board.offer({ id, level, message });
    } catch (error) {
      debug(`can't offer a T3 health notice: ${describeError(error)}`);
    }
  }
}
