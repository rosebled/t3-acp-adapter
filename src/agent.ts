import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import * as acp from "@agentclientprotocol/sdk";
import type * as acpUnstable from "@agentclientprotocol/sdk/unstable";

import { debug, describeError, info, warn } from "./log.js";
import { SessionCursors, anchorAt, cursorUpdate, parseCursorId, type AnchorEntity, type CursorEntry } from "./cursors.js";
import { NoticeBoard } from "./notices.js";
import { UpdateChecker, type UpdateCheckOptions } from "./update.js";
import { ServerAuth } from "./t3/auth.js";
import { T3Health, type DescriptorFetch } from "./t3/health.js";
import {
  T3Client,
  canonicalPath,
  findProjectForCwd,
  isActiveRunStatus,
  isListedThread,
  type ModelSelection,
  type T3Project,
  type T3Settings,
  type T3Shell,
  type T3ThreadShell,
} from "./t3/client.js";
import {
  DeltaTracker,
  fileChangePaths,
  fileEdits,
  type FileEdit,
  approvalOptions,
  questionForm,
  describeToolItem,
  firstLine,
  nativeItemKey,
  planFromArtifact,
  planFromTurnItem,
  promptFromBlocks,
  imagesFromBlocks,
  PromptImageError,
  type ImageUpload,
  type T3TurnItem,
  type ToolCallDescriptor,
} from "./t3/map.js";
import { EMPTY_CATALOG, commandCatalog, sameCommands, withSkillMention, type CommandCatalog, type T3ProviderCatalog } from "./t3/commands.js";
import {
  EFFORT_CONFIG_ID,
  MODEL_CONFIG_ID,
  MODE_CONFIG_ID,
  RUNTIME_MODES,
  buildConfigOptions,
  normalizeMode,
  withEffort,
  withModel,
  type T3Provider,
} from "./t3/models.js";
import type { RpcStream } from "./t3/socket.js";
import { claimRejected, recordRejected, rejectedContext, withdrawRejected, type ClaimedRejected } from "./t3/rejected.js";
import { outcomeReason, undoEdits, undoKey } from "./t3/undo.js";
import { REWIND_FIELDS, isActiveTaskStatus, isSettledRun, revertSteps, threadRuns, workingTasks, type RevertStep, type ThreadRun, type WorkingTask } from "./t3/rewind.js";

type RunOutcome = "completed" | "failed" | "cancelled";

/** The parts of T3Client the agent uses; tests substitute a fake server. */
export type T3Api = Pick<
  T3Client,
  | "projects"
  | "shell"
  | "config"
  | "setThreadModel"
  | "setThreadRuntimeMode"
  | "setThreadTitle"
  | "createThread"
  | "subscribeThread"
  | "dispatchMessage"
  | "interruptRun"
  | "cancelQueuedRun"
  | "stopThread"
  | "stopSubagent"
  | "respondToRuntimeRequest"
  | "answerUserInput"
  | "turnItem"
  | "attachmentImage"
  | "providerCatalog"
  | "threadProjection"
  | "rollbackThread"
  | "forkThread"
  | "close"
>;

interface ApprovalState {
  requested: boolean;
  resolved: boolean;
  /** Withdraws the editor's prompt once the approval is settled some other way. */
  withdraw: AbortController | undefined;
  /** The run waiting on it; its end settles the approval. */
  runId: string | undefined;
}

/** What is being shown for one T3 run: the editor's own prompt, or a run mirrored from T3. */
interface TurnView {
  readonly messageId: string;
  /** A run T3 started on its own (another device, a background task finishing); no editor turn owns it. */
  readonly mirrored: boolean;
  runId: string | undefined;
  runStatus: string | undefined;
  /** T3 ran this prompt's run (it got past waiting in the queue). */
  started: boolean;
  dispatched: boolean;
  cancelRequested: boolean;
  cancelFallback: NodeJS.Timeout | undefined;
  failureMessage: string | undefined;
  outcome: RunOutcome | undefined;
  readonly outcomePromise: Promise<RunOutcome>;
  readonly resolveOutcome: (outcome: RunOutcome) => void;
  readonly toolStates: Map<string, ToolCallDescriptor>;
  /** Cards whose current content is an approval's prompt, which the gated tool's item should replace. */
  readonly approvalCards: Set<string>;
  readonly deltas: Map<string, DeltaTracker>;
  seenAssistantText: boolean;
  lastAssistantMessage: { messageId: string; text: string } | undefined;
  /** Shown while the prompt waits behind another run in T3's queue. */
  queuedCard: "open" | "closed" | undefined;
  /**
   * Text the earlier run writes while this prompt waits. Lathe appends agent text to the newest
   * entry, which is this prompt, so it goes inside the waiting card instead of reading as the reply.
   */
  queuedText: string;
  queuedTextKey: string | undefined;
  /** The runs this prompt queued behind; only their text goes into its waiting card. */
  readonly waitedRunIds: Set<string>;
  /** Events that arrived before this prompt's run id was known; replayed once it is. */
  readonly early: Array<{ runId: string | undefined; event: Record<string, unknown> }>;
  /** Full-item fetches still in flight; awaited before the prompt returns. */
  readonly fetches: Set<Promise<void>>;
  readonly fetchedItems: Set<string>;
}

/** Lathe tells agents that set this in their capabilities' `_meta` which of their edits the user rejected. */
const LATHE_EDIT_REJECTIONS = "lathe/edit_rejections";
const LATHE_EDITS_REJECTED = "_lathe/edits_rejected";
const LATHE_REJECT_UNDONE = "_lathe/reject_undone";
/** Lathe leaves the user's saved menu picks unused for agents that set this, so sessions start on T3's defaults. */
const LATHE_SKIP_SAVED_DEFAULTS = "lathe/skip_saved_defaults";

interface LatheEditRejections {
  sessionId: string;
  edits: Array<{ path: string; oldText: string | null; newText: string; line?: number }>;
}

/** Lathe's edit rejection notifications; edits that don't read right are skipped. */
function parseLatheEditRejections(params: unknown): LatheEditRejections {
  if (!isObject(params) || typeof params.sessionId !== "string" || !Array.isArray(params.edits)) {
    throw new acp.RequestError(-32602, "Edit rejections need a sessionId and edits.");
  }
  const edits = params.edits.flatMap((edit) => {
    if (!isObject(edit) || typeof edit.path !== "string" || edit.path.length === 0 || typeof edit.newText !== "string") return [];
    if (edit.oldText !== null && typeof edit.oldText !== "string") return [];
    const line = typeof edit.line === "number" && Number.isInteger(edit.line) && edit.line >= 0 ? edit.line : undefined;
    return [{ path: edit.path, oldText: edit.oldText as string | null, newText: edit.newText, ...(line === undefined ? {} : { line }) }];
  });
  return { sessionId: params.sessionId, edits };
}

const SET_TITLE_METHOD = "session/set_title" satisfies typeof acpUnstable.AGENT_METHODS.session_set_title;

/** The stable SDK doesn't know session/set_title yet, so its params are checked here. */
function parseSetTitle(params: unknown): acpUnstable.SetSessionTitleRequest {
  if (!isObject(params) || typeof params.sessionId !== "string" || typeof params.title !== "string") {
    throw new acp.RequestError(-32602, "Renaming a session needs a sessionId and a title.");
  }
  return { sessionId: params.sessionId, title: params.title };
}

/** `text` cut to about `limit` characters at a word, with an ellipsis when cut. */
function shortened(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}

function itemOrdinal(item: T3TurnItem): number {
  const ordinal = (item as { ordinal?: unknown }).ordinal;
  return typeof ordinal === "number" ? ordinal : 0;
}

function sameSelection(left: ModelSelection, right: ModelSelection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function threadOf(session: SessionState): string {
  if (session.threadId === undefined) throw new Error("This session has no T3 thread yet.");
  return session.threadId;
}

function createTurnView(messageId: string, mirrored = false): TurnView {
  let resolveOutcome: (outcome: RunOutcome) => void = () => {};
  const outcomePromise = new Promise<RunOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  return {
    messageId,
    mirrored,
    runId: undefined,
    runStatus: undefined,
    started: false,
    dispatched: false,
    cancelRequested: false,
    cancelFallback: undefined,
    failureMessage: undefined,
    outcome: undefined,
    outcomePromise,
    resolveOutcome,
    toolStates: new Map(),
    approvalCards: new Set(),
    deltas: new Map(),
    seenAssistantText: false,
    lastAssistantMessage: undefined,
    queuedCard: undefined,
    queuedText: "",
    queuedTextKey: undefined,
    waitedRunIds: new Set(),
    early: [],
    fetches: new Set(),
    fetchedItems: new Set(),
  };
}

/** The agent's own edits in some runs, as `/undo-edits` takes them back. */
export interface AgentEdits {
  edits: FileEdit[];
  /** One per item and file, from `undoKey`. */
  keys: Array<{ key: string; path: string }>;
  /** Files the first of these edits created; taking everything back deletes them. */
  created: Set<string>;
  /** Files with an edit whose text T3 didn't keep; left alone. */
  unknown: string[];
}

/** What a child session knows about the parent task it shows: a T3 subagent or delegated task. */
export interface SubagentLink {
  readonly parent: SessionState;
  readonly subagentId: string;
  /** The parent run whose history holds the subagent's card. */
  readonly announcedBy: string | undefined;
  /** The parent run that started the task, or last gave it work; `subagent.stop` names it. */
  runId: string | undefined;
  readonly origin: string | undefined;
  readonly driver: string | undefined;
  /** The parent's outgoing message to this child, drawn by the editor as the subagent card. */
  readonly outgoingMessageId: string;
  /** The task's status in T3 (pending, running, waiting, completed, ...). */
  status: string | undefined;
  /** The subagent_update fields last sent, to send only changes. */
  sentTitle: string | undefined;
  sentState: string | undefined;
  sentCanCancel: boolean | undefined;
  /** The child thread's first user message: the task's prompt, shown as the parent's message. */
  promptMessageId: string | undefined;
  promptText: string;
  /** Set once the parent's message names the child's copy of it. */
  promptLinked: boolean;
}

export interface SessionState {
  /** Also the T3 thread's id, so the editor can reopen the session later by it. */
  readonly sessionId: string;
  /** Created on the first prompt, so a panel the user never types in leaves no empty T3 thread. */
  threadId: string | undefined;
  /** The thread's title as last told to the editor, or as the editor set it. */
  title: string | undefined;
  /** The editor named the session before its T3 thread existed; the thread is created with that name. */
  titleRenamed: boolean;
  /** The editor's renames run one at a time. */
  titleQueue: Promise<void>;
  /**
   * Renames sent to T3 whose echo hasn't come back. Until it does, T3's titles are older than the
   * editor's (a snapshot taken before the rename, an earlier rename's echo) and are not sent back.
   */
  awaitedTitles: string[];
  /** T3's newest title seen while a rename's echo was awaited; adopted if the wait times out. */
  titleSeenWhileAwaiting: Record<string, unknown> | undefined;
  titleSettle: NodeJS.Timeout | undefined;
  /**
   * What the first snapshot does with the thread's history: send it to the editor (session/load), or
   * only take it in so later updates to the same items are not sent as new text (session/resume).
   */
  history: "replay" | "absorb" | undefined;
  /** While history is absorbed, nothing reaches the editor. */
  muted: boolean;
  /**
   * Approvals by T3 request id, for the whole session: their resolution events can arrive before the
   * run's first item, or while another run's view is active.
   */
  readonly approvals: Map<string, ApprovalState>;
  /** Views made while replaying history, whose full-item fetches the load waits for. */
  readonly historyViews: TurnView[];
  /** Settles once a reopened session's history is in; prompts wait for it. */
  ready: Promise<void>;
  /** The thread being created, shared so a prompt after a cancelled one cannot create a second thread. */
  creatingThread: Promise<string> | undefined;
  readonly cwd: string;
  readonly project: T3Project;
  /**
   * The folder the thread runs in: the project's root, or the editor's folder when it is a subfolder of
   * the project (a repo inside a project that spans several), sent to T3 as the thread's worktreePath.
   */
  folder: string;
  /** The model, effort and approval mode the editor's menus show and the thread runs with. */
  selection: ModelSelection;
  runtimeMode: string;
  providers: T3Provider[];
  /** Set once the editor picks from a menu; until then the first prompt follows T3's current defaults. */
  configChosen: boolean;
  /** What the T3 thread is known to run with: from its creation, accepted commands and T3's events. */
  applied: { selection: ModelSelection; runtimeMode: string } | undefined;
  /** Menu changes run one at a time, so each compares against settled state. */
  configQueue: Promise<unknown>;
  /** While a menu change is being applied, T3's events update `applied` but not the menus. */
  applyingConfig: boolean;
  /** When the session was opened, to tell the editor's replayed choices from the user's. */
  openedAt: number;
  /** Connection-scoped, so updates can reach the editor between prompts too. */
  readonly client: acp.AgentContext;
  active: TurnView | undefined;
  /** Runs T3 streams while no editor prompt owns them, by run id (several can interleave). */
  readonly mirrors: Map<string, TurnView>;
  /** Run statuses from the thread subscription, used to decide whether a prompt must queue. */
  readonly runs: Map<string, string>;
  /** Runs and messages the editor started; never mirrored back. */
  readonly ownRunIds: Set<string>;
  readonly ownMessageIds: Set<string>;
  /** User messages whose images were already sent to the editor, or absorbed without sending. */
  readonly imagesSent: Set<string>;
  /** Aborted when the session closes, ending its image fetches. */
  readonly closing: AbortController;
  /** The editor's `/` menu: T3's commands and skills for the session's provider and folder. */
  commands: CommandCatalog;
  /** Which provider and folder `commands` is for (or being fetched for). */
  commandsKey: string | undefined;
  /** Bumped on each provider or folder change, so older fetches and retries are ignored. */
  commandsGeneration: number;
  commandsRetry: NodeJS.Timeout | undefined;
  /** The `/` menu the editor last received. */
  sentCommands: ReadonlyArray<acp.AvailableCommand>;
  /** Set once session/new, load or resume has answered; updates that must follow it wait until then. */
  announced: boolean;
  /** Tool calls keyed by the provider's native item, so an approval reuses its command's card. */
  readonly nativeToolCalls: Map<string, string>;
  readonly nativeToolItemsSeen: Set<string>;
  /** Native items a question shares with the tool that asked it (Claude's AskUserQuestion); the question owns the card. */
  readonly questionItems: Set<string>;
  /** Questions the editor's form didn't answer; their cards send the user to T3. */
  readonly questionsLeftToT3: Set<string>;
  notifications: Promise<void>;
  stream: RpcStream | undefined;
  snapshotSeen: boolean;
  readonly snapshotWaiters: Array<() => void>;
  connectionLost: boolean;
  lostTimer: NodeJS.Timeout | undefined;
  retryDelayMs: number;
  retryTimer: NodeJS.Timeout | undefined;
  closed: boolean;
  /** Set on a child session that shows a T3 subagent's thread under its parent. */
  subagent: SubagentLink | undefined;
  /** Child sessions announced on this session, by their T3 thread id (= ACP session id). */
  readonly children: Map<string, SessionState>;
  /** A finished child stops watching its thread until its task runs again. */
  dormant: boolean;
  dormantTimer: NodeJS.Timeout | undefined;
  /** Runs the thread had when its child session went dormant; on waking, items of other runs are caught up. */
  runsAtSleep: Set<string> | undefined;
  /** Bumped by every watch; a subscription from an older one is dropped. */
  watchGeneration: number;
  /** Set while a rewind runs: prompts and a second rewind wait for it to finish. */
  rewinding: boolean;
  /** The positions the editor can fork or rewind at (top-level sessions, editors that take cursors). */
  readonly cursors: SessionCursors;
  /** The newest entity at the end of each settled run, and whether the run itself sent it. */
  readonly runEnds: Map<string, { entity: AnchorEntity; owned: boolean }>;
  /** The history's first message, which the start cursor sits before. */
  firstMessage: { itemId: string; userMessageId: string } | undefined;
  /** Runs this adapter's own rewinds rolled back (or that need no cut for another reason), so their events aren't taken for a rewind made in T3. */
  readonly rolledBackByUs: Set<string>;
  /** Runs a rewind took out of the editor's copy (or that never got there); nothing of theirs is sent anymore. */
  readonly removedRuns: Set<string>;
  /** Runs T3 rolled back on its own, gathered for a moment before the editor hears of the rewind. */
  readonly pendingRollback: Set<string>;
  rollbackTimer: NodeJS.Timeout | undefined;
  /** Rewinds applied to the editor's copy, so a mirrored one can tell another landed meanwhile. */
  rewinds: number;
  /** File edits `/undo-edits` already took back: one key per T3 item and file, from `undoKey`. */
  readonly undoneEdits: Set<string>;
  /** Runs `/undo-edits` already went through, whether or not it could undo all their edits. */
  readonly undoneRuns: Set<string>;
}

/** The folder a new thread for `cwd` runs in: the project's root when `cwd` is that root, else `cwd` itself. */
async function threadFolder(cwd: string, project: T3Project): Promise<string> {
  const folder = await canonicalPath(cwd);
  return folder === (await canonicalPath(project.workspaceRoot)) ? project.workspaceRoot : folder;
}

function createSessionState(
  sessionId: string,
  cwd: string,
  project: T3Project,
  client: acp.AgentContext,
  current: { selection: ModelSelection; runtimeMode: string },
  providers: T3Provider[],
): SessionState {
  return {
    sessionId,
    threadId: undefined,
    title: undefined,
    titleRenamed: false,
    titleQueue: Promise.resolve(),
    awaitedTitles: [],
    titleSeenWhileAwaiting: undefined,
    titleSettle: undefined,
    history: undefined,
    muted: false,
    historyViews: [],
    approvals: new Map(),
    ready: Promise.resolve(),
    creatingThread: undefined,
    cwd,
    project,
    folder: project.workspaceRoot,
    selection: current.selection,
    runtimeMode: current.runtimeMode,
    providers,
    configChosen: false,
    applied: undefined,
    configQueue: Promise.resolve(),
    applyingConfig: false,
    openedAt: 0,
    client,
    active: undefined,
    mirrors: new Map(),
    runs: new Map(),
    ownRunIds: new Set(),
    ownMessageIds: new Set(),
    imagesSent: new Set(),
    closing: new AbortController(),
    commands: EMPTY_CATALOG,
    commandsKey: undefined,
    commandsGeneration: 0,
    commandsRetry: undefined,
    sentCommands: [],
    announced: false,
    nativeToolCalls: new Map(),
    nativeToolItemsSeen: new Set(),
    questionItems: new Set(),
    questionsLeftToT3: new Set(),
    notifications: Promise.resolve(),
    stream: undefined,
    snapshotSeen: false,
    snapshotWaiters: [],
    connectionLost: false,
    lostTimer: undefined,
    retryDelayMs: 500,
    retryTimer: undefined,
    closed: false,
    subagent: undefined,
    children: new Map(),
    dormant: false,
    dormantTimer: undefined,
    runsAtSleep: undefined,
    watchGeneration: 0,
    rewinding: false,
    cursors: new SessionCursors(),
    runEnds: new Map(),
    firstMessage: undefined,
    rolledBackByUs: new Set(),
    removedRuns: new Set(),
    pendingRollback: new Set(),
    rollbackTimer: undefined,
    rewinds: 0,
    undoneEdits: new Set(),
    undoneRuns: new Set(),
  };
}

export interface AgentOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly serverUrl?: string;
  readonly cliPath?: string;
  /** How long a prompt survives a lost T3 connection before failing. */
  readonly reconnectGraceMs?: number;
  /**
   * Menu choices arriving this soon after a session opens, before any was made, are taken as the
   * editor replaying remembered choices (Lathe and Zed save every pick) and ignored, so a new
   * session starts on T3's project defaults. 0 turns this off.
   */
  readonly ignoreReplayedChoicesMs?: number;
  /** How long T3's titles are held back waiting for the echo of an editor rename. */
  readonly titleSettleMs?: number;
  /** How often a rewind or fork checks whether T3 has applied it. */
  readonly rollbackPollMs?: number;
  /** Overrides for the launch update check; tests point it at temp folders and fake network and git. */
  readonly updateCheck?: UpdateCheckOptions;
  /** Overrides for the T3 change check; tests fake T3's environment descriptor. */
  readonly t3Health?: { readonly fetch?: DescriptorFetch; readonly serverUrl?: string };
}

