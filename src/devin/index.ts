/**
 * Everything the adapter does only for Devin Desktop, through its private `cognition.ai/*` ACP
 * extensions: revert and fork from a message, inline subagent blocks, renaming from Devin's session
 * list, T3's own times on replayed history, Keep / Reject through the T3 Code for Devin extension,
 * and the health check that notices when a Devin update breaks any of these.
 *
 * The agent talks to Devin only through `DevinSupport`; for other editors every method does nothing.
 * Dropping Devin support means deleting this folder, `extension/`, the Devin tests,
 * `scripts/devin-setup.ts` with its package.json scripts, and the calls the agent makes into
 * `DevinSupport` and `DevinSetup` (each marked "Devin").
 */

import { randomUUID } from "node:crypto";

import * as acp from "@agentclientprotocol/sdk";

import type { AgentEdits, SessionState, SubagentLink, T3Api } from "../agent.js";
import { debug, describeError, info, warn } from "../log.js";
import type { NoticeBoard } from "../notices.js";
import { canonicalPath, existingPath, isActiveRunStatus } from "../t3/client.js";
import { fileEdits, firstLine, itemTime, type T3TurnItem } from "../t3/map.js";
import { fullyUndone, outcomeReason, undoEdits, type UndoOutcome } from "../t3/undo.js";
import {
  DEVIN_MESSAGE_ID,
  DEVIN_RENAME,
  DEVIN_REVERT,
  DEVIN_REVERT_BY_USER_MESSAGE_ID,
  DEVIN_REVERT_FLAG,
  DEVIN_REVERT_HISTORY_REWOUND,
  DEVIN_SESSION_RENAME,
  DEVIN_SUBAGENT_CANCEL,
  DEVIN_SUBAGENT_COMPLETED,
  DEVIN_SUBAGENT_CONTEXT,
  DEVIN_SUBAGENT_CONTROL,
  DEVIN_SUBAGENT_STARTED,
  DEVIN_SUBAGENT_SUPPORT_FLAG,
  DEVIN_TIMESTAMP,
} from "./flags.js";
import { DevinHealth } from "./health.js";
import { offerEdits, withdrawEdits } from "./review.js";
import { filesChangedAfter, restoreOverlap, revertSteps, type RevertFile, type RevertStep } from "./steps.js";

/** What Devin support needs from the agent. */
export interface DevinHost {
  readonly client: Pick<T3Api, "threadProjection" | "rollbackThread" | "forkThread" | "shell">;
  /** An open session by id. */
  session(sessionId: string): SessionState | undefined;
  /** Sends an update on the session's ordered stream. */
  notifyUpdate(session: SessionState, update: acp.SessionUpdate): void;
  /** A path as the user knows it: relative to the thread's folder when inside it. */
  shownPath(session: SessionState, filePath: string): string;
  /** The agent's finished file edits in the given runs; see the agent's `agentEditsOf`. */
  agentEditsOf(session: SessionState, runIds: ReadonlySet<string>, skip?: ReadonlySet<string>): Promise<AgentEdits>;
  /** Renames a session, as session/set_title does. */
  setTitle(params: { sessionId: string; title: string }): Promise<unknown>;
  /** Stops a child session's T3 task, as the editor's own subagent Stop does. */
  stopTask(child: SessionState): "stopped" | "not running" | "can't stop";
  /** T3's thread list changed (a fork); the agent's cached copy is stale. */
  threadsChanged(): void;
}

export interface DevinOptions {
  /** How often a rewind or fork checks whether T3 has applied it. */
  readonly rollbackPollMs?: number;
  /** Devin's app folder for the health check; tests point it at a temp folder, null skips the bundle check. */
  readonly appDir?: string | null;
  readonly board: NoticeBoard;
}

/** Updates that describe a whole session; inside a Devin subagent block they'd land on the parent's session. */
const SESSION_LEVEL_UPDATES = new Set<string>([
  "available_commands_update",
  "config_option_update",
  "session_info_update",
  "plan",
  "user_message_chunk",
  "session_message",
  "subagent_update",
]);

/** What revert and fork read from a T3 thread. */
const REVERT_FIELDS = ["runs", "messages", "checkpoints", "checkpointScopes"] as const;
const ROLLBACK_TIMEOUT_MS = 120_000;
const REVERT_SETTLE_MS = 15_000;
const FORK_VISIBLE_TIMEOUT_MS = 15_000;
const NO_SNAPSHOT = "T3 has no snapshot of your files from before this message";

interface RevertTarget {
  sessionId: string;
  stepId?: string;
  userMessageId?: string;
  targetNodeId?: number;
  force?: boolean;
  skipFileUndo?: boolean;
}

/** Devin's revert state for one session. */
interface RevertState {
  /** Sends Devin the revert steps once runs settle, batched. */
  timer: NodeJS.Timeout | undefined;
  /** Bumped by each listing and by a rewind, so a listing started earlier is dropped. */
  generation: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Waits without keeping the process alive. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

function threadOf(session: SessionState): string {
  if (session.threadId === undefined) throw new Error("This session has no T3 thread yet.");
  return session.threadId;
}

function ensureOpen(session: SessionState): void {
  if (session.closed) throw new acp.RequestError(-32603, "The session was closed.");
}

function isActiveTaskStatus(status: string | undefined): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function parseRevertTarget(params: unknown): RevertTarget {
  if (!isObject(params) || typeof params.sessionId !== "string") {
    throw new acp.RequestError(-32602, "A revert request needs a sessionId.");
  }
  return {
    sessionId: params.sessionId,
    ...(typeof params.stepId === "string" ? { stepId: params.stepId } : {}),
    ...(typeof params.userMessageId === "string" ? { userMessageId: params.userMessageId } : {}),
    ...(typeof params.targetNodeId === "number" ? { targetNodeId: params.targetNodeId } : {}),
    ...(params.force === true ? { force: true } : {}),
    ...(params.skipFileUndo === true ? { skipFileUndo: true } : {}),
  };
}

function parseSubagentCancel(params: unknown): { sessionId: string; agentId: string } {
  if (!isObject(params) || typeof params.sessionId !== "string" || typeof params.agentId !== "string") {
    throw new acp.RequestError(-32602, "A subagent cancel request needs a sessionId and an agentId.");
  }
  return { sessionId: params.sessionId, agentId: params.agentId };
}

function parseRename(params: unknown): { sessionId: string; title: string } {
  if (!isObject(params) || typeof params.sessionId !== "string" || typeof params.title !== "string") {
    throw new acp.RequestError(-32602, "Renaming a session needs a sessionId and a title.");
  }
  return { sessionId: params.sessionId, title: params.title };
}

/** A step as Devin's revert UI lists it; its message id is T3's, which replayed messages carry. */
function devinStep(step: RevertStep, index: number): Record<string, unknown> {
  return {
    stepId: step.userMessageId,
    stepNumber: index,
    kind: "prompt",
    userMessageId: step.userMessageId,
    revertTargetNodeId: step.turnCount,
    forkTargetNodeId: step.runOrdinal,
    summary: step.summary,
  };
}

/** The runs a rewind to before the message of run `runOrdinal` takes away: that one and every later one. */
function rewoundRunIds(projection: unknown, runOrdinal: number): Set<string> {
  const runs = isObject(projection) && Array.isArray(projection.runs) ? projection.runs : [];
  const ids = new Set<string>();
  for (const run of runs) {
    if (!isObject(run) || typeof run.id !== "string" || typeof run.ordinal !== "number") continue;
    if (run.ordinal >= runOrdinal && run.status !== "rolled_back") ids.add(run.id);
  }
  return ids;
}

/** The edit items in `runIds`. */
function fileItemIds(projection: unknown, runIds: ReadonlySet<string>): string[] {
  const items = isObject(projection) && Array.isArray(projection.turnItems) ? (projection.turnItems as T3TurnItem[]) : [];
  return items
    .filter((item) => item.type === "file_change" && typeof item.runId === "string" && runIds.has(item.runId) && typeof item.id === "string")
    .map((item) => item.id!);
}

/** An undo outcome as Devin's revert result lists it. */
function devinOutcome(outcome: UndoOutcome): Record<string, unknown> {
  if (outcome.status === "skipped") return { path: outcome.path, status: "skipped", reason: outcome.reason };
  if (outcome.status === "failed") return { path: outcome.path, status: "failed", error: outcome.error };
  return { path: outcome.path, status: "success" };
}

/** Whether the thread runs in a folder of its own; T3 never restores files in the shared project folder. */
function hasOwnFolder(projection: unknown): boolean {
  return isObject(projection) && isObject(projection.thread) && typeof projection.thread.worktreePath === "string" && projection.thread.worktreePath !== "";
}

/** Devin's file action for a file a rewind puts back; only the path is shown, so contents stay empty. */
function devinFileAction(file: RevertFile): Record<string, unknown> {
  const kind = file.kind === "added" ? { type: "delete" } : file.kind === "deleted" ? { type: "recreate", originalContent: "" } : { type: "restore", originalContent: "" };
  return { path: file.path, kind, diffStats: { insertions: file.additions, deletions: file.deletions } };
}

export class DevinSupport {
  /** Devin Desktop (its private `cognition.ai/*` flags): replayed history carries T3's own times. */
  private client = false;
  /** Devin's revert extension: "Revert to message" and "Fork from message" map to T3's rewind and fork. */
  private revert = false;
  /** Devin's inline subagent blocks: T3 subagents show inside the parent's chat. */
  private subagents = false;
  /** Notices when a Devin update changes the private extensions the adapter relies on. */
  private readonly health: DevinHealth;
  private readonly revertStates = new WeakMap<SessionState, RevertState>();
  /** Edit items already offered to the review extension, per session. */
  private readonly offeredEdits = new WeakMap<SessionState, Set<string>>();
  /** What each subagent block last showed. */
  private readonly blocksShown = new WeakMap<SubagentLink, "running" | "done">();