const DEFAULT_IGNORE_REPLAYED_CHOICES_MS = 1_500;
const DEFAULT_TITLE_SETTLE_MS = 5_000;
/** How long a rewind waits for the runs it stopped to end. */
const REWIND_STOP_MS = 15_000;
const ROLLBACK_TIMEOUT_MS = 120_000;
const FORK_VISIBLE_TIMEOUT_MS = 15_000;
/** How long the run events of a rewind made in T3 are gathered before the editor hears of it. */
const T3_ROLLBACK_SETTLE_MS = 150;

const FORK_METHOD = "session/fork" satisfies typeof acpUnstable.AGENT_METHODS.session_fork;
const REWIND_METHOD = "session/rewind" satisfies typeof acpUnstable.AGENT_METHODS.session_rewind;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseInitialize(params: unknown): acp.InitializeRequest {
  if (!isObject(params) || typeof params.protocolVersion !== "number") throw new acp.RequestError(-32602, "initialize needs a protocolVersion.");
  return params as unknown as acp.InitializeRequest;
}

/** The stable SDK doesn't know session/fork yet, so its params are checked here. */
function parseFork(params: unknown): acpUnstable.ForkSessionRequest {
  if (!isObject(params) || typeof params.sessionId !== "string" || typeof params.cwd !== "string") {
    throw new acp.RequestError(-32602, "Forking a session needs a sessionId and a cwd.");
  }
  if (params.cursorId != null && typeof params.cursorId !== "string") throw new acp.RequestError(-32602, "cursorId must be a string.");
  return {
    sessionId: params.sessionId,
    cwd: params.cwd,
    ...(typeof params.cursorId === "string" ? { cursorId: params.cursorId } : {}),
  };
}

/** The stable SDK doesn't know session/rewind yet, so its params are checked here. */
function parseRewind(params: unknown): acpUnstable.RewindSessionRequest {
  if (!isObject(params) || typeof params.sessionId !== "string" || typeof params.cursorId !== "string") {
    throw new acp.RequestError(-32602, "Rewinding a session needs a sessionId and a cursorId.");
  }
  return { sessionId: params.sessionId, cursorId: params.cursorId };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function terminalOutcome(status: unknown): RunOutcome | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "cancelled";
    default:
      return undefined;
  }
}

function eventRunId(event: Record<string, unknown>): string | undefined {
  if (typeof event.runId === "string") return event.runId;
  const payload = event.payload;
  return isObject(payload) && typeof payload.runId === "string" ? payload.runId : undefined;
}

function modelSelectionFrom(value: unknown): ModelSelection | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.instanceId !== "string" || typeof value.model !== "string") return undefined;
  if (value.instanceId.trim() === "" || value.model.trim() === "") return undefined;
  return { instanceId: value.instanceId, model: value.model, ...(value.options === undefined ? {} : { options: value.options }) };
}

const MAX_COMPARED_FILE_BYTES = 5_000_000;

function readSavedFile(filePath: string): string | undefined {
  try {
    if (statSync(filePath).size > MAX_COMPARED_FILE_BYTES) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}


interface ProjectOverrides {
  readonly defaultModelSelection?: unknown;
  readonly defaultRuntimeMode?: unknown;
}

/**
 * The project's own settings, resolved the way T3's resolveProjectOverrides does: once T3 has folded
 * legacy project settings into settings.projectSettingsOverrides, the project record is ignored;
 * before that, the record's default model applies unless the stored override replaces it.
 */
function projectOverrides(project: T3Project, settings: T3Settings): ProjectOverrides {
  const stored = settings.projectSettingsOverrides?.[project.id] ?? undefined;
  if (settings.projectSettingsFolded === true) return stored ?? {};
  return {
    ...(project.defaultModelSelection == null ? {} : { defaultModelSelection: project.defaultModelSelection }),
    ...stored,
  };
}
/** Sessions per session/list page. */
const LIST_PAGE_SIZE = 50;
/** How long a listing's later pages reuse the snapshot its first page read. */
const LIST_SNAPSHOT_REUSE_MS = 30_000;
/** Full turn items fetched at once while replaying a long thread. */
const MAX_PARALLEL_ITEM_FETCHES = 6;

/** The adapter's own command: takes back the file edits of T3's last turn, never sent to T3. */
const UNDO_EDITS_COMMAND: acp.AvailableCommand = {
  name: "undo-edits",
  description: "Undo the file edits from T3's last turn that has any (only the lines it changed); again for the turn before",
};
const UNDO_EDITS_PATTERN = /^\s*\/undo-edits\s*$/i;
/** How long a provider's command list is reused, as T3's own composer does. */
const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_PENDING_RETRY_MS = 3_000;
const CATALOG_PENDING_RETRIES = 3;

/** Whether T3 is still building the provider's command list for `cwd`. */
function catalogPending(provider: T3ProviderCatalog, cwd: string): boolean {
  const snapshot = provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd) as { slashCommandsPending?: unknown } | undefined;
  return snapshot?.slashCommandsPending === true;
}

function threadActivity(thread: T3ThreadShell): string {
  return thread.latestUserMessageAt ?? thread.updatedAt ?? "";
}

const DEFAULT_RECONNECT_GRACE_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_MIRRORED_RUNS = 16;
/** How long a finished child keeps watching its thread for late items before going quiet. */
const CHILD_SETTLE_MS = 5_000;
/** How long a session/load waits for a child thread's history. */
const CHILD_LOAD_TIMEOUT_MS = 30_000;

/** A T3 task status as the ACP subagent state the editor's card shows. */
function subagentState(status: string | undefined): acp.StateUpdate | null {
  switch (status) {
    case "pending":
    case "running":
    case "waiting":
      return { state: "running" };
    case "completed":
      return { state: "idle", stopReason: "end_turn" };
    case "cancelled":
    case "interrupted":
      return { state: "idle", stopReason: "cancelled" };
    case "failed":
      return { state: "idle", stopReason: "error" };
    case "idle":
      return { state: "idle" };
    default:
      return null;
  }
}

export class T3AcpAgent {
  private readonly client: T3Api;
  private readonly sessions = new Map<string, SessionState>();
  private readonly reconnectGraceMs: number;
  private readonly ignoreReplayedChoicesMs: number;
  private readonly titleSettleMs: number;
  private closed = false;
  /** Whether the editor shows ACP subagents; otherwise T3 subagents are plain tool cards. */
  private acceptsSubagents = false;
  /** The editor shows ACP forms (elicitation), so T3's questions can be answered there. */
  private acceptsForms = false;
  /** The editor takes session cursors, so it can fork at a message. */
  private acceptsCursors = false;
  /** The editor also applies `session_rewound`, so it can rewind to a message. */
  private acceptsRewind = false;
  private runningFetches = 0;
  /** Provider command lists by provider and folder, shared by sessions. */
  private readonly catalogs = new Map<string, { at: number; fetch: Promise<T3ProviderCatalog | undefined> }>();
  private listShell: { shell: T3Shell; at: number } | undefined;
  private readonly fetchQueue: Array<() => void> = [];
  /** The one notice board the update check and the T3 change check offer through. */
  private readonly notices: NoticeBoard;
  /** The launch update check for the adapter's own checkout. */
  private readonly updateCheck: UpdateChecker;
  /** Notices T3 changes the adapter can't follow. */
  private readonly t3Health: T3Health;
  private updateCheckDone: Promise<void> = Promise.resolve();
  /** Lathe's review notifications, recorded in the order they arrived. */
  private reviewNotes: Promise<void> = Promise.resolve();