  constructor(
    private readonly host: DevinHost,
    private readonly options: DevinOptions,
  ) {
    this.health = new DevinHealth({ ...(options.appDir === undefined ? {} : { appDir: options.appDir }), board: options.board });
  }

  /** Whether T3 subagents show as Devin's inline blocks. */
  get inlineSubagents(): boolean {
    return this.subagents;
  }

  /** Devin lets the user type an answer straight into a question's choice field. */
  get typedChoices(): boolean {
    return this.client;
  }

  /** Registers Devin's private requests. */
  register(app: acp.AgentApp): void {
    app.onRequest(DEVIN_REVERT.listSteps, { parse: this.parser("Revert", DEVIN_REVERT.listSteps, parseRevertTarget) }, (context) => this.listRevertSteps(context.params));
    app.onRequest(DEVIN_REVERT.preview, { parse: this.parser("Revert", DEVIN_REVERT.preview, parseRevertTarget) }, (context) => this.previewRevert(context.params));
    app.onRequest(DEVIN_REVERT.execute, { parse: this.parser("Revert", DEVIN_REVERT.execute, parseRevertTarget) }, (context) => this.executeRevert(context.params));
    app.onRequest(DEVIN_REVERT.forkFromStep, { parse: this.parser("Revert", DEVIN_REVERT.forkFromStep, parseRevertTarget) }, (context) => this.forkFromStep(context.params));
    app.onRequest(DEVIN_SUBAGENT_CANCEL, { parse: this.parser("Stop subagent", DEVIN_SUBAGENT_CANCEL, parseSubagentCancel) }, (context) => this.cancelInlineSubagent(context.params));
    app.onRequest(DEVIN_RENAME, { parse: this.parser("Rename", DEVIN_RENAME, parseRename) }, (context) => this.host.setTitle(context.params) as Promise<Record<string, unknown>>);
  }

  /**
   * A Devin-only request's parser that notes when Devin changed a request's shape: the usual error
   * is still thrown, and the user hears about it once.
   */
  private parser<T>(kind: "Revert" | "Stop subagent" | "Rename", method: string, parse: (params: unknown) => T): (params: unknown) => T {
    return (params: unknown) => {
      try {
        return parse(params);
      } catch (error) {
        try {
          this.health.reportUnreadable(kind, method);
        } catch {
          // The health check is never allowed to change how a request fails.
        }
        throw error;
      }
    };
  }

  /** Reads Devin's flags from initialize; returns the capabilities `_meta` to answer with, if any. */
  initialize(params: acp.InitializeRequest): Record<string, unknown> | undefined {
    const clientMeta = params.clientCapabilities?._meta;
    this.revert = isObject(clientMeta) && clientMeta[DEVIN_REVERT_FLAG] === true;
    this.client = isObject(clientMeta) && Object.keys(clientMeta).some((key) => key.startsWith("cognition.ai/"));
    this.subagents = isObject(clientMeta) && clientMeta[DEVIN_SUBAGENT_SUPPORT_FLAG] === true;
    if (this.client) {
      // Runs after this response: the bundle check reads a 6 MB file and never delays initialize.
      void this.health
        .begin({
          ...(typeof params.clientInfo?.version === "string" ? { clientVersion: params.clientInfo.version } : {}),
          ...(clientMeta === undefined ? {} : { clientMeta }),
        })
        .catch((error: unknown) => debug(`the Devin health check failed: ${describeError(error)}`));
    }
    const capabilities: Record<string, unknown> = {
      ...(this.revert ? { [DEVIN_REVERT_FLAG]: true, [DEVIN_REVERT_BY_USER_MESSAGE_ID]: true, [DEVIN_REVERT_HISTORY_REWOUND]: true } : {}),
      // Shows the Stop button on subagent blocks.
      ...(this.subagents ? { [DEVIN_SUBAGENT_CONTROL]: true } : {}),
      // Shows Rename in Devin's session menu.
      ...(this.client ? { [DEVIN_SESSION_RENAME]: true } : {}),
    };
    return Object.keys(capabilities).length > 0 ? capabilities : undefined;
  }

  /** The session is closing: its pending step listing is dropped. */
  sessionClosed(session: SessionState): void {
    const state = this.revertStates.get(session);
    if (state?.timer !== undefined) clearTimeout(state.timer);
    if (state !== undefined) state.timer = undefined;
  }

  /** The T3 message id for a prompt: Devin's own id for it, so its revert requests name T3's message. */
  promptMessageId(session: SessionState, params: acp.PromptRequest): string | undefined {
    const devinId = isObject(params._meta) ? params._meta[DEVIN_MESSAGE_ID] : undefined;
    if (this.revert && typeof devinId === "string" && /^[\w.:-]{1,128}$/.test(devinId) && !session.ownMessageIds.has(devinId)) return devinId;
    return undefined;
  }

  /** The `_meta` that gives a mirrored user message Devin's "Revert to message" button. */
  messageMeta(messageId: unknown): Record<string, unknown> | undefined {
    return this.revert && typeof messageId === "string" ? { [DEVIN_MESSAGE_ID]: messageId } : undefined;
  }

  /** The `_meta` Devin reads on a replayed user message: its id (for revert) and T3's time for it. */
  replayedMessageMeta(session: SessionState, messageId: unknown): Record<string, unknown> | undefined {
    const meta: Record<string, unknown> = { ...this.messageMeta(messageId) };
    if (this.client && session.replayTime !== undefined) meta[DEVIN_TIMESTAMP] = session.replayTime;
    return Object.keys(meta).length === 0 ? undefined : meta;
  }

  /**
   * Where an update goes: replayed ones carry T3's time, and a subagent block's go to its top-level
   * session, tagged for the block. Null drops it (session-level updates have no place in a block).
   */
  routeUpdate(session: SessionState, update: acp.SessionUpdate): { target: SessionState; update: acp.SessionUpdate } | null {
    if (this.client && session.replayTime !== undefined) {
      update = { ...update, _meta: { ...(update._meta ?? {}), [DEVIN_TIMESTAMP]: session.replayTime } } as acp.SessionUpdate;
    }
    const inline = this.inlineTarget(session);
    if (inline === undefined) return { target: session, update };
    if (SESSION_LEVEL_UPDATES.has(update.sessionUpdate)) return null;
    return { target: inline.root, update: { ...update, _meta: { ...(update._meta ?? {}), ...inline.meta } } as acp.SessionUpdate };
  }

  /**
   * For a session shown as a Devin subagent block: the editor session its updates and prompts go to
   * (the top-level one) and the tag that puts them inside its block.
   */
  inlineTarget(session: SessionState): { root: SessionState; meta: Record<string, unknown> } | undefined {
    const link = session.subagent;
    if (link === undefined || !link.inline) return undefined;
    let root = link.parent;
    while (root.subagent?.inline === true) root = root.subagent.parent;
    return { root, meta: { [DEVIN_SUBAGENT_CONTEXT]: { parentAgentId: session.sessionId } } };
  }