  constructor(private readonly options: AgentOptions = {}, client?: T3Api) {
    this.client =
      client ??
      new T3Client(
        new ServerAuth({ ...(options.serverUrl === undefined ? {} : { serverUrl: options.serverUrl }), ...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }) }),
      );
    this.reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.ignoreReplayedChoicesMs = options.ignoreReplayedChoicesMs ?? DEFAULT_IGNORE_REPLAYED_CHOICES_MS;
    this.titleSettleMs = options.titleSettleMs ?? DEFAULT_TITLE_SETTLE_MS;
    const configDir = options.updateCheck?.configDir;
    this.notices = new NoticeBoard({ ...(configDir === undefined ? {} : { configDir }) });
    this.updateCheck = new UpdateChecker({ ...options.updateCheck }, this.notices);
    const serverUrl = options.t3Health?.serverUrl ?? (this.client as { serverUrl?: unknown }).serverUrl;
    this.t3Health = new T3Health({
      board: this.notices,
      ...(typeof serverUrl === "string" ? { serverUrl } : {}),
      ...(options.t3Health?.fetch === undefined ? {} : { fetch: options.t3Health.fetch }),
    });
    (this.client as { watchHealth?: (health: T3Health) => void }).watchHealth?.(this.t3Health);
  }

  /** Settles once the launch update check finished; for tests and tools. */
  whenUpdateChecked(): Promise<void> {
    return this.updateCheckDone;
  }

  app(): acp.AgentApp {
    const app = acp.agent({ name: "t3-acp-adapter" });
    // Read as sent: the stable SDK's parser drops the unstable session cursor and rewind capabilities.
    app.onRequest(acp.methods.agent.initialize, { parse: parseInitialize }, (context) => this.initialize(context.params));
    app.onRequest(acp.methods.agent.session.new, (context) => this.newSession(context.params, context.client));
    app.onRequest(acp.methods.agent.session.load, (context) => this.reopenSession(context.params, context.client, "replay"));
    app.onRequest(acp.methods.agent.session.resume, (context) => this.reopenSession(context.params, context.client, "absorb"));
    app.onRequest(acp.methods.agent.session.list, (context) => this.listSessions(context.params));
    app.onRequest(acp.methods.agent.session.close, (context) => this.closeSession(context.params));
    app.onRequest(acp.methods.agent.session.prompt, (context) => this.prompt(context.params));
    // session/set_title is still unstable in ACP; Lathe sends it to agents that list the `title` capability.
    app.onRequest(SET_TITLE_METHOD, { parse: parseSetTitle }, (context) => this.setTitle(context.params));
    app.onRequest(FORK_METHOD, { parse: parseFork }, (context) => this.forkSession(context.params, context.client));
    app.onRequest(REWIND_METHOD, { parse: parseRewind }, (context) => this.rewindSession(context.params));
    app.onRequest(acp.methods.agent.session.setConfigOption, (context) => this.setConfigOption(context.params));
    app.onNotification(acp.methods.agent.session.cancel, (context) => this.cancel(context.params));
    app.onNotification(LATHE_EDITS_REJECTED, { parse: parseLatheEditRejections }, (context) => this.editsRejected(context.params));
    app.onNotification(LATHE_REJECT_UNDONE, { parse: parseLatheEditRejections }, (context) => this.rejectUndone(context.params));
    return app;
  }

  private initialize(params: acp.InitializeRequest): acp.InitializeResponse {
    this.acceptsSubagents = params.clientCapabilities?.subagents != null;
    this.acceptsForms = params.clientCapabilities?.elicitation?.form != null;
    const sessionCapabilities = (params.clientCapabilities as { session?: { cursors?: unknown; rewind?: unknown } } | undefined)?.session;
    this.acceptsCursors = sessionCapabilities?.cursors != null;
    this.acceptsRewind = this.acceptsCursors && sessionCapabilities?.rewind != null;
    // Every client hears about a newer adapter, once per version; the check never delays this reply.
    this.updateCheckDone = this.updateCheck.begin();
    // T3's version and protocol, for the notices about T3 changes; never delays this reply.
    void this.t3Health.begin();
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, title: {}, fork: {} } as acp.SessionCapabilities,
        _meta: {
          [LATHE_EDIT_REJECTIONS]: true,
          // Older Lathe and Zed replay saved picks anyway; applyConfigOption ignores those.
          ...(this.ignoreReplayedChoicesMs > 0 ? { [LATHE_SKIP_SAVED_DEFAULTS]: true } : {}),
        },
      },
      agentInfo: { name: "t3-acp-adapter", version: "0.1.0" },
    };
  }

  /** Lathe's Reject took T3's edits back: T3 hears about it with the thread's next message. */
  private editsRejected(params: LatheEditRejections): Promise<void> {
    return this.inReviewOrder(params, async (threadId) => {
      await recordRejected(params.edits.map((edit) => ({ threadId, ...edit, source: "reject" as const })));
    });
  }

  /**
   * The user undid a Reject in Lathe. Notes T3 hasn't been sent yet are dropped; for edits it was
   * already told about, it hears with the next message that they're back.
   */
  private rejectUndone(params: LatheEditRejections): Promise<void> {
    return this.inReviewOrder(params, async (threadId) => {
      const told = await withdrawRejected(threadId, params.edits);
      await recordRejected(told.map((edit) => ({ threadId, ...edit, source: "restored" as const })));
    });
  }

  /** Handles Lathe's review notifications one at a time, so an undo finds the note its Reject wrote. */
  private inReviewOrder(params: LatheEditRejections, record: (threadId: string) => Promise<void>): Promise<void> {
    // A subagent's edits are its parent's to hear about: the user only messages the parent.
    let session = this.sessions.get(params.sessionId);
    while (session?.subagent !== undefined) session = session.subagent.parent;
    const threadId = session?.threadId;
    if (threadId === undefined || params.edits.length === 0) return Promise.resolve();
    this.reviewNotes = this.reviewNotes
      .then(() => record(threadId))
      .catch((error: unknown) => warn(`can't record a review decision in the editor for T3: ${describeError(error)}`));
    return this.reviewNotes;
  }

  private async newSession(params: acp.NewSessionRequest, client: acp.AgentContext): Promise<acp.NewSessionResponse> {
    try {
      const response = await this.createSession(params, client);
      this.announceSession(response.sessionId);
      return response;
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    }
  }

  private async createSession(params: acp.NewSessionRequest, client: acp.AgentContext): Promise<acp.NewSessionResponse> {
    const cwd = path.resolve(params.cwd);
    const project = await this.projectForCwd(cwd, await this.client.projects());
    const session = await this.openSession(randomUUID(), cwd, project, client);
    return { sessionId: session.sessionId, configOptions: this.configOptions(session) };
  }

  /** The T3 project whose folder holds `cwd`, the deepest one when projects nest. */
  private async projectForCwd(cwd: string, projects: ReadonlyArray<T3Project>): Promise<T3Project> {
    const project = await this.findProject(cwd, projects);
    if (project === undefined) {
      throw new acp.RequestError(
        -32602,
        `No T3 project contains ${cwd}. Add this folder as a project in T3 Code, then start a new session.`,
      );
    }
    return project;
  }

  private async findProject(cwd: string, projects: ReadonlyArray<T3Project>): Promise<T3Project | undefined> {
    const canonicalCwd = await canonicalPath(cwd);
    const canonicalProjects: T3Project[] = [];
    for (const project of projects) {
      canonicalProjects.push({ ...project, workspaceRoot: await canonicalPath(project.workspaceRoot) });
    }
    const found = findProjectForCwd(canonicalProjects, canonicalCwd);
    // The project as T3 has it, not with the resolved root.
    return found === undefined ? undefined : projects.find((project) => project.id === found.id);
  }

  /**
   * A session on the project's defaults; with `thread`, one bound to that existing T3 thread, whose own
   * model and mode it then shows.
   */
  private async openSession(sessionId: string, cwd: string, project: T3Project, client: acp.AgentContext, thread?: T3ThreadShell): Promise<SessionState> {
    // Fails now, not at the first prompt, when T3 has no model to start a thread with.
    const { settings, providers } = await this.client.config();
    const defaults = await this.resolveDefaults(project, settings, providers);
    const threadSelection = modelSelectionFrom(thread?.modelSelection);
    const threadMode = typeof thread?.runtimeMode === "string" && RUNTIME_MODES.has(thread.runtimeMode) ? thread.runtimeMode : undefined;
    const current =
      thread === undefined
        ? defaults
        : { selection: threadSelection ?? defaults.selection, runtimeMode: threadMode ?? defaults.runtimeMode };
    const session = createSessionState(sessionId, cwd, project, client, current, providers);
    session.folder = thread === undefined ? await threadFolder(cwd, project) : (thread.worktreePath ?? project.workspaceRoot);
    session.threadId = thread?.id;
    session.title = thread?.title;
    session.applied = thread === undefined ? undefined : { selection: current.selection, runtimeMode: current.runtimeMode };
    // The editor may have gone away meanwhile.
    if (this.closed) throw new acp.RequestError(-32603, "The adapter is shutting down.");
    // An overlapping load of the same session may have opened it meanwhile; the newest one wins.
    const previous = this.sessions.get(sessionId);
    if (previous !== undefined) this.closeSessionState(previous, "The session was reopened.");
    this.sessions.set(sessionId, session);
    info(`session ${sessionId} uses project "${project.title}" (${project.id})`);
    session.openedAt = performance.now();
    return session;
  }

  /** session/load ("replay": the editor shows the thread's history) and session/resume ("absorb"). */
  private async reopenSession(
    params: acp.LoadSessionRequest | acp.ResumeSessionRequest,
    client: acp.AgentContext,
    history: "replay" | "absorb",
  ): Promise<acp.LoadSessionResponse> {
    try {
      const response = await this.reopen(params, client, history);
      this.announceSession(params.sessionId);
      return response;
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    }
  }

  private async reopen(
    params: acp.LoadSessionRequest | acp.ResumeSessionRequest,
    client: acp.AgentContext,
    history: "replay" | "absorb",
  ): Promise<acp.LoadSessionResponse> {
    const sessionId = params.sessionId;
    const cwd = path.resolve(params.cwd);
    // The editor may reopen a session it already has; the new one replaces it.
    const previous = this.sessions.get(sessionId);
    if (previous !== undefined) this.closeSessionState(previous);
    const { projects, threads } = await this.client.shell();
    const thread = threads.find((candidate) => candidate.id === sessionId);
    if (thread !== undefined && thread.deletedAt != null) {
      throw new acp.RequestError(-32002, "This T3 thread was deleted.");
    }
    if (thread === undefined) {
      // A session the editor saved but never prompted in has no T3 thread yet; it gets one, with
      // this id, on its first prompt.
      const project = await this.projectForCwd(cwd, projects);
      const session = await this.openSession(sessionId, cwd, project, client);
      return { configOptions: this.configOptions(session) };
    }
    const project = projects.find((candidate) => candidate.id === thread.projectId && candidate.deletedAt == null);
    if (project === undefined) throw new acp.RequestError(-32002, "The T3 project of this thread no longer exists.");
    const session = await this.openSession(sessionId, cwd, project, client, thread);
    session.history = history;
    let markReady: () => void = () => {};
    session.ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    try {
      const response = await this.loadHistory(session, thread, history);
      // Editors take a subagent's state during a load as history; send what is current after the response.
      if (history === "replay" && session.children.size > 0) {
        setTimeout(() => this.resendChildStates(session), 0);
      }
      return response;
    } finally {
      markReady();
    }
  }

  /** Watches the reopened thread and returns once its history reached the editor (or was absorbed). */
  private async loadHistory(session: SessionState, thread: T3ThreadShell, history: "replay" | "absorb"): Promise<acp.LoadSessionResponse> {
    const sessionId = session.sessionId;
    info(`session ${sessionId} reopens T3 thread ${thread.id} (${history === "replay" ? "with history" : "without history"})`);
    void this.watch(session);
    const loaded = await this.waitForSnapshot(session, 30_000);
    if (session.closed) throw new acp.RequestError(-32603, "The session was closed or reopened while loading.");
    if (!loaded) {
      this.closeSessionState(session);
      throw new acp.RequestError(-32603, "T3 did not send this thread's history in time.");
    }
    for (const view of session.historyViews.splice(0)) {
      while (view.fetches.size > 0) await Promise.allSettled([...view.fetches]);
    }
    await session.notifications;
    await this.childrenLoaded(session, performance.now() + CHILD_LOAD_TIMEOUT_MS);
    // Children's prompts add links to this session's messages while loading.
    await session.notifications;
    if (session.closed) throw new acp.RequestError(-32603, "The session was closed or reopened while loading.");
    return { configOptions: this.configOptions(session) };
  }

  /** Waits until the subagents a reopened thread announced have sent their own history, nested ones too. */
  private async childrenLoaded(session: SessionState, deadline: number): Promise<void> {
    for (const child of [...session.children.values()]) {
      if (child.closed) continue;
      const left = deadline - performance.now();
      if (left <= 0 || !(await this.waitForSnapshot(child, left))) {
        warn(`subagent thread ${child.threadId} did not send its history in time`);
        continue;
      }
      for (const view of child.historyViews.splice(0)) {
        while (view.fetches.size > 0) await Promise.allSettled([...view.fetches]);
      }
      await child.notifications;
      await this.childrenLoaded(child, deadline);
      await child.notifications;
    }
  }

  /** Later pages of one listing reuse its first page's snapshot instead of fetching T3's whole list again. */
  private async shellForList(paging: boolean): Promise<T3Shell> {
    const cached = this.listShell;
    if (paging && cached !== undefined && performance.now() - cached.at < LIST_SNAPSHOT_REUSE_MS) return cached.shell;
    const shell = await this.client.shell();
    this.listShell = { shell, at: performance.now() };
    return shell;
  }

  private async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
    try {
      const { projects, threads } = await this.shellForList(params.cursor != null);
      const projectsById = new Map(projects.filter((project) => project.deletedAt == null).map((project) => [project.id, project]));
      let only: T3Project | undefined;
      if (params.cwd != null) {
        only = await this.findProject(path.resolve(params.cwd), [...projectsById.values()]);
        if (only === undefined) return { sessions: [] };
      }
      const listed = threads
        .filter(
          (thread) =>
            thread.deletedAt == null &&
            thread.archivedAt == null &&
            isListedThread(thread) &&
            projectsById.has(thread.projectId) &&
            (only === undefined || thread.projectId === only.id),
        )
        .sort((left, right) => threadActivity(right).localeCompare(threadActivity(left)));
      if (params.cursor != null && !/^\d+$/.test(params.cursor)) throw new acp.RequestError(-32602, `Bad cursor ${params.cursor}.`);
      const start = params.cursor == null ? 0 : Number(params.cursor);
      if (!Number.isSafeInteger(start)) throw new acp.RequestError(-32602, `Bad cursor ${params.cursor}.`);
      const page = listed.slice(start, start + LIST_PAGE_SIZE);
      const next = start + page.length;
      return {
        sessions: page.map((thread) => {
          const activity = threadActivity(thread);
          return {
            sessionId: thread.id,
            // Listed under the folder asked about, so the editor files it with that workspace.
            cwd: params.cwd ?? thread.worktreePath ?? projectsById.get(thread.projectId)?.workspaceRoot ?? "",
            title: thread.title,
            ...(activity === "" ? {} : { updatedAt: activity }),
          };
        }),
        ...(next < listed.length ? { nextCursor: String(next) } : {}),
      };
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    }
  }

  /**
   * The editor renamed the session. T3 gets the same rename its own UI makes, so it keeps the name
   * instead of generating one. Before the first prompt there is no thread yet; it is created with it.
   */
  private setTitle(params: acpUnstable.SetSessionTitleRequest): Promise<acpUnstable.SetSessionTitleResponse> {
    const title = params.title.replace(/\s+/gu, " ").trim();
    if (title === "") return Promise.reject(new acp.RequestError(-32602, "The title is empty."));
    const session = this.sessions.get(params.sessionId);
    if (session === undefined) return this.setListedThreadTitle(params.sessionId, title);
    if (session.subagent !== undefined) {
      return Promise.reject(new acp.RequestError(-32602, "A T3 subagent is named by its parent's card."));
    }
    // One rename at a time, so T3 ends on the last one the editor sent.
    const result = session.titleQueue.then(() => this.applyTitle(session, title));
    session.titleQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async applyTitle(session: SessionState, title: string): Promise<acpUnstable.SetSessionTitleResponse> {
    if (session.threadId === undefined && session.creatingThread !== undefined) {
      // The thread is being created under the old name; rename it once it exists.
      await session.creatingThread.catch(() => undefined);
    }
    if (session.closed) throw new acp.RequestError(-32002, `Unknown session ${session.sessionId}.`);
    if (session.threadId === undefined) {
      session.title = title;
      session.titleRenamed = true;
      return { title };
    }
    const previous = session.title;
    // Set before T3 is asked: its echo can arrive before the command's reply.
    session.title = title;
    // T3 may not announce a rename to the title the thread already has, so none is awaited then.
    const awaited = title !== previous;
    const seenBefore = session.titleSeenWhileAwaiting;
    if (awaited) {
      session.awaitedTitles.push(title);
      // Whatever T3 said before this rename is older than it.
      session.titleSeenWhileAwaiting = undefined;
      // The wait restarts once T3 has the rename, so an earlier one's timer can't cut it short.
      if (session.titleSettle !== undefined) clearTimeout(session.titleSettle);
      session.titleSettle = undefined;
    }
    try {
      await this.client.setThreadTitle(session.threadId, title);
    } catch (error) {
      if (awaited) {
        const index = session.awaitedTitles.lastIndexOf(title);
        if (index >= 0) session.awaitedTitles.splice(index, 1);
      }
      if (session.title === title) session.title = previous;
      if (session.awaitedTitles.length === 0) {
        // Nothing left to wait for: what T3 said meanwhile is current again.
        if (session.titleSettle !== undefined) clearTimeout(session.titleSettle);
        session.titleSettle = undefined;
        const latest = session.titleSeenWhileAwaiting;
        session.titleSeenWhileAwaiting = undefined;
        if (latest !== undefined && !session.closed) this.trackTitle(session, latest);
      } else if (awaited && !session.closed) {
        // Earlier renames still wait; what T3 said before this one is theirs again.
        session.titleSeenWhileAwaiting ??= seenBefore;
        this.armTitleSettle(session);
      }
      throw new acp.RequestError(-32603, `T3 didn't rename the thread: ${describeError(error)}`);
    }
    if (awaited && session.awaitedTitles.length > 0 && !session.closed) this.armTitleSettle(session);
    return { title };
  }

  /**
   * An echo that never matches (T3 stored the title differently, a reconnect skipped the event)
   * must not hide T3's titles for good: after a while the wait ends and T3's latest title wins.
   */
  private armTitleSettle(session: SessionState): void {
    if (session.titleSettle !== undefined) clearTimeout(session.titleSettle);
    session.titleSettle = setTimeout(() => {
      session.titleSettle = undefined;
      if (session.closed) return;
      session.awaitedTitles = [];
      const latest = session.titleSeenWhileAwaiting;
      session.titleSeenWhileAwaiting = undefined;
      if (latest !== undefined) this.trackTitle(session, latest);
    }, this.titleSettleMs);
    session.titleSettle.unref?.();
  }

  /** A session the editor lists but hasn't opened: rename its T3 thread directly. */
  private async setListedThreadTitle(sessionId: string, title: string): Promise<acpUnstable.SetSessionTitleResponse> {
    const { projects, threads } = await this.client.shell();
    const thread = threads.find((candidate) => candidate.id === sessionId);
    const listed =
      thread !== undefined &&
      thread.deletedAt == null &&
      thread.archivedAt == null &&
      isListedThread(thread) &&
      projects.some((project) => project.id === thread.projectId && project.deletedAt == null);
    if (!listed) {
      throw new acp.RequestError(-32002, `Unknown session ${sessionId}.`);
    }
    try {
      await this.client.setThreadTitle(sessionId, title);
    } catch (error) {
      throw new acp.RequestError(-32603, `T3 didn't rename the thread: ${describeError(error)}`);
    }
    return { title };
  }

  /** The editor no longer shows the session; a run it started keeps going in T3. */
  private closeSession(params: acp.CloseSessionRequest): acp.CloseSessionResponse {
    const session = this.sessions.get(params.sessionId);
    if (session !== undefined) this.closeSessionState(session);
    return {};
  }

  private closeSessionState(session: SessionState, reason = "The session was closed."): void {
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
    session.closed = true;
    session.closing.abort();
    if (session.commandsRetry !== undefined) clearTimeout(session.commandsRetry);
    if (session.titleSettle !== undefined) clearTimeout(session.titleSettle);
    session.titleSettle = undefined;
    session.commandsRetry = undefined;
    session.stream?.interrupt();
    session.stream = undefined;
    this.withdrawApprovals(session);
    if (session.lostTimer !== undefined) clearTimeout(session.lostTimer);
    if (session.rollbackTimer !== undefined) clearTimeout(session.rollbackTimer);
    session.rollbackTimer = undefined;
    if (session.retryTimer !== undefined) clearTimeout(session.retryTimer);
    // A prompt still waiting ends now rather than never.
    const active = session.active;
    if (active !== undefined) this.failIfOpen(session, active, reason);
    for (const waiter of session.snapshotWaiters.splice(0)) waiter();
    if (session.dormantTimer !== undefined) clearTimeout(session.dormantTimer);
    session.dormantTimer = undefined;
    // The editor leaves a parent's children to the agent, which ends them with their parent.
    for (const child of session.children.values()) this.closeSessionState(child, reason);
  }

  /** The project's default model and approval mode, the way T3 picks them for a new thread. */
  private async resolveDefaults(
    project: T3Project,
    settings: T3Settings,
    providers: T3Provider[],
  ): Promise<{ selection: ModelSelection; runtimeMode: string }> {
    const overrides = projectOverrides(project, settings);
    const selection = await this.resolveModelSelection(overrides, settings);
    const mode = [overrides.defaultRuntimeMode, settings.defaultRuntimeMode]
      .find((candidate): candidate is string => typeof candidate === "string" && RUNTIME_MODES.has(candidate)) ?? "full-access";
    return { selection, runtimeMode: normalizeMode(providers, selection, mode) };
  }

  private configOptions(session: SessionState): acp.SessionConfigOption[] {
    // Every menu change passes here, so the `/` menu follows the model's provider.
    this.syncCommands(session);
    return buildConfigOptions(session.providers, session.selection, session.runtimeMode);
  }

  private setConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session === undefined) return Promise.reject(new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`));
    if (session.subagent !== undefined) return Promise.reject(new acp.RequestError(-32602, "A T3 subagent's settings come from its parent."));
    const result = session.configQueue.then(() => this.applyConfigOption(session, params));
    session.configQueue = result.catch(() => undefined);
    return result;
  }

  private async applyConfigOption(session: SessionState, params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    // A change queued behind another can outlive its session.
    if (session.closed) throw new acp.RequestError(-32602, `Unknown session ${session.sessionId}.`);
    const untouched = !session.configChosen && session.threadId === undefined && session.creatingThread === undefined;
    if (untouched && performance.now() - session.openedAt < this.ignoreReplayedChoicesMs) {
      // Too soon for a person to have opened a menu, and nothing was sent yet: the editor is
      // replaying saved choices.
      debug(`ignored replayed choice ${params.configId}=${String(params.value)}`);
      return { configOptions: this.configOptions(session) };
    }
    if (typeof params.value !== "string") throw new acp.RequestError(-32602, `${params.configId} takes a choice, not a switch.`);
    let selection = session.selection;
    // A mode the editor asked for, or undefined to keep the thread's mode (made valid for the model).
    let requestedMode: string | undefined;
    if (params.configId === MODEL_CONFIG_ID) {
      const next = withModel(session.providers, selection, params.value);
      if (next === undefined) throw new acp.RequestError(-32602, `T3 has no usable model ${params.value}.`);
      selection = next;
    } else if (params.configId === EFFORT_CONFIG_ID) {
      const next = withEffort(session.providers, selection, params.value);
      if (next === undefined) throw new acp.RequestError(-32602, `This model has no reasoning level ${params.value}.`);
      selection = next;
    } else if (params.configId === MODE_CONFIG_ID) {
      if (!RUNTIME_MODES.has(params.value)) throw new acp.RequestError(-32602, `Unknown approval mode ${params.value}.`);
      requestedMode = params.value;
    } else {
      throw new acp.RequestError(-32602, `Unknown option ${params.configId}.`);
    }
    session.configChosen = true;
    // Before the thread exists the choice is just remembered; a thread being created may already have
    // read the old one, so the difference is sent once it exists.
    session.selection = selection;
    session.runtimeMode = normalizeMode(session.providers, selection, requestedMode ?? session.runtimeMode);
    session.applyingConfig = true;
    try {
      if (session.creatingThread !== undefined) await session.creatingThread.catch(() => undefined);
      if (session.closed) throw new acp.RequestError(-32602, `Unknown session ${session.sessionId}.`);
      await this.applyToThread(session, selection, requestedMode);
    } catch (error) {
      // The editor still shows its menus from before this request, which may differ from the
      // optimistic state here, so it is always told what the thread really runs with, then the error.
      // Settings events from T3 during the wait below update the menus themselves.
      session.applyingConfig = false;
      this.showApplied(session, "always");
      await session.notifications;
      throw new acp.RequestError(-32603, `T3 did not accept the change: ${describeError(error)}`);
    } finally {
      session.applyingConfig = false;
    }
    this.showApplied(session, "never");
    return { configOptions: this.configOptions(session) };
  }

  /** Sends what differs from the thread's known state; each accepted command updates that state. */
  private async applyToThread(session: SessionState, selection: ModelSelection, requestedMode: string | undefined): Promise<void> {
    const threadId = session.threadId;
    const applied = session.applied;
    if (threadId === undefined || applied === undefined) return;
    if (!sameSelection(applied.selection, selection)) {
      await this.client.setThreadModel(threadId, selection);
      applied.selection = selection;
    }
    // Decided after the model change, from the thread's mode as T3 now reports it, so a mode
    // changed in T3 meanwhile is kept unless the editor asked for one or the model cannot run it.
    const mode = normalizeMode(session.providers, applied.selection, requestedMode ?? applied.runtimeMode);
    if (applied.runtimeMode !== mode) {
      await this.client.setThreadRuntimeMode(threadId, mode);
      applied.runtimeMode = mode;
    }
  }

  /**
   * Keeps the editor's `/` menu on the session's provider and folder. Each provider change starts a
   * new generation; results, retries and deliveries from an older one are ignored. Complete lists
   * are cached for a few minutes; one T3 is still building is fetched again shortly, and a failed
   * fetch clears the menu and is retried on the next menu change.
   */
  private syncCommands(session: SessionState): void {
    if (session.closed || session.subagent !== undefined) return;
    const instanceId = session.selection.instanceId;
    const cwd = session.folder;
    const key = `${instanceId}\0${cwd}`;
    if (key === session.commandsKey) return;
    session.commandsKey = key;
    session.commandsGeneration += 1;
    if (session.commandsRetry !== undefined) clearTimeout(session.commandsRetry);
    session.commandsRetry = undefined;
    // Until the new list arrives, nothing is rewritten as another provider's skill.
    session.commands = EMPTY_CATALOG;
    this.fetchCommands(session, key, instanceId, cwd, session.commandsGeneration, 0);
  }

  private fetchCommands(session: SessionState, key: string, instanceId: string, cwd: string, generation: number, attempt: number): void {
    const current = () => !session.closed && session.commandsGeneration === generation;
    let cached = this.catalogs.get(key);
    if (attempt > 0 || cached === undefined || performance.now() - cached.at > CATALOG_TTL_MS) {
      const entry = { at: performance.now(), fetch: this.client.providerCatalog(instanceId, cwd) };
      this.catalogs.set(key, entry);
      // Only a complete list is kept; a failed, missing or still-building one is fetched afresh next time.
      const drop = () => {
        if (this.catalogs.get(key) === entry) this.catalogs.delete(key);
      };
      entry.fetch.then((provider) => {
        if (provider === undefined || catalogPending(provider, cwd)) drop();
      }, drop);
      cached = entry;
    }
    cached.fetch.then(
      (provider) => {
        if (!current()) return;
        if (provider !== undefined && catalogPending(provider, cwd) && attempt < CATALOG_PENDING_RETRIES) {
          session.commandsRetry = setTimeout(() => {
            session.commandsRetry = undefined;
            if (current()) this.fetchCommands(session, key, instanceId, cwd, generation, attempt + 1);
          }, CATALOG_PENDING_RETRY_MS);
          session.commandsRetry.unref();
        }
        session.commands = commandCatalog(provider, cwd);
        this.deliverCommands(session);
      },
      (error: unknown) => {
        debug(`could not list T3's commands for ${instanceId}: ${describeError(error)}`);
        if (!current()) return;
        // The menu must not keep the previous provider's commands; a later menu change tries again.
        session.commands = EMPTY_CATALOG;
        session.commandsKey = undefined;
        this.deliverCommands(session);
      },
    );
  }

  /** Tells the editor the `/` menu when it differs from what it has, once the session is announced. */
  private deliverCommands(session: SessionState): void {
    if (!session.announced || session.closed) return;
    const own = session.subagent === undefined ? [UNDO_EDITS_COMMAND] : [];
    const commands = [...own, ...session.commands.commands.filter((command) => !own.some((mine) => mine.name === command.name))];
    if (sameCommands(session.sentCommands, commands)) return;
    session.sentCommands = commands;
    this.notifyUpdate(session, { sessionUpdate: "available_commands_update", availableCommands: commands });
  }

  /** After session/new, load or resume has answered: updates that must follow the response may go now. */
  private announceSession(sessionId: string): void {
    // Taken now: an overlapping reopen may replace the session before the timer runs.
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    setTimeout(() => {
      if (session.closed || session.announced) return;
      session.announced = true;
      this.deliverCommands(session);
    }, 0).unref();
  }

  /** Makes the menus match the thread's known state, telling the editor when they change (or always). */
  private showApplied(session: SessionState, notify: "changed" | "always" | "never" = "changed"): void {
    const applied = session.applied;
    if (applied === undefined) return;
    const changed = !sameSelection(applied.selection, session.selection) || applied.runtimeMode !== session.runtimeMode;
    session.selection = applied.selection;
    session.runtimeMode = applied.runtimeMode;
    if (notify === "always" || (notify === "changed" && changed)) {
      this.notifyUpdate(session, { sessionUpdate: "config_option_update", configOptions: this.configOptions(session) });
    }
  }

  /** Keeps the editor's menus in step when the thread's model or mode changes in T3 itself. */
  private trackThreadSettings(session: SessionState, event: Record<string, unknown>): void {
    const type = event.type;
    this.trackTitle(session, event.payload);
    if (type !== "thread.model-selection-updated" && type !== "thread.runtime-mode-updated" && type !== "thread.provider-switched") return;
    this.syncThreadSettings(session, event.payload);
  }

  /**
   * T3 names threads after their first prompt; the editor's session list follows. With `announce`
   * false (a loaded session's snapshot, whose history already carries its title) it is only noted.
   */
  private trackTitle(session: SessionState, thread: unknown, announce = true): void {
    if (!isObject(thread) || thread.id !== session.threadId) return;
    if (typeof thread.title !== "string" || thread.title.trim() === "") return;
    if (session.awaitedTitles.length > 0) {
      const echoed = session.awaitedTitles.indexOf(thread.title);
      if (echoed >= 0) {
        // An echo also settles the renames sent before it, and makes titles seen earlier stale.
        session.awaitedTitles.splice(0, echoed + 1);
        session.titleSeenWhileAwaiting = undefined;
        if (session.awaitedTitles.length === 0 && session.titleSettle !== undefined) {
          clearTimeout(session.titleSettle);
          session.titleSettle = undefined;
        }
      } else {
        session.titleSeenWhileAwaiting = thread;
      }
      return;
    }
    if (thread.title === session.title) return;
    session.title = thread.title;
    if (!announce) return;
    this.notifyUpdate(session, {
      sessionUpdate: "session_info_update",
      title: thread.title,
      ...(typeof thread.updatedAt === "string" ? { updatedAt: thread.updatedAt } : {}),
    });
  }

  /** Adopts the thread's model and mode as T3 reports them (an event's thread, or a snapshot's). */
  private syncThreadSettings(session: SessionState, thread: unknown): void {
    if (!isObject(thread) || session.applied === undefined) return;
    const selection = modelSelectionFrom(thread.modelSelection);
    if (selection !== undefined) session.applied.selection = selection;
    if (typeof thread.runtimeMode === "string" && RUNTIME_MODES.has(thread.runtimeMode)) session.applied.runtimeMode = thread.runtimeMode;
    // A change being applied settles the menus itself; intermediate states would only flicker.
    if (session.applyingConfig) return;
    this.showApplied(session);
  }

  /** Creates the session's T3 thread with the project's current defaults and starts watching it. */
  private ensureThread(session: SessionState): Promise<string> {
    if (session.threadId !== undefined) return Promise.resolve(session.threadId);
    session.creatingThread ??= this.createThreadFor(session).finally(() => {
      session.creatingThread = undefined;
    });
    return session.creatingThread;
  }

  private async createThreadFor(session: SessionState): Promise<string> {
    if (!session.configChosen) {
      // Nothing picked in the editor: follow T3's defaults as they are now, not when the panel opened.
      const { settings, providers } = await this.client.config();
      const defaults = await this.resolveDefaults(session.project, settings, providers);
      session.providers = providers;
      if (
        !session.configChosen &&
        (JSON.stringify(defaults.selection) !== JSON.stringify(session.selection) || defaults.runtimeMode !== session.runtimeMode)
      ) {
        session.selection = defaults.selection;
        session.runtimeMode = defaults.runtimeMode;
        this.notifyUpdate(session, { sessionUpdate: "config_option_update", configOptions: this.configOptions(session) });
      }
    }
    const created = { selection: session.selection, runtimeMode: session.runtimeMode };
    // Without a name from the editor, a placeholder until T3 names the thread after the first prompt; never sent to the editor.
    const renamed = session.titleRenamed && session.title !== undefined;
    const title = renamed ? session.title! : path.basename(session.cwd) || "ACP session";
    session.title = title;
    const threadId = await this.client.createThread({
      threadId: session.sessionId,
      projectId: session.project.id,
      title,
      ...(renamed ? { titleRenamed: true } : {}),
      modelSelection: created.selection,
      runtimeMode: created.runtimeMode,
      interactionMode: "default",
      ...(session.folder === session.project.workspaceRoot ? {} : { worktreePath: session.folder }),
    });
    // The editor may have gone away while the thread was being created.
    if (this.closed || session.closed) throw new acp.RequestError(-32603, "The adapter is shutting down.");
    session.threadId = threadId;
    session.applied = created;
    info(`session ${session.sessionId} created T3 thread ${threadId}`);
    void this.watch(session);
    return threadId;
  }

  private async resolveModelSelection(
    overrides: ProjectOverrides,
    settings: T3Settings,
  ): Promise<ModelSelection> {
    const provider = this.options.provider;
    const model = this.options.model;
    if (provider !== undefined || model !== undefined) {
      if (provider === undefined || model === undefined) {
        throw new acp.RequestError(-32602, "Pass both --provider and --model to override the T3 model.");
      }
      return { instanceId: provider, model };
    }
    const candidates = [overrides.defaultModelSelection, settings.defaultModelSelection, settings.fallbackModelSelection];
    for (const candidate of candidates) {
      const selection = modelSelectionFrom(candidate);
      if (selection !== undefined) return selection;
    }
    throw new acp.RequestError(
      -32602,
      "T3 has no default model for this project. Start a thread in T3 Code once to choose one, or run t3-acp-adapter with --provider and --model.",
    );
  }

  /** Keeps one thread subscription open for the session's lifetime, resubscribing after a lost connection. */
  private async watch(session: SessionState): Promise<void> {
    if (session.closed || session.dormant || session.threadId === undefined) return;
    // A newer watch replaces a pending retry and any subscription still being opened.
    const generation = ++session.watchGeneration;
    if (session.retryTimer !== undefined) clearTimeout(session.retryTimer);
    session.retryTimer = undefined;
    try {
      const stream = await this.client.subscribeThread(session.threadId, (values) => {
        if (generation === session.watchGeneration) this.handleValues(session, values);
      });
      if (session.closed || session.dormant || generation !== session.watchGeneration) {
        stream.interrupt();
        return;
      }
      session.stream?.interrupt();
      session.stream = stream;
      void stream.done.then(
        () => this.watchEnded(session, stream, undefined),
        (error: unknown) => this.watchEnded(session, stream, error),
      );
    } catch (error) {
      if (generation === session.watchGeneration) this.watchEnded(session, undefined, error);
    }
  }

  private watchEnded(session: SessionState, stream: RpcStream | undefined, error: unknown): void {
    if (stream !== undefined && session.stream !== stream) return;
    session.stream = undefined;
    if (session.closed || session.dormant) return;
    debug(`thread subscription ended${error === undefined ? "" : `: ${describeError(error)}`}`);
    if (!session.connectionLost) {
      session.connectionLost = true;
      warn(`lost the connection to T3; reconnecting`);
      this.armLostTimer(session);
    }
    const delay = session.retryDelayMs;
    session.retryDelayMs = Math.min(session.retryDelayMs * 2, MAX_RETRY_DELAY_MS);
    const timer = setTimeout(() => {
      session.retryTimer = undefined;
      void this.watch(session);
    }, delay);
    timer.unref();
    session.retryTimer = timer;
  }

  /** A prompt survives a short outage (its run keeps going in T3, and Stop still works once back). */
  private armLostTimer(session: SessionState): void {
    if (session.lostTimer !== undefined || session.active === undefined) return;
    const timer = setTimeout(() => {
      session.lostTimer = undefined;
      const active = session.active;
      if (active === undefined || !session.connectionLost) return;
      this.failIfOpen(
        session,
        active,
        `Lost the connection to T3 and could not reconnect within ${Math.round(this.reconnectGraceMs / 1000)} seconds. The run may still be going in T3.`,
      );
    }, this.reconnectGraceMs);
    timer.unref();
    session.lostTimer = timer;
  }

  /** True once a snapshot arrived; false after the timeout or when the session closed. */
  private waitForSnapshot(session: SessionState, timeoutMs: number): Promise<boolean> {
    if (session.snapshotSeen) return Promise.resolve(true);
    if (session.closed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      session.snapshotWaiters.push(() => {
        clearTimeout(timer);
        resolve(session.snapshotSeen);
      });
    });
  }

  /**
   * Notices go into the chat as one update, before anything else for this prompt, then count as shown.
   */
  private async sendNotices(session: SessionState): Promise<void> {
    if (session.muted || session.closed) return;
    // Taken at once, so a prompt in another session meanwhile doesn't send them too.
    const notices = this.notices.take();
    if (notices.length === 0) return;
    this.notifyUpdate(session, {
      sessionUpdate: "agent_message_chunk",
      // The blank line keeps the reply that follows from running into the notice.
      content: { type: "text", text: `${notices.map((notice) => `⚠️ ${notice.message}`).join("\n\n")}\n\n` },
    });
    await session.notifications;
    if (session.closed) {
      // The update may never have gone out; another session can show them.
      this.notices.putBack(notices);
      return;
    }
    await this.notices.markSent(notices);
  }

  private async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session === undefined) {
      throw new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`);
    }
    if (session.subagent !== undefined) {
      throw new acp.RequestError(-32602, "This is a T3 subagent; its parent agent gives it work. Message it in T3 instead.");
    }
    if (session.active !== undefined) {
      throw new acp.RequestError(-32603, "A T3 run is already active in this session.");
    }
    if (session.rewinding) throw new acp.RequestError(-32603, "The thread is being rewound; send the message once that finishes.");
    const typed = promptFromBlocks(params.prompt, readSavedFile);
    if (UNDO_EDITS_PATTERN.test(typed) && params.prompt.every((block) => block.type !== "image")) return this.undoLastEdits(session);
    const text = withSkillMention(typed, session.commands);
    let images: ImageUpload[];
    try {
      images = imagesFromBlocks(params.prompt);
    } catch (error) {
      if (error instanceof PromptImageError) throw new acp.RequestError(-32602, error.message);
      throw error;
    }
    if (text.trim().length === 0 && images.length === 0) {
      throw new acp.RequestError(-32602, "The prompt contains no text.");
    }

    // A prompt sent while the session is still being reopened goes after its history.
    await session.ready;
    if (session.closed) throw new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`);
    if (session.active !== undefined) {
      throw new acp.RequestError(-32603, "A T3 run is already active in this session.");
    }
    if (session.rewinding) throw new acp.RequestError(-32603, "The thread is being rewound; send the message once that finishes.");
    const active = createTurnView(randomUUID());
    session.active = active;
    session.ownMessageIds.add(active.messageId);
    if (session.connectionLost) this.armLostTimer(session);

    let rejected: ClaimedRejected | undefined;
    let dispatchedQueued: boolean | undefined;
    try {
      // Only once the prompt is accepted and any reopened history has been replayed.
      await this.sendNotices(session);
      const threadId = await Promise.race([this.ensureThread(session), active.outcomePromise.then(() => undefined)]);
      if (threadId !== undefined) await Promise.race([this.waitForSnapshot(session, 10_000), active.outcomePromise]);
      // Edits the user took back outside T3 since the last message go along with this one.
      if (threadId !== undefined) {
        // Lathe's review notifications that arrived before this message go with it.
        await this.reviewNotes;
        rejected = await claimRejected(threadId).catch((error: unknown) => {
          warn(`can't read the rejected edits to tell T3 about: ${describeError(error)}`);
          return undefined;
        });
      }
      if (active.cancelRequested && active.outcome === undefined) {
        this.finish(session, active, "cancelled");
      }
      if (active.outcome === undefined) {
        const queue = [...session.runs.values()].some((status) => isActiveRunStatus(status));
        // Opened before dispatching: the editor already shows this prompt as its newest entry, so the
        // earlier run's text must go into the card from now on, not after the dispatch round trip.
        if (queue) {
          for (const [runId, status] of session.runs) if (isActiveRunStatus(status)) active.waitedRunIds.add(runId);
          this.openQueuedCard(session, active);
        }
        // Set before awaiting, so a cancel during the dispatch call arms the stop fallback.
        active.dispatched = true;
        const context = rejectedContext(rejected?.notes ?? [], (filePath) => this.shownPath(session, filePath));
        await this.client.dispatchMessage(threadOf(session), text, {
          messageId: active.messageId,
          queue,
          images,
          ...(context !== undefined ? { context } : {}),
        });
        dispatchedQueued = queue;
        // A queued message can still be cancelled before T3 runs it; its notes wait until it starts.
        if (!queue) await rejected?.commit();
        debug(`dispatched ${active.messageId} (${queue ? "queued" : "starting"})${context !== undefined ? ` with ${context.records.length} rejected edits` : ""}`);
      }
      const outcome = await active.outcomePromise;
      while (active.fetches.size > 0) await Promise.allSettled([...active.fetches]);
      await session.notifications;
      if (outcome === "failed") {
        throw new acp.RequestError(-32603, active.failureMessage ?? "The T3 run failed.");
      }
      if (outcome === "cancelled") return { stopReason: "cancelled" };
      return { stopReason: "end_turn" };
    } catch (error) {
      // Mark the waiting card failed before the editor gets the error, as the normal failure path does.
      // The outcome is set first so events arriving during the flush are mirrored, not buffered and lost.
      if (active.outcome === undefined) active.outcome = "failed";
      this.closeQueuedCard(session, active, "failed");
      await session.notifications;
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    } finally {
      // A prompt that ended by throwing (e.g. the dispatch failed) must stop any cancel retries too.
      if (active.outcome === undefined) active.outcome = "failed";
      this.closeQueuedCard(session, active, "failed");
      if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
      if (session.lostTimer !== undefined) clearTimeout(session.lostTimer);
      session.lostTimer = undefined;
      // Notes reached the agent once its run started; otherwise they go with the next message. Settled
      // before the session takes another prompt, so that one finds the notes put back.
      if (rejected !== undefined) {
        const reached = dispatchedQueued === false || (dispatchedQueued === true && active.started);
        await (reached ? rejected.commit() : rejected.release()).catch((error: unknown) =>
          warn(`can't settle the rejected edits sent to T3: ${describeError(error)}`),
        );
      }
      session.active = undefined;
    }
  }

  /**
   * `/undo-edits`: takes back the file edits of the newest turn that has some not yet undone, putting
   * back only the lines the agent changed. Answers in the chat; T3 never sees the command.
   */
  private async undoLastEdits(session: SessionState): Promise<acp.PromptResponse> {
    const say = async (text: string) => {
      this.notifyUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      await session.notifications;
      return { stopReason: "end_turn" as const };
    };
    await session.ready;
    if (session.closed) throw new acp.RequestError(-32602, `Unknown session ${session.sessionId}.`);
    if (session.threadId === undefined) return say("Nothing to undo: T3 hasn't edited any files in this thread yet.");
    if (session.active !== undefined || [...session.runs.values()].some((status) => isActiveRunStatus(status))) {
      return say("T3 is still working in this thread. Wait for it to finish, or stop it, then run /undo-edits again.");
    }
    if (session.rewinding) throw new acp.RequestError(-32603, "The thread is being rewound; try again once that finishes.");
    session.rewinding = true;
    try {
      const threadId = session.threadId;
      const projection = await this.client.threadProjection(threadId, ["runs", "messages", "turnItems"]);
      this.ensureOpen(session);
      const allRuns = (isObject(projection) && Array.isArray(projection.runs) ? projection.runs : []).filter(
        (run): run is Record<string, unknown> => isObject(run) && typeof run.id === "string" && typeof run.ordinal === "number",
      );
      if (allRuns.some((run) => isActiveRunStatus(run.status))) {
        return say("T3 is still working in this thread. Wait for it to finish, or stop it, then run /undo-edits again.");
      }
      const runs = allRuns
        .filter((run) => run.status !== "rolled_back")
        .sort((left, right) => (right.ordinal as number) - (left.ordinal as number));
      const items = isObject(projection) && Array.isArray(projection.turnItems) ? (projection.turnItems as T3TurnItem[]) : [];
      const run = runs.find((candidate) =>
        items.some(
          (item) =>
            item.type === "file_change" && item.status === "completed" && item.runId === candidate.id,
        ) && !session.undoneRuns.has(candidate.id as string),
      );
      if (run === undefined) return say("Nothing to undo: T3 made no file edits in this thread that haven't been undone already.");
      const found = await this.agentEditsOf(session, new Set([run.id as string]), session.undoneEdits);
      this.ensureOpen(session);
      const outcomes = await undoEdits(found.edits);
      session.undoneRuns.add(run.id as string);
      // Only edits actually taken back count as undone: a later revert still reports, and stops at, the rest.
      const undone = new Set(outcomes.filter((outcome) => outcome.status === "success").map((outcome) => outcome.path));
      for (const { key, path: filePath } of found.keys) if (undone.has(filePath)) session.undoneEdits.add(key);
      // T3 still thinks these edits are there; tell it with the next message. A file that already had
      // the earlier text (say, rejected in the editor first) was told about then, or never changed.
      const changed = new Set(
        outcomes.filter((outcome) => outcome.status === "success" && outcome.changed !== false).map((outcome) => outcome.path),
      );
      await recordRejected(
        found.edits
          .filter((edit) => changed.has(edit.path))
          .map((edit) => ({ threadId, path: edit.path, oldText: edit.oldText, newText: edit.newText, source: "undo-edits" as const })),
      ).catch((error: unknown) => warn(`can't record the undone edits for T3: ${describeError(error)}`));
      if (outcomes.length === 0 && found.unknown.length === 0) {
        return say("Couldn't undo T3's file edits from that turn: T3 didn't record which files they were in. Run /undo-edits again to undo the turn before.");
      }
      const messages = isObject(projection) && Array.isArray(projection.messages) ? projection.messages : [];
      const message = messages.find((candidate) => isObject(candidate) && candidate.id === run.userMessageId);
      const asked = isObject(message) && typeof message.text === "string" ? shortened(firstLine(message.text), 60) : undefined;
      const lines = [
        `${outcomes.some((outcome) => outcome.status === "success") ? "Undid" : "Couldn't undo"} T3's file edits from the turn for ${asked === undefined ? "an earlier message" : `\u201c${asked}\u201d`}:`,
        ...outcomes.map((outcome) =>
          outcome.status === "success"
            ? `- ${this.shownPath(session, outcome.path)}: ${found.created.has(outcome.path) ? "deleted (T3 created it)" : "undone"}`
            : `- ${this.shownPath(session, outcome.path)}: left as it is, because ${outcomeReason(outcome)}`,
        ),
        ...found.unknown.map((filePath) => `- ${this.shownPath(session, filePath)}: left as it is, because T3 didn't keep the text of an edit to it`),
        "",
        "Changes made by commands it ran aren't undone. Run /undo-edits again to undo the turn before.",
      ];
      return say(lines.join("\n"));
    } finally {
      session.rewinding = false;
    }
  }

  private openQueuedCard(session: SessionState, active: TurnView): void {
    if (active.queuedCard !== undefined) return;
    active.queuedCard = "open";
    this.notifyUpdate(session, {
      sessionUpdate: "tool_call",
      toolCallId: `queued:${active.messageId}`,
      title: "Waiting for the current T3 run to finish",
      kind: "other",
      status: "pending",
      // Shown under the editor's "Raw Input" label, which is otherwise empty.
      rawInput: { waitingFor: [...active.waitedRunIds], reason: "T3 runs one prompt at a time in a thread; this one is queued." },
    });
  }

  /**
   * The editor prompt that waited behind a mirrored run. Its card keeps taking that run's text after
   * closing too, since late items would otherwise land in the prompt's own reply.
   */
  private waitingPrompt(session: SessionState, view: TurnView): TurnView | undefined {
    if (!view.mirrored || view.runId === undefined) return undefined;
    const active = session.active;
    if (active === undefined || active.queuedCard === undefined) return undefined;
    return active.waitedRunIds.has(view.runId) ? active : undefined;
  }

  private appendToQueuedCard(session: SessionState, active: TurnView, key: string, delta: string): void {
    if (active.queuedTextKey !== undefined && active.queuedTextKey !== key) active.queuedText += "\n\n";
    active.queuedTextKey = key;
    active.queuedText += delta;
    this.notifyUpdate(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: `queued:${active.messageId}`,
      content: [{ type: "content", content: { type: "text", text: active.queuedText } }],
    });
  }

  private closeQueuedCard(session: SessionState, active: TurnView, outcome: RunOutcome | "started"): void {
    if (active.queuedCard !== "open") return;
    active.queuedCard = "closed";
    const title =
      outcome === "cancelled"
        ? "Cancelled while waiting in T3's queue"
        : outcome === "failed"
          ? "Failed while waiting in T3's queue"
          : "Waited for the earlier T3 run to finish";
    this.notifyUpdate(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: `queued:${active.messageId}`,
      status: outcome === "cancelled" || outcome === "failed" ? "failed" : "completed",
      title,
    });
  }

  private handleValues(session: SessionState, values: ReadonlyArray<unknown>): void {
    if (session.closed) return;
    for (const value of values) {
      if (!isObject(value)) continue;
      if (value.kind === "snapshot") {
        this.handleSnapshot(session, value.projection);
        continue;
      }
      if (value.kind === "event" && isObject(value.event)) {
        this.t3Health.eventType(value.event.type);
        if (value.event.type === "runtime-request.updated") this.trackApprovalResolution(session, value.event.payload);
        this.trackRun(session, value.event);
        this.trackThreadSettings(session, value.event);
        const eventRun = eventRunId(value.event);
        if (eventRun !== undefined && session.removedRuns.has(eventRun) && (value.event.type === "turn-item.updated" || value.event.type === "plan.updated")) continue;
        const active = session.active;
        const late = this.isLateChildItem(session, value.event) && eventRunId(value.event) !== active?.runId;
        if (active !== undefined && active.outcome === undefined && !late && !this.belongsToMirror(session, active, value.event)) {
          this.handleEvent(session, active, value.event);
        } else {
          this.mirrorEvent(session, value.event);
        }
        // After the event's own updates, so a run's cursor follows everything the run sent.
        this.afterRunEvent(session, value.event);
        continue;
      }
      if (value.kind === "unknown-event") {
        debug(`ignored unknown T3 thread event ${String(value.eventType)}`);
        this.t3Health.eventType(value.eventType);
        continue;
      }
      if (value.kind !== "synchronized") {
        debug("ignored an unknown T3 thread stream item");
      }
    }
  }

  private handleSnapshot(session: SessionState, projection: unknown): void {
    if (!isObject(projection)) return;
    // Only a snapshot proves the subscription was accepted, so recovery is decided here.
    session.retryDelayMs = 500;
    if (session.connectionLost) {
      session.connectionLost = false;
      if (session.lostTimer !== undefined) clearTimeout(session.lostTimer);
      session.lostTimer = undefined;
      info(`reconnected to T3 thread ${session.threadId}`);
    }
    // A resumed session sends nothing before its response, which already carries the menus.
    if (session.history === "absorb") session.muted = true;
    // After a reconnect, changes made in T3 while cut off arrive only in the snapshot.
    this.syncThreadSettings(session, projection.thread);
    // The folder the thread really runs in, such as a subagent's own worktree; relative tool paths resolve against it.
    if (isObject(projection.thread) && "worktreePath" in projection.thread) {
      const worktreePath = projection.thread.worktreePath;
      session.folder = typeof worktreePath === "string" && worktreePath !== "" ? worktreePath : session.project.workspaceRoot;
    }
    // A subagent's editor thread starts untitled, so its title goes out with its history too.
    this.trackTitle(session, projection.thread, session.history === undefined || session.subagent !== undefined);
    const runs = Array.isArray(projection.runs) ? projection.runs : [];
    const runsBefore = new Set(session.runs.keys());
    session.runs.clear();
    for (const run of runs) {
      if (isObject(run) && typeof run.id === "string" && typeof run.status === "string") {
        this.t3Health.runStatus(run.status);
        session.runs.set(run.id, run.status);
        // After a reconnect, runs that ended while cut off no longer wait on their prompts.
        if (terminalOutcome(run.status) !== undefined) this.settleRunApprovals(session, run.id);
      }
    }
    if (Array.isArray(projection.runtimeRequests)) {
      for (const request of projection.runtimeRequests) this.trackApprovalResolution(session, request);
    }
    // Approvals answered while cut off, in runs still going.
    if (Array.isArray(projection.turnItems)) {
      for (const item of projection.turnItems) {
        if (!isObject(item) || (item.type !== "approval_request" && item.type !== "user_input_request") || typeof item.requestId !== "string") continue;
        const open = item.status === undefined || item.status === "pending" || item.status === "waiting" || item.status === "running";
        if (!open && session.approvals.has(item.requestId)) this.settleApproval(session, item.requestId);
      }
    }
    const history = session.history;
    if (history !== undefined) {
      session.history = undefined;
      this.takeHistory(session, projection, history);
    }
    const runsAtSleep = session.runsAtSleep;
    if (runsAtSleep !== undefined && Array.isArray(projection.turnItems)) {
      // A woken child: what runs that started while it was not watched produced before this snapshot.
      session.runsAtSleep = undefined;
      const missed = projection.turnItems
        .filter((item): item is Record<string, unknown> => isObject(item) && typeof item.runId === "string" && !runsAtSleep.has(item.runId))
        .sort((left, right) => (typeof left.ordinal === "number" ? left.ordinal : 0) - (typeof right.ordinal === "number" ? right.ordinal : 0));
      for (const item of missed) this.mirrorEvent(session, { type: "turn-item.updated", runId: item.runId, payload: item });
    }
    if (history === "absorb") session.muted = false;
    const active = session.active;
    // A rewind made in T3 while cut off. A prompt whose own run it removed ends first; otherwise the
    // cut comes first, so it doesn't take what the prompt's run sends below.
    const promptRewound = active !== undefined && runs.some((run) => isObject(run) && run.userMessageId === active.messageId && run.status === "rolled_back");
    if (history === undefined && !promptRewound) this.catchUpRollback(session, projection, runsBefore);
    if (active !== undefined && active.outcome === undefined) {
      for (const run of runs) {
        if (!isObject(run) || run.userMessageId !== active.messageId || typeof run.id !== "string") continue;
        if (active.runId !== undefined && active.runId !== run.id) continue;
        // After a reconnect, catch up on what the run produced while the editor was cut off.
        const items = Array.isArray(projection.turnItems) ? projection.turnItems : [];
        const runItems = items
          .filter((item): item is Record<string, unknown> => isObject(item) && item.runId === run.id)
          .sort((left, right) => (typeof left.ordinal === "number" ? left.ordinal : 0) - (typeof right.ordinal === "number" ? right.ordinal : 0));
        // Learn the run first so older buffered events replay before the snapshot's newer items,
        // and apply its status last so the items arrive before the prompt ends.
        this.learnRun(session, active, run.id, run.status, false);
        for (const item of runItems) this.handleTurnItem(session, active, item as T3TurnItem);
        this.learnRun(session, active, run.id, run.status);
        // A run that ended while cut off still gets its cursor before the prompt's response.
        if (run.status !== "rolled_back") this.afterRunEvent(session, { type: "run.updated", payload: run });
      }
    }
    if (history === undefined && promptRewound) this.catchUpRollback(session, projection, runsBefore);
    session.snapshotSeen = true;
    for (const waiter of session.snapshotWaiters.splice(0)) waiter();
    if (session.subagent !== undefined) this.settleChildWatch(session, 0);
  }

  /**
   * Shows the thread's history in order (or only takes it in), one view per run. Each view then keeps
   * mirroring its run, so a run still going continues where the history left off.
   */
  private takeHistory(session: SessionState, projection: Record<string, unknown>, history: "replay" | "absorb"): void {
    // Runs rewound before now aren't part of the history the editor gets.
    for (const run of threadRuns(projection)) {
      if (run.status !== "rolled_back") continue;
      session.removedRuns.add(run.id);
      session.rolledBackByUs.add(run.id);
    }
    const visible = Array.isArray(projection.visibleTurnItems) ? projection.visibleTurnItems : undefined;
    const recorded: T3TurnItem[] =
      visible !== undefined
        ? visible
            .filter((entry): entry is Record<string, unknown> => isObject(entry) && isObject(entry.item))
            .sort((left, right) => (typeof left.position === "number" ? left.position : 0) - (typeof right.position === "number" ? right.position : 0))
            .map((entry) => entry.item as T3TurnItem)
        : (Array.isArray(projection.turnItems) ? projection.turnItems : [])
            .filter((item): item is Record<string, unknown> => isObject(item))
            .sort((left, right) => (typeof left.ordinal === "number" ? left.ordinal : 0) - (typeof right.ordinal === "number" ? right.ordinal : 0))
            .map((item) => item as T3TurnItem);
    const items = recorded.filter((item) => typeof item.runId !== "string" || !session.removedRuns.has(item.runId));
    const views = new Map<string, TurnView>();
    session.muted = history === "absorb";
    // A full replay rebuilds the session's cursors; one without replay announces none for its history.
    if (session.subagent === undefined) session.cursors.reset();
    /** Per run: the newest entity once its items are in, and its user message as the editor holds it. */
    const runLast = new Map<string, AnchorEntity>();
    const runUserItem = new Map<string, string>();
    try {
      for (const item of items) {
        const runId = typeof item.runId === "string" ? item.runId : undefined;
        const key = runId ?? "history";
        let view = views.get(key);
        if (view === undefined) {
          view = createTurnView(`history:${key}`, true);
          view.runId = runId;
          views.set(key, view);
        }
        const before = session.cursors.lastEntity;
        if (item.type === "user_message") this.mirrorUserMessage(session, view, item as T3TurnItem & { messageId?: unknown });
        else this.handleTurnItem(session, view, item);
        if (runId === undefined) continue;
        const after = session.cursors.lastEntity;
        if (after !== undefined && after !== before) runLast.set(runId, after);
        if (item.type === "user_message" && typeof item.id === "string" && !runUserItem.has(runId)) runUserItem.set(runId, item.id);
      }
    } finally {
      session.muted = false;
    }
    if (session.subagent === undefined) this.historyCursors(session, projection, runLast, runUserItem, history === "replay");
    for (const [key, view] of views) {
      if (history === "replay") session.historyViews.push(view);
      if (key === "history") continue;
      session.mirrors.delete(key);
      session.mirrors.set(key, view);
      if (session.mirrors.size > MAX_MIRRORED_RUNS) {
        const oldest = session.mirrors.keys().next().value;
        if (oldest !== undefined) session.mirrors.delete(oldest);
      }
    }
    debug(`${history === "replay" ? "replayed" : "absorbed"} ${items.length} history items`);
  }

  private trackRun(session: SessionState, event: Record<string, unknown>): void {
    if (event.type !== "run.created" && event.type !== "run.updated") return;
    const payload = event.payload;
    if (isObject(payload) && typeof payload.id === "string" && typeof payload.status === "string") {
      this.t3Health.runStatus(payload.status);
      session.runs.set(payload.id, payload.status);
      if (terminalOutcome(payload.status) !== undefined) this.settleRunApprovals(session, payload.id);
      if (session.subagent !== undefined) this.settleChildWatch(session, CHILD_SETTLE_MS);
    }
  }

  private handleEvent(session: SessionState, active: TurnView, event: Record<string, unknown>): void {
    const type = typeof event.type === "string" ? event.type : "";
    const payload = event.payload;
    const eventRunId = typeof event.runId === "string" ? event.runId : undefined;
    switch (type) {
      case "message.updated": {
        if (!isObject(payload)) return;
        if (payload.id === active.messageId && typeof payload.runId === "string") {
          this.learnRun(session, active, payload.runId, undefined);
        }
        if (
          payload.role === "assistant" &&
          active.runId !== undefined &&
          payload.runId === active.runId &&
          typeof payload.text === "string" &&
          typeof payload.id === "string"
        ) {
          active.lastAssistantMessage = { messageId: payload.id, text: payload.text };
        }
        return;
      }
      case "run.created":
      case "run.updated": {
        if (!isObject(payload)) return;
        const runId = typeof payload.id === "string" ? payload.id : undefined;
        const isOurs = payload.userMessageId === active.messageId || (active.runId !== undefined && runId === active.runId);
        if (!isOurs) return;
        if (runId !== undefined) this.learnRun(session, active, runId, payload.status);
        return;
      }
      case "turn-item.updated":
      case "plan.updated": {
        const itemRunId = eventRunId ?? (isObject(payload) && typeof payload.runId === "string" ? payload.runId : undefined);
        if (active.runId === undefined) {
          // Another run (started from T3 itself) may still be streaming; hold until ours is known.
          active.early.push({ runId: itemRunId, event });
          return;
        }
        if (itemRunId !== undefined && itemRunId !== active.runId) return;
        this.handleRunEvent(session, active, type, payload);
        return;
      }
      case "runtime-request.updated":
        // Settled for the whole session in handleValues.
        return;
      case "thread.created":
      case "thread.updated":
        return;
      default:
        debug(`ignored unknown T3 event ${type}`);
    }
  }

  private trackApprovalResolution(session: SessionState, payload: unknown): void {
    if (!isObject(payload) || typeof payload.id !== "string") return;
    // T3's request statuses: pending, then resolved, expired or cancelled.
    if (typeof payload.status !== "string" || payload.status === "pending") return;
    this.settleApproval(session, payload.id);
  }

  /** The approval was answered (here, in T3 or by T3 itself); a prompt still showing goes away. */
  private settleApproval(session: SessionState, requestId: string): void {
    const approval = session.approvals.get(requestId);
    if (approval === undefined) {
      session.approvals.set(requestId, { requested: false, resolved: true, withdraw: undefined, runId: undefined });
      return;
    }
    approval.resolved = true;
    approval.withdraw?.abort();
    approval.withdraw = undefined;
  }

  /** A run that ended no longer waits on anything. */
  private settleRunApprovals(session: SessionState, runId: string): void {
    for (const [requestId, approval] of session.approvals) {
      if (approval.runId === runId && !approval.resolved) this.settleApproval(session, requestId);
    }
  }

  /** Prompts still showing for a session that is going away. */
  private withdrawApprovals(session: SessionState): void {
    for (const approval of session.approvals.values()) {
      approval.withdraw?.abort();
      approval.withdraw = undefined;
    }
  }

  /** A run already being mirrored keeps streaming after an editor prompt queues behind it. */
  private belongsToMirror(session: SessionState, active: TurnView, event: Record<string, unknown>): boolean {
    if (event.type !== "turn-item.updated" && event.type !== "plan.updated") return false;
    const runId = eventRunId(event);
    // A run the prompt queued behind counts even if it had written nothing before the prompt was sent.
    return runId !== undefined && runId !== active.runId && (session.mirrors.has(runId) || active.waitedRunIds.has(runId));
  }

  /**
   * A subagent of one of the editor's own runs changing after that run ended (a delegated task
   * that outlives the turn): its card or block still follows it.
   */
  private isLateChildItem(session: SessionState, event: Record<string, unknown>): boolean {
    if (event.type !== "turn-item.updated" || !isObject(event.payload) || event.payload.type !== "subagent") return false;
    const runId = eventRunId(event);
    const childThreadId = event.payload.childThreadId;
    return runId !== undefined && session.ownRunIds.has(runId) && typeof childThreadId === "string" && session.children.has(childThreadId);
  }

  /** Runs T3 starts while the editor is idle: another device, or a background task finishing. */
  private mirrorEvent(session: SessionState, event: Record<string, unknown>): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (type !== "turn-item.updated" && type !== "plan.updated") return;
    const payload = event.payload;
    const runId = eventRunId(event);
    if (runId === undefined || (session.ownRunIds.has(runId) && !this.isLateChildItem(session, event))) return;
    let mirror = session.mirrors.get(runId);
    if (mirror === undefined) {
      mirror = createTurnView(`mirror:${runId}`, true);
      mirror.runId = runId;
      session.mirrors.set(runId, mirror);
      // Late items can follow a run's end, so finished runs are kept, only the oldest dropped.
      if (session.mirrors.size > MAX_MIRRORED_RUNS) {
        const oldest = session.mirrors.keys().next().value;
        if (oldest !== undefined) session.mirrors.delete(oldest);
      }
      debug(`mirroring T3 run ${runId}`);
    }
    if (type === "turn-item.updated" && isObject(payload) && payload.type === "user_message") {
      this.mirrorUserMessage(session, mirror, payload as T3TurnItem & { messageId?: unknown });
      return;
    }
    this.handleRunEvent(session, mirror, type, payload);
  }

  private mirrorUserMessage(session: SessionState, mirror: TurnView, item: T3TurnItem & { messageId?: unknown }): void {
    if (typeof item.messageId === "string" && session.ownMessageIds.has(item.messageId)) return;
    const link = session.subagent;
    if (link !== undefined && typeof item.id === "string" && (link.promptMessageId === undefined || link.promptMessageId === item.id)) {
      if (typeof item.text === "string") this.mirrorTaskPrompt(session, link, item.id, item.text);
      return;
    }
    const key = `user:${item.id ?? "message"}`;
    let tracker = mirror.deltas.get(key);
    if (tracker === undefined) {
      tracker = new DeltaTracker();
      mirror.deltas.set(key, tracker);
    }
    const delta = tracker.update(typeof item.text === "string" ? item.text : "");
    if (delta.length > 0) {
      this.notifyUpdate(session, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: delta },
        ...(typeof item.id === "string" ? { messageId: item.id } : {}),
      });
    }
    this.mirrorUserImages(session, item);
  }

  /** Shows a message's images after its text, fetched from T3; one T3 can't serve becomes a note. */
  private mirrorUserImages(session: SessionState, item: T3TurnItem): void {
    if (typeof item.id !== "string" || session.imagesSent.has(item.id) || session.closed) return;
    const images = (Array.isArray(item.attachments) ? item.attachments : []).flatMap((attachment: unknown) => {
      if (!isObject(attachment) || attachment.type !== "image" || typeof attachment.id !== "string") return [];
      const name = typeof attachment.name === "string" && attachment.name.trim() !== "" ? attachment.name : "image";
      const mimeType = typeof attachment.mimeType === "string" ? attachment.mimeType : undefined;
      return [{ id: attachment.id, name, mimeType }];
    });
    if (images.length === 0) return;
    // History absorbed without replay (session/resume) counts as sent, so later updates don't repeat it.
    session.imagesSent.add(item.id);
    const messageId = item.id;
    if (session.muted) {
      if (session.subagent === undefined) session.cursors.noteUpdate({ sessionUpdate: "user_message_chunk", messageId });
      return;
    }
    const signal = session.closing.signal;
    // Fetched now, in parallel, but sent in order: later updates wait behind them. Closing the
    // session ends the fetches, so a load or prompt waiting on the chain isn't held up.
    const fetched = images.map((image) =>
      this.client.attachmentImage(image.id, image.mimeType, signal).catch((error: unknown) => {
        debug(`could not fetch image ${image.id}: ${describeError(error)}`);
        return undefined;
      }),
    );
    if (session.subagent === undefined) session.cursors.noteUpdate({ sessionUpdate: "user_message_chunk", messageId });
    images.forEach((image, index) => {
      session.notifications = session.notifications.then(async () => {
        if (session.closed) return;
        const content = await fetched[index];
        if (session.closed) return;
        const update: acp.SessionUpdate = {
          sessionUpdate: "user_message_chunk",
          content: content ?? { type: "text", text: `\n[Image: ${image.name}]` },
          messageId,
        };
        await session.client.notify(acp.methods.client.session.update, { sessionId: session.sessionId, update }).catch((error: unknown) => {
          warn(`could not send an ACP update: ${describeError(error)}`);
        });
      });
    });
  }

  private handleRunEvent(session: SessionState, view: TurnView, type: string, payload: unknown): void {
    if (type === "plan.updated") {
      // A run the prompt waited behind must not replace the plan of the prompt now running.
      if (this.waitingPrompt(session, view) !== undefined) return;
      const plan = planFromArtifact(payload);
      if (plan !== undefined) this.notifyUpdate(session, { sessionUpdate: "plan", entries: plan.entries });
      return;
    }
    if (isObject(payload)) this.handleTurnItem(session, view, payload as T3TurnItem);
  }

  private replayEarly(session: SessionState, active: TurnView): void {
    const early = active.early.splice(0);
    for (const { runId, event } of early) {
      if (runId !== undefined && runId !== active.runId) continue;
      this.handleRunEvent(session, active, String(event.type), event.payload);
    }
  }

  private failIfOpen(session: SessionState, active: TurnView, message: string): void {
    if (active.outcome !== undefined) return;
    active.failureMessage = message;
    this.finish(session, active, "failed");
  }

  /** Every way T3 can reveal this prompt's run (snapshot, message, run events) goes through here. */
  /** `settle: false` learns the run without ending the prompt yet, so a caller can deliver items first. */
  private learnRun(session: SessionState, active: TurnView, runId: string, status: unknown, settle = true): void {
    if (active.runId !== undefined && active.runId !== runId) return;
    const learned = active.runId === undefined;
    active.runId = runId;
    session.ownRunIds.add(runId);
    if (typeof status === "string") active.runStatus = status;
    if (typeof status === "string" && status !== "queued" && status !== "cancelled") active.started = true;
    const outcome = terminalOutcome(status);
    if (typeof status === "string" && status !== "queued" && outcome === undefined) {
      this.closeQueuedCard(session, active, "started");
    }
    if (learned) {
      if (active.cancelRequested) {
        // Cancel arrived before T3 reported the run: cancel it now that it has an id.
        if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
        active.cancelFallback = undefined;
        if (outcome === undefined) this.cancelRun(session, active);
      }
      this.replayEarly(session, active);
    }
    if (outcome !== undefined && settle) this.finish(session, active, outcome);
  }

  /** Queued runs need `queued-run.cancel`; T3 rejects `run.interrupt` until a run has started. */
  private cancelRun(session: SessionState, active: TurnView, attempt = 0): void {
    const runId = active.runId;
    if (runId === undefined || active.outcome !== undefined) return;
    const queued = active.runStatus === "queued";
    const primary = queued ? this.client.cancelQueuedRun(threadOf(session), runId) : this.client.interruptRun(threadOf(session), runId);
    void primary
      .catch(() => {
        if (active.outcome !== undefined) return undefined;
        return queued ? this.client.interruptRun(threadOf(session), runId) : this.client.cancelQueuedRun(threadOf(session), runId);
      })
      .catch((error: unknown) => {
        if (active.outcome !== undefined) return;
        // A run still preparing (cold start, worktree setup) accepts neither; keep trying until it starts or ends.
        if (attempt >= 120) {
          warn(`could not cancel the T3 run: ${describeError(error)}`);
          return;
        }
        const timer = setTimeout(() => this.cancelRun(session, active, attempt + 1), 1_000);
        timer.unref();
      });
  }

  /** Subscriptions omit edit text and command output; fetch the full item once it settles. */
  private fetchFullItem(session: SessionState, view: TurnView, item: T3TurnItem): void {
    const wanted =
      (item.type === "file_change" && item.oldStr === undefined) ||
      ((item.type === "command_execution" || item.type === "dynamic_tool") &&
        (item as { outputOmitted?: unknown }).outputOmitted === true);
    if (!wanted || typeof item.id !== "string" || session.muted || session.closed) return;
    if (item.status !== "completed" && item.status !== "failed") return;
    const key = `${item.id}:${item.status}`;
    if (view.fetchedItems.has(key)) return;
    view.fetchedItems.add(key);
    const itemId = item.id;
    const threadId = threadOf(session);
    // A session closed while the fetch waited for a slot skips it.
    const fetch: Promise<void> = this.limitFetch(() => (session.closed ? Promise.resolve(undefined) : this.client.turnItem(threadId, itemId)))
      .then((full) => {
        if (session.closed || (view.runId !== undefined && session.removedRuns.has(view.runId))) return;
        if (!isObject(full) || full.id !== itemId) return;
        this.sendTool(session, view, full as T3TurnItem);
      })
      .catch((error: unknown) => {
        debug(`could not fetch turn item ${itemId}: ${describeError(error)}`);
      })
      .finally(() => {
        view.fetches.delete(fetch);
      });
    view.fetches.add(fetch);
  }

  /** A thread's history can hold hundreds of edits; fetch their full items a few at a time. */
  private async limitFetch<T>(fetch: () => Promise<T>): Promise<T> {
    if (this.runningFetches >= MAX_PARALLEL_ITEM_FETCHES) {
      await new Promise<void>((resolve) => this.fetchQueue.push(resolve));
    } else {
      this.runningFetches += 1;
    }
    try {
      return await fetch();
    } finally {
      const next = this.fetchQueue.shift();
      if (next !== undefined) next();
      else this.runningFetches -= 1;
    }
  }

  private handleTurnItem(session: SessionState, view: TurnView, item: T3TurnItem): void {
    switch (item.type) {
      case "assistant_message": {
        if (typeof item.text !== "string") return;
        const key = item.id ?? item.type;
        let tracker = view.deltas.get(key);
        if (tracker === undefined) {
          tracker = new DeltaTracker();
          view.deltas.set(key, tracker);
        }
        const delta = tracker.update(item.text);
        if (delta.length === 0) return;
        view.seenAssistantText = true;
        const waiting = this.waitingPrompt(session, view);
        if (waiting !== undefined) {
          this.appendToQueuedCard(session, waiting, key, delta);
          return;
        }
        this.notifyUpdate(session, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
          ...(typeof item.id === "string" ? { messageId: item.id } : {}),
        });
        return;
      }
      case "reasoning": {
        if (typeof item.text !== "string") return;
        const key = item.id ?? "reasoning";
        let tracker = view.deltas.get(key);
        if (tracker === undefined) {
          tracker = new DeltaTracker();
          view.deltas.set(key, tracker);
        }
        const delta = tracker.update(item.text);
        if (delta.length === 0) return;
        // The earlier run's thinking would also land under the waiting prompt; its text is enough.
        if (this.waitingPrompt(session, view) !== undefined) return;
        this.notifyUpdate(session, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta },
          ...(typeof item.id === "string" ? { messageId: item.id } : {}),
        });
        return;
      }
      case "error": {
        const failure = isObject(item) && isObject((item as { failure?: unknown }).failure) ? (item as { failure: Record<string, unknown> }).failure : undefined;
        if (failure !== undefined && typeof failure.message === "string") view.failureMessage = failure.message;
        return;
      }
      case "approval_request": {
        this.sendTool(session, view, item);
        this.handleApproval(session, view, item);
        return;
      }
      case "user_input_request": {
        this.sendTool(session, view, item);
        this.handleQuestion(session, view, item);
        return;
      }
      case "subagent":
        this.handleSubagentItem(session, view, item);
        return;
      case "todo_list": {
        if (this.waitingPrompt(session, view) !== undefined) return;
        const plan = planFromTurnItem(item);
        if (plan !== undefined) this.notifyUpdate(session, { sessionUpdate: "plan", entries: plan.entries });
        return;
      }
      case "user_message":
      case "system_notice":
      case "notification":
      case "checkpoint":
      case "run_interrupt_request":
      case "run_interrupt_result":
      case "compaction":
      case "handoff":
      case "fork":
      case "thread_created":
        return;
      // Plans, and requests only T3 can answer (secrets stay out of the editor): cards.
      case "proposed_plan":
      case "secret_request":
      case "link_request":
      case "handoff_request":
      case "feedback_request":
        this.sendTool(session, view, item);
        return;
      default: {
        this.t3Health.itemType(item.type);
        this.sendTool(session, view, item);
        this.fetchFullItem(session, view, item);
      }
    }
  }

  /**
   * The editor's tool call id for an item. An approval and the command it gates share the provider's
   * native item, so both map to whichever card appeared first instead of drawing two cards.
   */
  private resolveToolCallId(session: SessionState, item: T3TurnItem, ownId: string): string {
    const key = nativeItemKey(item);
    if (key === undefined) return ownId;
    if (item.type !== "approval_request") session.nativeToolItemsSeen.add(key);
    const existing = session.nativeToolCalls.get(key);
    if (existing !== undefined) return existing;
    session.nativeToolCalls.set(key, ownId);
    return ownId;
  }

  private sendTool(session: SessionState, view: TurnView, item: T3TurnItem): void {
    const questionForms = this.acceptsForms && !(typeof item.requestId === "string" && session.questionsLeftToT3.has(item.requestId));
    const described = describeToolItem(item, session.folder, { questionForms });
    if (described === undefined) {
      if (typeof item.type === "string") debug(`ignored unsupported turn item ${item.type}`);
      return;
    }
    const toolCallId = this.resolveToolCallId(session, item, described.toolCallId);
    const key = nativeItemKey(item);
    // Once the gated tool's own item exists, it owns the card; the approval only adds the prompt.
    if (item.type === "approval_request" && key !== undefined && session.nativeToolItemsSeen.has(key)) return;
    // The asking tool's own updates (its raw input) would replace the question and its answer.
    if (key !== undefined) {
      if (item.type === "user_input_request") session.questionItems.add(key);
      else if (session.questionItems.has(key)) return;
    }
    const previous = view.toolStates.get(toolCallId);
    // Subscriptions and snapshots leave out output and edit text; keep what a full fetch already showed.
    const omitted =
      (item as { outputOmitted?: unknown }).outputOmitted === true || (item.type === "file_change" && item.oldStr === undefined && item.diffStr === undefined);
    const keepFetched = omitted && described.content === undefined && previous?.content !== undefined && !view.approvalCards.has(toolCallId);
    const descriptor: ToolCallDescriptor = keepFetched ? { ...described, toolCallId, content: previous.content } : { ...described, toolCallId };
    if (item.type === "approval_request") view.approvalCards.add(toolCallId);
    else view.approvalCards.delete(toolCallId);
    view.toolStates.set(toolCallId, descriptor);
    if (previous === undefined) {
      this.notifyUpdate(session, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: descriptor.title,
        kind: descriptor.kind,
        status: descriptor.status,
        ...(descriptor.content === undefined ? {} : { content: [...descriptor.content] }),
        ...(descriptor.locations === undefined ? {} : { locations: [...descriptor.locations] }),
        ...(descriptor.rawInput === undefined ? {} : { rawInput: descriptor.rawInput }),
        ...(descriptor.rawOutput === undefined ? {} : { rawOutput: descriptor.rawOutput }),
      });
      return;
    }
    const contentChanged = JSON.stringify(previous.content) !== JSON.stringify(descriptor.content);
    const locationsChanged = JSON.stringify(previous.locations) !== JSON.stringify(descriptor.locations);
    const kindChanged = previous.kind !== descriptor.kind;
    if (!contentChanged && !locationsChanged && !kindChanged && previous.status === descriptor.status && previous.title === descriptor.title) {
      return;
    }
    this.notifyUpdate(session, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: descriptor.status,
      title: descriptor.title,
      ...(kindChanged ? { kind: descriptor.kind } : {}),
      // An empty list clears what an earlier item (such as an approval prompt) put on the card.
      ...(contentChanged ? { content: [...(descriptor.content ?? [])] } : {}),
      ...(locationsChanged ? { locations: [...(descriptor.locations ?? [])] } : {}),
      ...(descriptor.rawOutput === undefined ? {} : { rawOutput: descriptor.rawOutput }),
    });
  }

  /**
   * Tracks a T3 runtime request (approval or question) and, when the editor should ask it now, marks it
   * asked and returns its state and the controller that withdraws the editor's prompt.
   */
  private beginRequest(session: SessionState, view: TurnView, item: T3TurnItem): { requestId: string; state: ApprovalState; withdraw: AbortController } | undefined {
    const requestId = item.requestId;
    if (typeof requestId !== "string") return undefined;
    const runId = typeof item.runId === "string" ? item.runId : view.runId;
    let state = session.approvals.get(requestId);
    if (state === undefined) {
      state = { requested: false, resolved: false, withdraw: undefined, runId };
      session.approvals.set(requestId, state);
    }
    state.runId ??= runId;
    const open = item.status === undefined || item.status === "pending" || item.status === "waiting" || item.status === "running";
    // Answered elsewhere (T3's web or mobile app), or replayed from history.
    if (!open) {
      this.settleApproval(session, requestId);
      return undefined;
    }
    if (state.requested || state.resolved) return undefined;
    // Its run already ended.
    if (runId !== undefined && terminalOutcome(session.runs.get(runId)) !== undefined) return undefined;
    // A resumed session sends nothing while taking in its history.
    if (session.muted || session.closed) return undefined;
    state.requested = true;
    const withdraw = new AbortController();
    state.withdraw = withdraw;
    return { requestId, state, withdraw };
  }

  private handleApproval(session: SessionState, view: TurnView, item: T3TurnItem): void {
    const begun = this.beginRequest(session, view, item);
    if (begun === undefined) return;
    const { requestId, state, withdraw } = begun;
    // A run T3 started on its own has no editor turn: the prompt shows on its card, and if the editor
    // drops it unanswered, the approval stays open in T3 instead of being declined.

    const descriptor = describeToolItem(item, session.folder);
    if (descriptor === undefined) return;
    const toolCallId = this.resolveToolCallId(session, item, descriptor.toolCallId);
    const key = nativeItemKey(item);
    const merged = key !== undefined && session.nativeToolItemsSeen.has(key);
    const { options, decisionByOptionId } = approvalOptions(item);
    // On a merged card, keep the command's own title and content; only mark it as waiting.
    const toolCall: acp.ToolCallUpdate = merged
      ? { toolCallId, status: "pending" }
      : {
          toolCallId,
          title: descriptor.title,
          kind: descriptor.kind,
          status: "pending",
          ...(descriptor.content === undefined ? {} : { content: [...descriptor.content] }),
          rawInput: descriptor.rawInput,
        };
    // The tool_call notification must reach the editor before a prompt that refers to it.
    void session.notifications
      .then(() => {
        // Answered elsewhere, or the prompt ended, while earlier updates were being sent.
        if (state?.resolved === true || view.outcome !== undefined || withdraw.signal.aborted || session.closed) return undefined;
        return session.client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: session.sessionId,
            toolCall,
            options,
          },
          { cancellationSignal: withdraw.signal, stopWaitingOnCancel: true },
        );
      })
      .then(async (response) => {
        if (state !== undefined) state.withdraw = undefined;
        if (response === undefined || state?.resolved === true || view.outcome !== undefined || session.closed) return;
        if (response.outcome.outcome === "cancelled") {
          // Left open for T3 to answer; a reopened session asks again.
          if (view.mirrored) return;
          await this.respondToApproval(session, requestId, "cancel");
          return;
        }
        const decision = decisionByOptionId.get(response.outcome.optionId);
        if (decision === undefined) {
          if (view.mirrored) {
            warn(`the editor selected an unknown permission option ${response.outcome.optionId}; leaving it for T3`);
            return;
          }
          warn(`the editor selected an unknown permission option ${response.outcome.optionId}; declining`);
          await this.respondToApproval(session, requestId, "decline");
          return;
        }
        await this.respondToApproval(session, requestId, decision);
      })
      .catch(async (error: unknown) => {
        if (state !== undefined) state.withdraw = undefined;
        // Withdrawn because it was settled some other way.
        if (withdraw.signal.aborted || session.closed) return;
        warn(`permission prompt failed: ${describeError(error)}`);
        if (view.outcome !== undefined) return;
        // A run with no editor turn can still be answered in T3.
        if (view.mirrored) return;
        // Otherwise the T3 run would wait on this approval forever.
        await this.respondToApproval(session, requestId, "decline");
      });
  }

  private async respondToApproval(session: SessionState, requestId: string, decision: string): Promise<void> {
    const state = session.approvals.get(requestId);
    if (state?.resolved === true) return;
    if (state !== undefined) state.resolved = true;
    try {
      await this.client.respondToRuntimeRequest(threadOf(session), requestId, decision);
    } catch (error) {
      warn(`could not answer T3 approval ${requestId}: ${describeError(error)}`);
    }
  }

  /**
   * A question from the agent, asked as an ACP form on its card when the editor shows forms. Without
   * one (or for questions a form can't carry), the card tells the user to answer in T3.
   */
  private handleQuestion(session: SessionState, view: TurnView, item: T3TurnItem): void {
    if (!this.acceptsForms) return;
    const form = questionForm(item);
    if (form === undefined) return;
    const begun = this.beginRequest(session, view, item);
    if (begun === undefined) return;
    const { requestId, state, withdraw } = begun;
    const described = describeToolItem(item, session.folder, { questionForms: true });
    const cardId = described === undefined ? undefined : this.resolveToolCallId(session, item, described.toolCallId);
    const toolCallId = cardId !== undefined && view.toolStates.has(cardId) ? cardId : undefined;
    // The card must reach the editor before the form that points at it.
    void session.notifications
      .then(() => {
        if (state.resolved || view.outcome !== undefined || withdraw.signal.aborted || session.closed) return undefined;
        return session.client.request(
          acp.methods.client.elicitation.create,
          {
            mode: "form",
            sessionId: session.sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: form.message,
            requestedSchema: form.requestedSchema,
          },
          { cancellationSignal: withdraw.signal, stopWaitingOnCancel: true },
        );
      })
      .then(async (response) => {
        state.withdraw = undefined;
        if (response === undefined || state.resolved || view.outcome !== undefined || session.closed) return;
        if (response.action === "accept") {
          const content = isObject(response.content) ? response.content : {};
          const answers = form.answers(content);
          if (answers !== undefined) {
            await this.answerQuestion(session, requestId, answers);
            return;
          }
          warn(`the editor's answer to T3 question ${requestId} left a required question empty`);
        }
        // T3 won't dismiss a live question ("answer it or stop the turn"), so it stays open there.
        this.leaveQuestionToT3(session, view, item, requestId);
      })
      .catch((error: unknown) => {
        state.withdraw = undefined;
        // Withdrawn because it was settled some other way.
        if (withdraw.signal.aborted || session.closed || state.resolved) return;
        warn(`question form failed: ${describeError(error)}`);
        this.leaveQuestionToT3(session, view, item, requestId);
      });
  }

  /** The card now tells the user to answer in T3 or stop the turn. */
  private leaveQuestionToT3(session: SessionState, view: TurnView, item: T3TurnItem, requestId: string): void {
    if (session.closed) return;
    session.questionsLeftToT3.add(requestId);
    this.sendTool(session, view, item);
  }

  private async answerQuestion(session: SessionState, requestId: string, answers: Record<string, string | string[]>): Promise<void> {
    const state = session.approvals.get(requestId);
    if (state?.resolved === true) return;
    if (state !== undefined) state.resolved = true;
    try {
      await this.client.answerUserInput(threadOf(session), requestId, answers);
    } catch (error) {
      warn(`could not answer T3 question ${requestId}: ${describeError(error)}`);
    }
  }

  /**
   * A T3 subagent or delegated task. With a thread here and an editor that shows ACP subagents, its
   * thread becomes a child session under this one; otherwise it is a plain card.
   */
  private handleSubagentItem(session: SessionState, view: TurnView, item: T3TurnItem): void {
    const childThreadId = typeof item.childThreadId === "string" && item.childThreadId.length > 0 ? item.childThreadId : undefined;
    const subagentId = typeof item.subagentId === "string" ? item.subagentId : undefined;
    if (!this.acceptsSubagents || childThreadId === undefined || subagentId === undefined) {
      this.sendTool(session, view, item);
      return;
    }
    // A resumed session shows nothing of its history; a task still going is announced at its next update.
    if (session.muted || session.closed) return;
    const runId = typeof item.runId === "string" ? item.runId : view.runId;
    let child = session.children.get(childThreadId);
    if (child === undefined) {
      child = this.openChild(session, view, item, childThreadId, subagentId, runId);
      if (child === undefined) return;
    }
    const link = child.subagent;
    if (link === undefined) return;
    link.runId = runId ?? link.runId;
    if (typeof item.status === "string") link.status = item.status;
    // The parent's card follows the task even after the editor closed the child's own view.
    this.announceChild(session, child, link, item);
    // A closed view is no longer watched; its parent still is (below).
    if (!child.closed && isActiveTaskStatus(link.status)) {
      if (child.dormantTimer !== undefined) clearTimeout(child.dormantTimer);
      child.dormantTimer = undefined;
      if (child.dormant) {
        child.dormant = false;
        // Not settled again until the new subscription's snapshot has caught up.
        child.snapshotSeen = false;
        debug(`subagent thread ${childThreadId} is running again`);
        void this.watch(child);
      }
    } else if (!child.closed) {
      this.settleChildWatch(child, CHILD_SETTLE_MS);
    }
    // A child waits for its own subagents before going quiet.
    if (session.subagent !== undefined) this.settleChildWatch(session, CHILD_SETTLE_MS);
  }

  private openChild(parent: SessionState, view: TurnView, item: T3TurnItem, childThreadId: string, subagentId: string, runId: string | undefined): SessionState | undefined {
    const existing = this.sessions.get(childThreadId);
    // The editor routes one session per id; a thread it already shows on its own stays there.
    if (existing !== undefined && existing.subagent?.parent !== parent) {
      if (existing.subagent === undefined) {
        debug(`subagent thread ${childThreadId} is already open as its own session`);
        this.sendTool(parent, view, item);
        return undefined;
      }
      existing.subagent.parent.children.delete(childThreadId);
      this.closeSessionState(existing, "The subagent moved to another session.");
    }
    const child = createSessionState(childThreadId, parent.cwd, parent.project, parent.client, { selection: parent.selection, runtimeMode: parent.runtimeMode }, parent.providers);
    child.folder = parent.folder;
    child.threadId = childThreadId;
    child.history = "replay";
    child.subagent = {
      parent,
      subagentId,
      announcedBy: runId,
      runId,
      origin: typeof item.origin === "string" ? item.origin : undefined,
      driver: typeof item.driver === "string" ? item.driver : undefined,
      outgoingMessageId: `task:${subagentId}`,
      status: undefined,
      sentTitle: undefined,
      sentState: undefined,
      sentCanCancel: undefined,
      promptMessageId: undefined,
      promptText: "",
      promptLinked: false,
    };
    parent.children.set(childThreadId, child);
    this.sessions.set(childThreadId, child);
    info(`session ${parent.sessionId} shows subagent thread ${childThreadId}`);
    return child;
  }

  /** Tells the editor about the child (first call) or what changed about it, on the parent's stream. */
  private announceChild(parent: SessionState, child: SessionState, link: SubagentLink, item: T3TurnItem): void {
    const first = link.sentState === undefined && link.sentTitle === undefined && link.sentCanCancel === undefined;
    const title = item.title ?? (firstLine(item.prompt ?? "") || undefined);
    const state = subagentState(link.status);
    const stateKey = JSON.stringify(state);
    const canCancel = isActiveTaskStatus(link.status) && this.canStopTask(link);
    const update: acp.SubagentUpdate = { sessionId: child.sessionId };
    let changed = first;
    if (title !== undefined && title !== link.sentTitle) {
      update.title = title;
      link.sentTitle = title;
      changed = true;
    }
    if (stateKey !== link.sentState) {
      update.state = state;
      link.sentState = stateKey;
      changed = true;
    }
    if (canCancel !== link.sentCanCancel) {
      update.capabilities = canCancel ? { cancel: {} } : null;
      link.sentCanCancel = canCancel;
      changed = true;
    }
    if (changed) this.notifyUpdate(parent, { sessionUpdate: "subagent_update", ...update });
    if (!first) return;
    // The editor draws the parent's message to the child as the subagent's card.
    this.notifyUpdate(parent, {
      sessionUpdate: "session_message",
      messageId: link.outgoingMessageId,
      senderSessionId: parent.sessionId,
      recipientSessionId: child.sessionId,
      content: [{ type: "text", text: typeof item.prompt === "string" ? item.prompt : "" }],
    });
    // Its own updates go out after the announcement.
    child.notifications = parent.notifications;
    void this.watch(child);
  }

  private resendChildStates(parent: SessionState): void {
    if (parent.closed) return;
    for (const child of parent.children.values()) {
      const link = child.subagent;
      if (link === undefined || child.closed || link.sentState === undefined) continue;
      this.notifyUpdate(parent, {
        sessionUpdate: "subagent_update",
        sessionId: child.sessionId,
        state: subagentState(link.status),
        capabilities: link.sentCanCancel === true ? { cancel: {} } : null,
      });
      this.resendChildStates(child);
    }
  }

  /** The child's first user message is the task's prompt: shown as the parent's message to it. */
  private mirrorTaskPrompt(child: SessionState, link: SubagentLink, messageId: string, text: string): void {
    link.promptMessageId = messageId;
    if (text === link.promptText) return;
    link.promptText = text;
    this.notifyUpdate(child, {
      sessionUpdate: "session_message",
      messageId,
      senderSessionId: link.parent.sessionId,
      recipientSessionId: child.sessionId,
      senderMessageId: link.outgoingMessageId,
      content: [{ type: "text", text }],
    });
    if (link.promptLinked) return;
    link.promptLinked = true;
    this.notifyUpdate(link.parent, { sessionUpdate: "session_message", messageId: link.outgoingMessageId, recipientMessageId: messageId });
  }

  /** Native Claude subagents and T3's own delegated tasks can be stopped; other providers' cannot. */
  private canStopTask(link: Pick<SubagentLink, "origin" | "driver">): boolean {
    return link.origin === "app_owned" || (link.origin === "provider_native" && link.driver === "claudeAgent");
  }

  /** Stop from the editor's subagent card: T3 ends the task, and a delegated task's own run is interrupted. */
  private stopTask(child: SessionState, link: SubagentLink): void {
    const parentThreadId = link.parent.threadId;
    if (parentThreadId === undefined || link.runId === undefined || !isActiveTaskStatus(link.status)) return;
    info(`stopping subagent ${link.subagentId}`);
    void this.client.stopSubagent(parentThreadId, link.runId, link.subagentId).catch((error: unknown) => {
      warn(`could not stop the T3 subagent: ${describeError(error)}`);
    });
    const childThreadId = child.threadId;
    if (childThreadId === undefined) return;
    for (const [runId, status] of child.runs) {
      if (!isActiveRunStatus(status)) continue;
      const stop = status === "queued" ? this.client.cancelQueuedRun(childThreadId, runId) : this.client.interruptRun(childThreadId, runId);
      void stop.catch((error: unknown) => {
        warn(`could not stop the subagent's T3 run: ${describeError(error)}`);
      });
    }
  }

  /** Its task or a run in its thread is going, or one of its own subagents is still running (their updates arrive on its thread). */
  private childBusy(child: SessionState): boolean {
    if (isActiveTaskStatus(child.subagent?.status)) return true;
    if ([...child.runs.values()].some((status) => isActiveRunStatus(status))) return true;
    // Even with its own view closed, a running subagent's card here still needs its updates.
    return [...child.children.values()].some((grandchild) => isActiveTaskStatus(grandchild.subagent?.status));
  }

  /** A child whose task ended and whose thread has no run going stops watching after `delayMs`. */
  private settleChildWatch(child: SessionState, delayMs: number): void {
    const link = child.subagent;
    if (link === undefined || child.closed || child.dormant || !child.snapshotSeen) return;
    if (this.childBusy(child)) return;
    if (child.dormantTimer !== undefined) clearTimeout(child.dormantTimer);
    const sleep = () => {
      child.dormantTimer = undefined;
      if (child.closed || child.dormant || this.childBusy(child)) return;
      // An open prompt in the editor keeps it watched until it is settled; check again later.
      if ([...child.approvals.values()].some((approval) => approval.withdraw !== undefined)) {
        const retry = setTimeout(sleep, CHILD_SETTLE_MS);
        retry.unref();
        child.dormantTimer = retry;
        return;
      }
      child.dormant = true;
      child.runsAtSleep = new Set(child.runs.keys());
      // Drops a subscription still being opened and a pending reconnect too.
      child.watchGeneration += 1;
      if (child.retryTimer !== undefined) clearTimeout(child.retryTimer);
      child.retryTimer = undefined;
      const stream = child.stream;
      child.stream = undefined;
      stream?.interrupt();
      for (const grandchild of child.children.values()) this.settleChildWatch(grandchild, 0);
      debug(`subagent thread ${child.threadId} finished; no longer watching it`);
    };
    if (delayMs === 0) {
      sleep();
      return;
    }
    const timer = setTimeout(sleep, delayMs);
    timer.unref();
    child.dormantTimer = timer;
  }

  /** Updates go out in order per session, including ones sent between prompts. */
  private notifyUpdate(session: SessionState, update: acp.SessionUpdate): void {
    if (session.closed) return;
    // Muted history (session/resume) is what the editor already holds, so it counts for cursor anchors too.
    if (session.subagent === undefined) session.cursors.noteUpdate(update);
    if (session.muted) return;
    const notification: acp.SessionNotification = { sessionId: session.sessionId, update };
    session.notifications = session.notifications
      // Updates queued before the session closed are dropped too.
      .then(() => (session.closed ? undefined : session.client.notify(acp.methods.client.session.update, notification)))
      .catch((error: unknown) => {
        warn(`could not send an ACP update: ${describeError(error)}`);
      });
  }

  private finish(session: SessionState, active: TurnView, outcome: RunOutcome): void {
    if (active.outcome !== undefined) return;
    if (active.cancelRequested) outcome = "cancelled";
    active.outcome = outcome;
    if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
    active.cancelFallback = undefined;
    if (active.runId !== undefined) this.settleRunApprovals(session, active.runId);
    this.closeQueuedCard(session, active, outcome);
    if (outcome === "completed" && !active.seenAssistantText && active.lastAssistantMessage !== undefined) {
      const message = active.lastAssistantMessage;
      const tracker = new DeltaTracker();
      active.deltas.set(message.messageId, tracker);
      const delta = tracker.update(message.text);
      if (delta.length > 0) {
        this.notifyUpdate(session, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
          messageId: message.messageId,
        });
      }
    }
    info(`run finished: ${outcome}`);
    active.resolveOutcome(outcome);
  }

  /** A path as the user knows it: relative to the thread's folder when inside it. */
  private shownPath(session: SessionState, filePath: string): string {
    const relative = path.relative(session.folder, filePath);
    const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    return relative !== "" && !outside ? relative : filePath;
  }

  /**
   * The agent's finished file edits in the given runs, oldest first, from T3's full items (its thread
   * data leaves the text out). Rewound runs drop out of T3's data, so this must run before a rewind.
   */
  private async agentEditsOf(
    session: SessionState,
    runIds: ReadonlySet<string>,
    skip: ReadonlySet<string> = new Set(),
  ): Promise<AgentEdits> {
    const found = {
      edits: [] as FileEdit[],
      keys: [] as Array<{ key: string; path: string }>,
      created: new Set<string>(),
      unknown: [] as string[],
    };
    if (runIds.size === 0) return found;
    const unknown = new Set<string>();
    const threadId = threadOf(session);
    const projection = await this.client.threadProjection(threadId, ["turnItems"]);
    const items = (isObject(projection) && Array.isArray(projection.turnItems) ? (projection.turnItems as T3TurnItem[]) : [])
      .filter((item) => item.type === "file_change" && item.status === "completed" && typeof item.id === "string")
      .filter((item) => typeof item.runId === "string" && runIds.has(item.runId))
      .sort((left, right) => itemOrdinal(left) - itemOrdinal(right));
    const fulls = await Promise.all(items.map((item) => this.limitFetch(() => this.client.turnItem(threadId, item.id!))));
    for (const [index, item] of items.entries()) {
      const full = fulls[index];
      const edits = isObject(full) ? fileEdits(full as T3TurnItem, session.folder) : undefined;
      const paths = new Set(fileChangePaths(item, session.folder));
      if (isObject(full)) for (const filePath of fileChangePaths(full as T3TurnItem, session.folder)) paths.add(filePath);
      // Files the item names but has no edit text for.
      for (const edit of edits ?? []) paths.delete(edit.path);
      for (const filePath of paths) if (!skip.has(undoKey(item.id!, filePath))) unknown.add(filePath);
      if (edits === undefined) continue;
      for (const edit of edits) {
        // Undone already by /undo-edits.
        const key = undoKey(item.id!, edit.path);
        if (skip.has(key)) continue;
        if (!found.keys.some((entry) => entry.key === key)) found.keys.push({ key, path: edit.path });
        // A file whose first edit created it is deleted when everything is taken back.
        if (edit.oldText === null && !found.edits.some((earlier) => earlier.path === edit.path)) found.created.add(edit.path);
        found.edits.push(edit);
      }
    }
    // A file with an edit whose text T3 didn't keep is left whole: undoing only some of its edits could garble it.
    found.edits = found.edits.filter((edit) => !unknown.has(edit.path));
    for (const filePath of unknown) found.created.delete(filePath);
    found.unknown = [...unknown];
    return found;
  }

  /** Sends a cursor update, to editors that take cursors. */
  private sendCursorUpdate(session: SessionState, update: acpUnstable.SessionUpdate): void {
    if (!this.acceptsCursors) return;
    this.notifyUpdate(session, update as unknown as acp.SessionUpdate);
  }

  /**
   * After a run event: a settled run gets a cursor after its last entity (the end of the session at
   * that point), a continuation run takes rewind off the cursor before it, and a run T3 rolled back
   * on its own starts the editor's copy of that rewind.
   */
  private afterRunEvent(session: SessionState, event: Record<string, unknown>): void {
    if (session.subagent !== undefined || (event.type !== "run.created" && event.type !== "run.updated")) return;
    const payload = event.payload;
    if (!isObject(payload) || typeof payload.id !== "string" || typeof payload.status !== "string") return;
    const runId = payload.id;
    const userMessageId = typeof payload.userMessageId === "string" ? payload.userMessageId : undefined;
    if (session.removedRuns.has(runId)) return;
    if (payload.status === "rolled_back") {
      if (!session.rolledBackByUs.has(runId)) this.noteT3Rollback(session, runId);
      return;
    }
    if (event.type === "run.created" && userMessageId !== undefined) {
      // A run continuing an earlier message (such as after a background task) can't be cut before.
      for (const [otherId] of session.runEnds) {
        const cursor = session.cursors.currentFor(otherId);
        if (cursor !== undefined && cursor.rewind && cursor.userMessageId === userMessageId) {
          cursor.rewind = false;
          this.sendCursorUpdate(session, cursorUpdate(cursor, false));
        }
      }
    }
    if (!isSettledRun(payload.status) || session.runEnds.has(runId)) return;
    const entity = session.cursors.lastEntity;
    if (entity === undefined) return;
    const cursor = session.cursors.add(runId, userMessageId, anchorAt(entity, "after"), { fork: true, rewind: this.acceptsRewind });
    if (cursor === null) return;
    session.runEnds.set(runId, { entity, owned: cursor.anchorOwned });
    this.sendCursorUpdate(session, cursorUpdate(cursor, true));
  }

  /**
   * The cursors of a thread's history, once it is replayed: after each settled run, anchored before
   * the next message where the editor holds it (where it offers to edit that message), else after
   * the run's last entity; and one before the first message, to rewind everything. Without a replay
   * only the runs' ends are taken in, for later cursors and rewinds.
   */
  private historyCursors(
    session: SessionState,
    projection: Record<string, unknown>,
    runLast: ReadonlyMap<string, AnchorEntity>,
    runUserItem: ReadonlyMap<string, string>,
    announce: boolean,
  ): void {
    const runs = threadRuns(projection).filter((run) => run.status !== "rolled_back");
    session.runEnds.clear();
    let end: { entity: AnchorEntity; owned: boolean } | undefined;
    for (const run of runs) {
      const own = runLast.get(run.id);
      end = own !== undefined ? { entity: own, owned: true } : end === undefined ? undefined : { entity: end.entity, owned: false };
      if (end !== undefined && isSettledRun(run.status)) session.runEnds.set(run.id, end);
    }
    const first = runs[0];
    const firstItem = first === undefined ? undefined : runUserItem.get(first.id);
    session.firstMessage = first === undefined || firstItem === undefined ? undefined : { itemId: firstItem, userMessageId: first.userMessageId };
    if (!announce || !this.acceptsCursors) return;
    if (this.acceptsRewind) this.announceStart(session);
    runs.forEach((run, index) => {
      const runEnd = session.runEnds.get(run.id);
      if (runEnd === undefined) return;
      const next: ThreadRun | undefined = runs[index + 1];
      const continued = next !== undefined && next.userMessageId === run.userMessageId;
      const nextItem = next === undefined || continued ? undefined : runUserItem.get(next.id);
      const anchor = nextItem !== undefined ? anchorAt({ type: "user_message", messageId: nextItem }, "before") : anchorAt(runEnd.entity, "after");
      const cursor = session.cursors.add(run.id, run.userMessageId, anchor, { fork: true, rewind: this.acceptsRewind && !continued }, nextItem !== undefined || runEnd.owned);
      if (cursor !== null) this.sendCursorUpdate(session, cursorUpdate(cursor, true));
    });
  }

  /** The cursor before the first message, to rewind everything. */
  private announceStart(session: SessionState): CursorEntry | undefined {
    const first = session.firstMessage;
    if (first === undefined) return undefined;
    const cursor = session.cursors.add(undefined, first.userMessageId, anchorAt({ type: "user_message", messageId: first.itemId }, "before"), { fork: false, rewind: true }, true);
    if (cursor === null) return undefined;
    this.sendCursorUpdate(session, cursorUpdate(cursor, true));
    return cursor;
  }

  /** session/rewind: rolls the T3 thread back to just after the cursor's run (or to its start). */
  private async rewindSession(params: acpUnstable.RewindSessionRequest): Promise<acpUnstable.RewindSessionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session === undefined || session.closed) throw new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`);
    if (session.subagent !== undefined) throw new acp.RequestError(-32602, "A T3 subagent is rewound with its parent thread.");
    if (!this.acceptsRewind) throw new acp.RequestError(-32602, "No cursor of this session accepts session/rewind.");
    const parsed = parseCursorId(params.cursorId);
    const known = session.cursors.get(params.cursorId);
    if (parsed === null || !session.cursors.mayName(params.cursorId, parsed.runId) || (known !== undefined && !known.rewind)) {
      throw new acp.RequestError(-32602, `Cursor ${params.cursorId} doesn't accept session/rewind.`);
    }
    // A session without a T3 thread has announced no cursor.
    if (known === undefined && session.threadId === undefined) throw new acp.RequestError(-32602, `Unknown cursor ${params.cursorId}.`);
    if (session.rewinding) throw new acp.RequestError(-32603, "A rewind of this thread is already running.");
    session.rewinding = true;
    try {
      await session.ready;
      this.ensureOpen(session);
      let removed: ThreadRun[] = [];
      if (session.threadId !== undefined) {
        const threadId = session.threadId;
        await this.stopForRewind(session);
        let plan = await this.planRewind(session, threadId, params.cursorId, parsed.runId);
        if (await this.stopRemovedTasks(session, threadId, plan)) {
          // T3 may have started a run to hand the agent a stopped task's result; that one goes too.
          plan = await this.planRewind(session, threadId, params.cursorId, parsed.runId);
          // Its events may still be on their way.
          for (const run of plan.removed) if (!session.runs.has(run.id)) session.runs.set(run.id, run.status);
          if ([...session.runs.values()].some((status) => isActiveRunStatus(status))) {
            // Tasks still working now belong to the runs that stay, and a thread stop would end them too.
            await this.stopForRewind(session, plan.tasks.length > 0);
            plan = await this.planRewind(session, threadId, params.cursorId, parsed.runId);
          }
        }
        removed = plan.removed;
        const step = plan.step;
        if (step !== undefined) {
          for (const run of removed) session.rolledBackByUs.add(run.id);
          info(`rewinding T3 thread ${threadId} to before message ${step.userMessageId}`);
          try {
            let commandId: string;
            try {
              commandId = await this.client.rollbackThread(threadId, step.scopeId, step.checkpointId, false);
            } catch (error) {
              throw new acp.RequestError(-32603, describeError(error));
            }
            await this.waitForRollback(session, threadId, step.runId, commandId);
          } catch (error) {
            // Not rewound by us after all, so a later rewind of these runs in T3 reaches the editor.
            for (const run of removed) session.rolledBackByUs.delete(run.id);
            throw error;
          }
        }
      } else if (parsed.runId !== undefined) {
        throw new acp.RequestError(-32602, `Cursor ${params.cursorId} names a T3 run that is no longer in the thread.`);
      }
      this.applyRewind(session, parsed.runId, new Set(removed.map((run) => run.id)), params.cursorId);
      await session.notifications;
      return {};
    } finally {
      session.rewinding = false;
    }
  }

  /** What a rewind to just after `keptRunId` removes, and the T3 checkpoint it uses (none when nothing is removed). */
  private async planRewind(
    session: SessionState,
    threadId: string,
    cursorId: string,
    keptRunId: string | undefined,
  ): Promise<{ removed: ThreadRun[]; step: RevertStep | undefined; tasks: WorkingTask[] }> {
    const projection = await this.client.threadProjection(threadId, REWIND_FIELDS);
    this.ensureOpen(session);
    const runs = threadRuns(projection).filter((run) => run.status !== "rolled_back");
    const keptIndex = keptRunId === undefined ? -1 : runs.findIndex((run) => run.id === keptRunId);
    if (keptRunId !== undefined && (keptIndex < 0 || !isSettledRun(runs[keptIndex]!.status))) {
      throw new acp.RequestError(-32602, `Cursor ${cursorId} names a T3 run that is no longer in the thread.`);
    }
    const removed = runs.slice(keptIndex + 1);
    const firstRemoved = removed[0];
    const step = firstRemoved === undefined ? undefined : revertSteps(projection).find((candidate) => candidate.runId === firstRemoved.id && candidate.previousRunId === keptRunId);
    if (firstRemoved !== undefined && step === undefined) {
      throw new acp.RequestError(-32602, "T3 can't rewind to this point: the message after it continues an earlier one, or T3 kept no checkpoint there.");
    }
    return { removed, step, tasks: workingTasks(projection) };
  }

  /**
   * Stops the subagents and delegated tasks the removed runs left working, as ACP asks of a rewind,
   * and waits for them to end. Before the rollback, since T3 stops a subagent through the turn that
   * started it. False when there were none.
   */
  private async stopRemovedTasks(session: SessionState, threadId: string, plan: { removed: ThreadRun[]; tasks: WorkingTask[] }): Promise<boolean> {
    const removed = new Set(plan.removed.map((run) => run.id));
    const doomed = plan.tasks.filter((task) => removed.has(task.runId));
    if (doomed.length === 0) return false;
    info(`stopping ${doomed.length} subagent(s) of the runs a rewind removes`);
    const stopAll = () => this.client.stopThread(threadId).catch((error: unknown) => warn(`could not stop the T3 thread: ${describeError(error)}`));
    // T3's own Stop reaches every kind of task and doesn't wake the agent with their results, but it
    // also ends the tasks of the runs that stay. With such tasks, each removed one is stopped alone.
    if (doomed.length === plan.tasks.length || doomed.some((task) => !this.canStopTask(task) || (task.origin === "app_owned" && task.childThreadId === undefined))) {
      await stopAll();
    } else {
      const stopped = await Promise.all(
        doomed.map(async (task) => {
          try {
            await this.client.stopSubagent(threadId, task.runId, task.subagentId);
            // A delegated task ends with its thread's work, its own subagents' included.
            if (task.origin === "app_owned") await this.client.stopThread(task.childThreadId!);
            return true;
          } catch (error) {
            warn(`could not stop the T3 subagent: ${describeError(error)}`);
            return false;
          }
        }),
      );
      if (stopped.includes(false)) await stopAll();
    }
    const deadline = Date.now() + REWIND_STOP_MS;
    const ids = new Set(doomed.map((task) => task.subagentId));
    for (;;) {
      this.ensureOpen(session);
      const projection = await this.client.threadProjection(threadId, ["subagents"]).catch((error: unknown) => {
        debug(`could not check the stopped subagents: ${describeError(error)}`);
        return undefined;
      });
      if (projection !== undefined && !workingTasks(projection).some((task) => ids.has(task.subagentId))) return true;
      if (Date.now() >= deadline) throw new acp.RequestError(-32603, "A T3 subagent of the removed messages didn't stop in time; try the rewind again.");
      await pause(this.options.rollbackPollMs ?? 250);
    }
  }

  /** A rewind cancels the session's work first: the editor's prompt, then any other T3 run (`runsOnly`: not the thread's subagents). */
  private async stopForRewind(session: SessionState, runsOnly = false): Promise<void> {
    const busy = () => session.active !== undefined || [...session.runs.values()].some((status) => isActiveRunStatus(status));
    if (!busy()) return;
    if (session.active !== undefined) this.cancel({ sessionId: session.sessionId });
    const threadId = session.threadId;
    const active = [...session.runs].filter(([, status]) => isActiveRunStatus(status));
    let stopThread = active.length > 0;
    if (runsOnly && threadId !== undefined) {
      const stops = active.map(([runId, status]) => (status === "queued" ? this.client.cancelQueuedRun(threadId, runId) : this.client.interruptRun(threadId, runId)));
      // A run still preparing accepts neither.
      stopThread = (await Promise.allSettled(stops)).some((stop) => stop.status === "rejected");
    }
    if (stopThread && session.threadId !== undefined) {
      await this.client.stopThread(session.threadId).catch((error: unknown) => warn(`could not stop the T3 thread: ${describeError(error)}`));
    }
    const deadline = Date.now() + REWIND_STOP_MS;
    while (busy() && !session.closed && Date.now() < deadline) await pause(50);
    this.ensureOpen(session);
    if (busy()) throw new acp.RequestError(-32603, "The T3 run didn't stop in time; try the rewind again.");
  }

  /** T3 applies a rewind after accepting it; done once the message's run is rolled back. */
  private async waitForRollback(session: SessionState, threadId: string, runId: string, commandId: string): Promise<void> {
    const deadline = Date.now() + ROLLBACK_TIMEOUT_MS;
    for (;;) {
      this.ensureOpen(session);
      // T3 already took the rewind, so a dropped connection is retried rather than reported as a failure.
      const projection = await this.client.threadProjection(threadId, ["runs"]).catch((error: unknown) => {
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

  /**
   * The editor's side of a rewind to just after `keptRunId` (undefined: the start): cursors the cut
   * leaves without their run are cleared, `session_rewound` names the cursor of the cut, and the
   * position gets a new cursor, since the rewind invalidated the old one.
   */
  private applyRewind(session: SessionState, keptRunId: string | undefined, removed: ReadonlySet<string>, cursorId: string): void {
    const removedEntities: AnchorEntity[] = [];
    for (const runId of removed) {
      const runEnd = session.runEnds.get(runId);
      if (runEnd?.owned === true) removedEntities.push(runEnd.entity);
      session.runEnds.delete(runId);
      session.runs.delete(runId);
      // Handled: T3's own rolled_back events for these runs don't start another rewind.
      session.rolledBackByUs.add(runId);
      session.removedRuns.add(runId);
      session.pendingRollback.delete(runId);
    }
    if (keptRunId === undefined) session.firstMessage = undefined;
    this.dropRemovedChildren(session);
    session.rewinds += 1;
    const end = keptRunId === undefined ? undefined : session.runEnds.get(keptRunId);
    const kept = keptRunId === undefined ? undefined : session.cursors.currentFor(keptRunId);
    for (const outliving of session.cursors.rewound(keptRunId, removed, removedEntities, end?.entity)) {
      this.sendCursorUpdate(session, { sessionUpdate: "cursor_update", cursorId: outliving.id, capabilities: null } as acpUnstable.SessionUpdate);
    }
    session.cursors.invalidate(cursorId);
    this.sendCursorUpdate(session, { sessionUpdate: "session_rewound", cursorId } as acpUnstable.SessionUpdate);
    if (keptRunId !== undefined && end !== undefined) {
      const cursor = session.cursors.add(keptRunId, kept?.userMessageId, anchorAt(end.entity, "after"), { fork: true, rewind: this.acceptsRewind }, end.owned);
      if (cursor !== null) this.sendCursorUpdate(session, cursorUpdate(cursor, true));
    }
  }

  /** Ends the subagent sessions whose card a rewind removed; the editor hears nothing more from them. */
  private dropRemovedChildren(session: SessionState): void {
    for (const [childThreadId, child] of [...session.children]) {
      const link = child.subagent;
      if (link === undefined) continue;
      if (link.announcedBy !== undefined && session.removedRuns.has(link.announcedBy)) {
        session.children.delete(childThreadId);
        this.closeSessionState(child, "The thread was rewound to before this subagent.");
      } else if (link.runId !== undefined && session.removedRuns.has(link.runId)) {
        // An earlier task's card stays; only the work a removed run gave it is gone, updates included.
        link.runId = link.announcedBy;
        if (isActiveTaskStatus(link.status)) link.status = "interrupted";
        this.announceChild(session, child, link, {});
        this.settleChildWatch(child, CHILD_SETTLE_MS);
      }
    }
  }

  /**
   * After a reconnect: the rewinds made in T3 meanwhile, whose events never arrived. The snapshot has
   * every run, so the editor's copy is cut at once, before newer runs add to it.
   */
  private catchUpRollback(session: SessionState, projection: unknown, runsBefore: ReadonlySet<string>): void {
    if (session.subagent !== undefined || !this.acceptsRewind) return;
    const runs = threadRuns(projection);
    const missed = runs.filter((run) => run.status === "rolled_back" && !session.rolledBackByUs.has(run.id));
    // A run that came and went while cut off never reached the editor.
    const shown = missed.filter((run) => runsBefore.has(run.id) || session.ownRunIds.has(run.id));
    for (const run of missed) {
      if (shown.includes(run)) continue;
      session.removedRuns.add(run.id);
      session.rolledBackByUs.add(run.id);
    }
    if (shown.length === 0) return;
    if (session.rewinding) for (const run of shown) this.noteT3Rollback(session, run.id);
    else this.cutAtRollback(session, runs, new Set(shown.map((run) => run.id)));
  }

  /** A run rolled back by a rewind made in T3 itself; the editor hears once all its runs are in. */
  private noteT3Rollback(session: SessionState, runId: string): void {
    if (!this.acceptsRewind || session.threadId === undefined) return;
    session.pendingRollback.add(runId);
    if (session.rollbackTimer !== undefined) return;
    const timer = setTimeout(() => {
      session.rollbackTimer = undefined;
      void this.mirrorT3Rollback(session).catch((error: unknown) => debug(`could not follow T3's rewind: ${describeError(error)}`));
    }, T3_ROLLBACK_SETTLE_MS);
    timer.unref();
    session.rollbackTimer = timer;
  }

  /** Cuts the editor's copy where T3 rewound the thread, at the cursor after the last run it kept. */
  private async mirrorT3Rollback(session: SessionState): Promise<void> {
    if (session.closed || session.threadId === undefined || session.pendingRollback.size === 0) return;
    if (session.rewinding) {
      this.noteT3Rollback(session, [...session.pendingRollback][0]!);
      return;
    }
    const pending = new Set(session.pendingRollback);
    session.pendingRollback.clear();
    const rewinds = session.rewinds;
    const runs = threadRuns(await this.client.threadProjection(session.threadId, ["runs"]));
    if (session.closed) return;
    if (session.rewinding || session.rewinds !== rewinds) {
      // Another rewind is running or landed meanwhile; look again at what it leaves unhandled. A
      // running one has marked its runs only tentatively, so all of them wait for it to end.
      const left = session.rewinding ? [...pending] : [...pending].filter((runId) => !session.rolledBackByUs.has(runId));
      for (const runId of left) this.noteT3Rollback(session, runId);
      return;
    }
    this.cutAtRollback(session, runs, pending);
  }

  /** The cut itself: `runs` are the thread's now, `pending` the ones T3 rolled back that the editor still has. */
  private cutAtRollback(session: SessionState, runs: ReadonlyArray<ThreadRun>, pending: ReadonlySet<string>): void {
    const cutAt = Math.min(...runs.filter((run) => pending.has(run.id)).map((run) => run.ordinal));
    if (!Number.isFinite(cutAt)) return;
    const kept = runs.filter((run) => run.ordinal < cutAt && run.status !== "rolled_back").at(-1);
    // Every rolled-back run after the kept one, including those whose event hasn't arrived yet; not
    // runs started in T3 since.
    const removed = new Set(runs.filter((run) => run.ordinal > (kept?.ordinal ?? -Infinity) && run.status === "rolled_back").map((run) => run.id));
    let cursor = session.cursors.currentFor(kept?.id);
    const end = kept === undefined ? undefined : session.runEnds.get(kept.id);
    // A resumed session announced no cursors for its history; the rewind needs one to name.
    if (cursor === undefined && kept === undefined) cursor = this.announceStart(session);
    if (cursor === undefined && kept !== undefined && end !== undefined) {
      cursor = session.cursors.add(kept.id, kept.userMessageId, anchorAt(end.entity, "after"), { fork: true, rewind: true }, end.owned) ?? undefined;
      if (cursor !== undefined) this.sendCursorUpdate(session, cursorUpdate(cursor, true));
    }
    if (cursor === undefined) {
      debug("T3 rewound the thread to a point the editor holds no cursor for; its copy stays until reopened");
      return;
    }
    info(`T3 rewound thread ${session.threadId}; cutting the editor's copy after ${kept?.id ?? "the start"}`);
    this.applyRewind(session, kept?.id, removed, cursor.id);
  }

  /** session/fork: a new T3 thread with the source's history through the cursor's run. */
  private async forkSession(params: acpUnstable.ForkSessionRequest, client: acp.AgentContext): Promise<acpUnstable.ForkSessionResponse> {
    try {
      return await this.fork(params, client);
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    }
  }

  private async fork(params: acpUnstable.ForkSessionRequest, client: acp.AgentContext): Promise<acpUnstable.ForkSessionResponse> {
    const live = this.sessions.get(params.sessionId);
    if (live?.subagent !== undefined) throw new acp.RequestError(-32602, "A T3 subagent can't be forked on its own.");
    const cursorId = params.cursorId ?? undefined;
    let wanted: string | undefined;
    if (cursorId !== undefined) {
      const parsed = parseCursorId(cursorId);
      const known = live?.cursors.get(cursorId);
      if (parsed === null || parsed.runId === undefined || (live !== undefined && !live.cursors.mayName(cursorId, parsed.runId)) || (known !== undefined && !known.fork)) {
        throw new acp.RequestError(-32602, `Cursor ${cursorId} doesn't accept session/fork.`);
      }
      wanted = parsed.runId;
    }
    if (live !== undefined) await live.ready;
    const threadId = live !== undefined ? live.threadId : params.sessionId;
    const shell = await this.client.shell();
    const thread = threadId === undefined ? undefined : shell.threads.find((candidate) => candidate.id === threadId && candidate.deletedAt == null);
    let runId: string | undefined;
    if (thread !== undefined) {
      const runs = threadRuns(await this.client.threadProjection(thread.id, ["runs"])).filter((run) => run.status !== "rolled_back");
      if (wanted !== undefined) {
        const run = runs.find((candidate) => candidate.id === wanted);
        if (run === undefined || !isSettledRun(run.status)) throw new acp.RequestError(-32602, `Cursor ${cursorId} names a T3 run that is no longer in the thread.`);
        runId = run.id;
      } else {
        // Without a cursor: through the last run that has ended.
        runId = runs.filter((run) => isSettledRun(run.status)).at(-1)?.id;
      }
    } else if (wanted !== undefined) {
      throw new acp.RequestError(-32602, `Cursor ${cursorId} names a T3 run that is no longer in the thread.`);
    } else if (live === undefined) {
      throw new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`);
    }
    if (thread === undefined || runId === undefined) {
      // Nothing to copy yet: the fork is a new, empty session.
      const response = await this.createSession({ cwd: params.cwd, mcpServers: [] }, client);
      this.announceSession(response.sessionId);
      return { sessionId: response.sessionId, ...(response.configOptions === undefined ? {} : { configOptions: response.configOptions as acpUnstable.SessionConfigOption[] }) };
    }
    const targetThreadId = randomUUID();
    const title = live?.title ?? thread.title;
    info(`forking T3 thread ${thread.id} after run ${runId} into ${targetThreadId}`);
    await this.client.forkThread(thread.id, targetThreadId, runId, typeof title === "string" && title !== "" ? `${title} (fork)` : undefined);
    // The new session opens now, and session/load needs T3 to list it.
    const deadline = Date.now() + FORK_VISIBLE_TIMEOUT_MS;
    const listed = () =>
      this.client.shell().then(
        (next) => next.threads.some((candidate) => candidate.id === targetThreadId),
        () => false,
      );
    while (!(await listed())) {
      if (this.closed) throw new acp.RequestError(-32603, "The adapter is shutting down.");
      if (Date.now() >= deadline) throw new acp.RequestError(-32603, "T3 created the fork, but it didn't show up in time. Open it from the session list.");
      await pause(this.options.rollbackPollMs ?? 250);
    }
    this.listShell = undefined;
    // Active at once, as session/new is; the editor replays it with session/load to show its history.
    const response = await this.reopen({ sessionId: targetThreadId, cwd: params.cwd, mcpServers: [] }, client, "absorb");
    this.announceSession(targetThreadId);
    return { sessionId: targetThreadId, ...(response.configOptions == null ? {} : { configOptions: response.configOptions as acpUnstable.SessionConfigOption[] }) };
  }

  private ensureOpen(session: SessionState): void {
    if (session.closed) throw new acp.RequestError(-32603, "The session was closed.");
  }

  private cancel(params: acp.CancelNotification): void {
    const session = this.sessions.get(params.sessionId);
    if (session?.subagent !== undefined) {
      this.stopTask(session, session.subagent);
      return;
    }
    const active = session?.active;
    if (session === undefined || active === undefined) return;
    active.cancelRequested = true;
    if (active.runId !== undefined) {
      this.cancelRun(session, active);
      return;
    }
    // Nothing sent to T3 yet: end the prompt now rather than after the snapshot wait.
    if (!active.dispatched) {
      this.finish(session, active, "cancelled");
      return;
    }
    // Dispatch is in flight: stop the thread if T3 never reports the run.
    if (active.cancelFallback !== undefined) return;
    const timer = setTimeout(() => {
      if (active.runId !== undefined || active.outcome !== undefined || session.threadId === undefined) return;
      void this.client.stopThread(session.threadId).catch((error: unknown) => {
        warn(`could not stop the T3 thread: ${describeError(error)}`);
      });
    }, 2_000);
    timer.unref();
    active.cancelFallback = timer;
  }

  close(): void {
    this.closed = true;
    for (const session of [...this.sessions.values()]) this.closeSessionState(session, "The adapter is shutting down.");
    this.client.close();
  }
}