  /**
   * Opens, reopens or ends the child's Devin subagent block on the parent's stream. The block's id
   * is the child thread's, which is also what the child's own updates name as their block. Returns
   * whether this was the block's first showing.
   */
  announceBlock(parent: SessionState, child: SessionState, link: SubagentLink, item: T3TurnItem): boolean {
    const last = this.blocksShown.get(link);
    const first = last === undefined;
    const shown = isActiveTaskStatus(link.status) || link.status === undefined ? "running" : "done";
    if (shown === last) return false;
    this.blocksShown.set(link, shown);
    const toolCallId = `subagent:${child.sessionId}`;
    const title = item.title ?? (firstLine(item.prompt ?? "") || "Subagent");
    const depth = subagentDepth(link);
    // Opened first even when first seen finished (a reopened thread); sent again when a finished
    // subagent runs again, which Devin takes as reopening the same block.
    if (first || shown === "running") {
      this.host.notifyUpdate(parent, {
        sessionUpdate: first ? "tool_call" : "tool_call_update",
        toolCallId,
        title,
        kind: "think",
        status: "in_progress",
        _meta: {
          [DEVIN_SUBAGENT_STARTED]: {
            agentId: child.sessionId,
            title,
            task: typeof item.prompt === "string" ? item.prompt : "",
            depth,
            isBackground: false,
          },
        },
      } as acp.SessionUpdate);
    }
    if (shown === "done") {
      const success = link.status === "completed";
      const summary = typeof item.result === "string" ? item.result : typeof item.progress === "string" && item.progress !== item.title ? item.progress : "";
      this.host.notifyUpdate(parent, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: success ? "completed" : "failed",
        _meta: { [DEVIN_SUBAGENT_COMPLETED]: { agentId: child.sessionId, success, summary, depth } },
      } as acp.SessionUpdate);
    }
    return first;
  }

  /** Devin's Stop button on a subagent block; the block is named by the child thread's id. */
  private cancelInlineSubagent(params: { sessionId: string; agentId: string }): Record<string, never> {
    const child = this.host.session(params.agentId);
    const link = child?.subagent;
    if (child === undefined || link === undefined || !link.inline || this.inlineTarget(child)?.root.sessionId !== params.sessionId) {
      throw new acp.RequestError(-32602, "No such subagent in this session.");
    }
    if (this.host.stopTask(child) === "can't stop") {
      throw new acp.RequestError(-32603, "T3 can't stop this provider's subagents on their own; stop the whole turn instead.");
    }
    return {};
  }

  /** Offers a finished edit to the T3 Code for Devin extension in Devin, when it is installed. */
  offerForReview(session: SessionState, item: T3TurnItem): void {
    if (!this.client || typeof item.id !== "string") return;
    let offered = this.offeredEdits.get(session);
    if (offered?.has(item.id) === true) return;
    const edits = fileEdits(item, session.folder);
    if (edits === undefined || edits.length === 0) return;
    if (offered === undefined) {
      offered = new Set();
      this.offeredEdits.set(session, offered);
    }
    offered.add(item.id);
    const ordinal = (item as { ordinal?: unknown }).ordinal;
    const at = itemTime(item as Record<string, unknown>);
    offerEdits(threadOf(session), item.id, edits, {
      ...(at === undefined ? {} : { at }),
      ...(typeof ordinal === "number" ? { ordinal } : {}),
    }).catch((error: unknown) => debug(`could not offer edit ${item.id} for review: ${describeError(error)}`));
  }

  /** Takes back review entries for edits undone another way, so the extension doesn't show them. */
  withdrawFromReview(session: SessionState, itemIds: Iterable<string>): void {
    if (!this.client) return;
    withdrawEdits(threadOf(session), itemIds).catch((error: unknown) => debug(`could not withdraw edits from review: ${describeError(error)}`));
  }

  private revertSession(sessionId: string): SessionState {
    if (!this.revert) throw acp.RequestError.methodNotFound(DEVIN_REVERT.listSteps);
    const session = this.host.session(sessionId);
    if (session === undefined || session.closed) throw new acp.RequestError(-32602, `Unknown session ${sessionId}.`);
    return session;
  }

  private revertState(session: SessionState): RevertState {
    let state = this.revertStates.get(session);
    if (state === undefined) {
      state = { timer: undefined, generation: 0 };
      this.revertStates.set(session, state);
    }
    return state;
  }

  private async revertStepsOf(session: SessionState): Promise<{ steps: RevertStep[]; projection: unknown }> {
    // Subagent threads are rewound with their parent, and a thread not yet created has no history.
    if (session.subagent !== undefined || session.threadId === undefined) return { steps: [], projection: undefined };
    const projection = await this.host.client.threadProjection(session.threadId, REVERT_FIELDS);
    return { steps: revertSteps(projection), projection };
  }

  /** The step a request names: by message id, else step id, else the node id the steps list for that action. */
  private findRevertStep(steps: ReadonlyArray<RevertStep>, target: RevertTarget, action: "revert" | "fork"): RevertStep {
    const step =
      target.userMessageId !== undefined
        ? steps.find((candidate) => candidate.userMessageId === target.userMessageId)
        : target.stepId !== undefined
          ? steps.find((candidate) => candidate.userMessageId === target.stepId)
          : target.targetNodeId !== undefined
            ? steps.find((candidate) => (action === "fork" ? candidate.runOrdinal : candidate.turnCount) === target.targetNodeId)
            : undefined;
    if (step === undefined) throw new acp.RequestError(-32602, "T3 can't rewind to this message: it isn't settled yet, or T3 has no checkpoint before it.");
    return step;
  }

  private async listRevertSteps(params: RevertTarget): Promise<Record<string, unknown>> {
    const session = this.revertSession(params.sessionId);
    const { steps } = await this.revertStepsOf(session);
    return { steps: steps.map(devinStep) };
  }

  /** Re-sends the steps after runs settle or a rewind, so new messages get Devin's revert button. */
  scheduleRevertSteps(session: SessionState): void {
    if (!this.revert || session.subagent !== undefined) return;
    const state = this.revertState(session);
    if (state.timer !== undefined) return;
    const timer = setTimeout(() => {
      state.timer = undefined;
      if (session.closed) return;
      const generation = ++state.generation;
      this.revertStepsOf(session)
        .then(({ steps }) => {
          if (generation !== state.generation) return;
          this.notifyExtension(session, DEVIN_REVERT.stepsUpdated, { sessionId: session.sessionId, steps: steps.map(devinStep) });
        })
        .catch((error: unknown) => debug(`could not list revert steps: ${describeError(error)}`));
    }, 300);
    timer.unref();
    state.timer = timer;
  }

  private async previewRevert(params: RevertTarget): Promise<Record<string, unknown>> {
    const session = this.revertSession(params.sessionId);
    const { steps, projection } = await this.revertStepsOf(session);
    const step = this.findRevertStep(steps, params, "revert");
    const { files } = filesChangedAfter(projection, step.turnCount);
    let blocked: string | undefined;
    if (!step.canRestoreFiles) blocked = NO_SNAPSHOT;
    // T3's snapshots show no file changed after this message.
    else if (files.length === 0) return { fileActions: [], conflicts: [], irreversibleWarnings: [] };
    else blocked = await this.fileRestoreBlocked(session, projection);
    if (blocked === undefined) return { fileActions: files.map(devinFileAction), conflicts: [], irreversibleWarnings: [] };

    // T3 can't put the folder back: preview undoing the agent's own edits instead.
    const found = await this.host.agentEditsOf(session, rewoundRunIds(projection, step.runOrdinal), session.undoneEdits);
    const outcomes = await undoEdits(found.edits, { dryRun: true });
    const fileActions = outcomes.flatMap((outcome) =>
      outcome.status === "success"
        ? [{ path: this.host.shownPath(session, outcome.path), kind: found.created.has(outcome.path) ? { type: "delete" } : { type: "restore", originalContent: "" } }]
        : [],
    );
    const warnings: Array<{ toolName: string; description: string }> = [];
    if (outcomes.length === 0 && found.unknown.length === 0) {
      if (files.length > 0) warnings.push({ toolName: "T3 Code", description: `${blocked}, so only the conversation is rewound; files stay as they are.` });
    } else {
      warnings.push({
        toolName: "T3 Code",
        description: `Changes made by commands the agent ran stay: ${blocked}, so only the agent's own edits are taken back (just the lines it changed).`,
      });
    }
    for (const outcome of outcomes) {
      if (outcome.status !== "success") {
        warnings.push({ toolName: "T3 Code", description: `${this.host.shownPath(session, outcome.path)} stays as it is: ${outcomeReason(outcome)}.` });
      }
    }
    for (const filePath of found.unknown) {
      warnings.push({ toolName: "T3 Code", description: `${this.host.shownPath(session, filePath)} stays as it is: T3 didn't keep the text of an edit to it.` });
    }
    return { fileActions, conflicts: [], irreversibleWarnings: warnings };
  }

  /**
   * Why T3 would refuse to restore files for this thread; undefined when it should restore them.
   * T3 restores only in a folder of the thread's own that no other thread works in.
   */
  private async fileRestoreBlocked(session: SessionState, projection: unknown): Promise<string | undefined> {
    if (!hasOwnFolder(projection)) return "T3 restores files only for a thread with its own worktree";
    const worktreePath = (projection as { thread: { worktreePath: string } }).thread.worktreePath;
    let overlap: string | undefined;
    try {
      overlap = await restoreOverlap(threadOf(session), worktreePath, await this.host.client.shell(), canonicalPath, existingPath);
    } catch (error) {
      // T3 still refuses an overlapping restore itself.
      debug(`could not check other threads' folders: ${describeError(error)}`);
      return undefined;
    }
    if (overlap === undefined) return undefined;
    return `T3 restores files only where no other T3 thread works, and another thread works in ${overlap}`;
  }

  /** Waits for a run Devin just stopped to end: T3 rewinds only settled history. */
  private async settleForRevert(session: SessionState): Promise<void> {
    const deadline = Date.now() + REVERT_SETTLE_MS;
    const busy = () => session.active !== undefined || [...session.runs.values()].some((status) => isActiveRunStatus(status));
    while (busy() && !session.closed && Date.now() < deadline) await pause(100);
    ensureOpen(session);
    if (busy()) throw new acp.RequestError(-32603, "A T3 run is still going; stop it before reverting.");
  }

  private async executeRevert(params: RevertTarget): Promise<Record<string, unknown>> {
    const session = this.revertSession(params.sessionId);
    if (session.rewinding) throw new acp.RequestError(-32603, "A rewind of this thread is already running.");
    session.rewinding = true;
    try {
      // A session still being reopened rewinds after its history is in.
      await session.ready;
      await this.settleForRevert(session);
      const { steps, projection } = await this.revertStepsOf(session);
      ensureOpen(session);
      const step = this.findRevertStep(steps, params, "revert");
      const threadId = threadOf(session);
      // As the preview shows: where T3's snapshots show no file changed after the message, files stay.
      const wantFiles = params.skipFileUndo !== true && !(step.canRestoreFiles && filesChangedAfter(projection, step.turnCount).files.length === 0);
      let restoreFiles = wantFiles && step.canRestoreFiles && (await this.fileRestoreBlocked(session, projection)) === undefined;
      ensureOpen(session);
      // Where T3 can't put the folder back, the agent's own edits are taken back instead. T3 drops
      // rewound runs from its data, so they are read before rewinding.
      const runIds = rewoundRunIds(projection, step.runOrdinal);
      let fallback = wantFiles && !restoreFiles ? await this.host.agentEditsOf(session, runIds, session.undoneEdits) : undefined;
      ensureOpen(session);
      const how = restoreFiles ? " with files" : fallback !== undefined ? ", undoing the agent's edits" : "";
      info(`rewinding T3 thread ${threadId} to before message ${step.userMessageId}${how}`);
      let commandId: string;
      try {
        commandId = await this.host.client.rollbackThread(threadId, step.scopeId, step.checkpointId, restoreFiles);
      } catch (error) {
        const reason = describeError(error);
        // T3 restores files only where no other thread works, which the check above can miss.
        if (!restoreFiles || !/isolated worktree/i.test(reason)) throw new acp.RequestError(-32603, reason);
        debug(`T3 refused to restore files (${reason}); undoing the agent's edits instead`);
        restoreFiles = false;
        fallback = await this.host.agentEditsOf(session, runIds, session.undoneEdits);
        ensureOpen(session);
        try {
          commandId = await this.host.client.rollbackThread(threadId, step.scopeId, step.checkpointId, false);
        } catch (retryError) {
          throw new acp.RequestError(-32603, describeError(retryError));
        }
      }
      await this.waitForRollback(session, threadId, step.runId, commandId);
      // Edits put back are withdrawn from the review extension; ones left in place stay reviewable.
      const undone = fallback === undefined ? [] : await undoEdits(fallback.edits);
      if (restoreFiles) this.withdrawFromReview(session, fileItemIds(projection, runIds));
      else if (fallback !== undefined) this.withdrawFromReview(session, fullyUndone(fallback.keys, undone));
      const outcomes: Array<Record<string, unknown>> = restoreFiles
        ? filesChangedAfter(projection, step.turnCount).files.map((file) => ({ path: file.path, status: "success" }))
        : fallback === undefined
          ? []
          : [
              ...undone.map((outcome) => devinOutcome({ ...outcome, path: this.host.shownPath(session, outcome.path) })),
              ...fallback.unknown.map((filePath) => ({ path: this.host.shownPath(session, filePath), status: "skipped", reason: "T3 didn't keep the text of an edit to it" })),
            ];
      // A step listing started before the rewind must not bring the removed messages back.
      this.revertState(session).generation += 1;
      this.notifyExtension(session, DEVIN_REVERT.historyRewound, {
        sessionId: session.sessionId,
        revertTargetNodeId: step.turnCount,
        firstRemovedUserMessageId: step.userMessageId,
      });
      this.scheduleRevertSteps(session);
      await session.notifications;
      return { forkedSessionId: session.sessionId, outcomes };
    } finally {
      session.rewinding = false;
    }
  }

  /** T3 applies a rewind after accepting it; done once the message's run is rolled back. */
  private async waitForRollback(session: SessionState, threadId: string, runId: string, commandId: string): Promise<void> {
    const deadline = Date.now() + ROLLBACK_TIMEOUT_MS;
    for (;;) {
      ensureOpen(session);
      // T3 already took the rewind, so a dropped connection is retried rather than reported as a failure.
      const projection = await this.host.client.threadProjection(threadId, ["runs"]).catch((error: unknown) => {
        debug(`could not check the rewind: ${describeError(error)}`);
        return undefined;
      });
      if (isObject(projection)) {
        const failure = isObject(projection.thread) ? projection.thread.rollbackFailure : undefined;
        if (isObject(failure) && failure.requestId === commandId) {
          throw new acp.RequestError(-32603, typeof failure.message === "string" ? failure.message : "T3 couldn't rewind the thread.");
        }
        const runs = Array.isArray(projection.runs) ? projection.runs : [];
        if (runs.some((run) => isObject(run) && run.id === runId && run.status === "rolled_back")) return;
      }
      if (Date.now() >= deadline) throw new acp.RequestError(-32603, "Timed out waiting for T3 to rewind the thread.");
      await pause(this.options.rollbackPollMs ?? 250);
    }
  }

  /** Devin's "Fork from message": a new T3 thread with the history before that message. */
  private async forkFromStep(params: RevertTarget): Promise<Record<string, unknown>> {
    const session = this.revertSession(params.sessionId);
    await session.ready;
    const { steps } = await this.revertStepsOf(session);
    ensureOpen(session);
    const step = this.findRevertStep(steps, params, "fork");
    if (step.previousRunId === undefined) {
      throw new acp.RequestError(-32602, "There's nothing before the first message to fork; start a new chat instead.");
    }
    const targetThreadId = randomUUID();
    await this.host.client.forkThread(threadOf(session), targetThreadId, step.previousRunId, session.title === undefined ? undefined : `${session.title} fork`);
    // Devin opens the fork right away, and session/load needs T3 to list it.
    const deadline = Date.now() + FORK_VISIBLE_TIMEOUT_MS;
    const listed = () =>
      this.host.client.shell().then(
        (shell) => shell.threads.some((thread) => thread.id === targetThreadId),
        () => false,
      );
    while (!(await listed())) {
      ensureOpen(session);
      if (Date.now() >= deadline) throw new acp.RequestError(-32603, "T3 created the fork, but it didn't show up in time. Open it from the session list.");
      await pause(this.options.rollbackPollMs ?? 250);
    }
    this.host.threadsChanged();
    return { forkedSessionId: targetThreadId };
  }

  /** Extension notifications go out in order with the session's updates. */
  private notifyExtension(session: SessionState, method: string, params: Record<string, unknown>): void {
    if (session.closed) return;
    session.notifications = session.notifications
      .then(() => (session.closed ? undefined : session.client.notify(method, params)))
      .catch((error: unknown) => {
        warn(`could not send ${method}: ${describeError(error)}`);
      });
  }
}

/** How deep a subagent is nested: 0 under a top-level session. */
function subagentDepth(link: SubagentLink): number {
  let depth = 0;
  for (let parent = link.parent.subagent; parent !== undefined; parent = parent.parent.subagent) depth += 1;
  return depth;
}
