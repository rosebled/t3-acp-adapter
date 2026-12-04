import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import * as acp from "@agentclientprotocol/sdk";

import { debug, describeError, info, warn } from "./log.js";
import { ServerAuth } from "./t3/auth.js";
import { T3Client, canonicalPath, findProjectForCwd, isActiveRunStatus, type ModelSelection, type T3Project } from "./t3/client.js";
import {
  DeltaTracker,
  approvalOptions,
  describeToolItem,
  planFromArtifact,
  planFromTurnItem,
  promptFromBlocks,
  toolCallIdFor,
  type T3TurnItem,
  type ToolCallDescriptor,
} from "./t3/map.js";
import type { RpcStream } from "./t3/socket.js";

type RunOutcome = "completed" | "failed" | "cancelled";

interface ApprovalState {
  requested: boolean;
  resolved: boolean;
}

interface ActivePrompt {
  readonly messageId: string;
  runId: string | undefined;
  runStatus: string | undefined;
  dispatched: boolean;
  cancelRequested: boolean;
  cancelFallback: NodeJS.Timeout | undefined;
  failureMessage: string | undefined;
  outcome: RunOutcome | undefined;
  readonly outcomePromise: Promise<RunOutcome>;
  readonly resolveOutcome: (outcome: RunOutcome) => void;
  readonly toolStates: Map<string, ToolCallDescriptor>;
  readonly deltas: Map<string, DeltaTracker>;
  readonly approvals: Map<string, ApprovalState>;
  seenAssistantText: boolean;
  lastAssistantMessage: { messageId: string; text: string } | undefined;
  notifications: Promise<void>;
  subscription: RpcStream | undefined;
  context: acp.AgentRequestContext<acp.PromptRequest> | undefined;
  snapshotSeen: boolean;
  snapshotResolve: (() => void) | undefined;
  /** Events that arrived before this prompt's run id was known; replayed once it is. */
  readonly early: Array<{ runId: string | undefined; event: Record<string, unknown> }>;
  /** Full-item fetches still in flight; awaited before the prompt returns. */
  readonly fetches: Set<Promise<void>>;
  readonly fetchedItems: Set<string>;
}

function createActivePrompt(messageId: string): ActivePrompt {
  let resolveOutcome: (outcome: RunOutcome) => void = () => {};
  const outcomePromise = new Promise<RunOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  return {
    messageId,
    runId: undefined,
    runStatus: undefined,
    dispatched: false,
    cancelRequested: false,
    cancelFallback: undefined,
    failureMessage: undefined,
    outcome: undefined,
    outcomePromise,
    resolveOutcome,
    toolStates: new Map(),
    deltas: new Map(),
    approvals: new Map(),
    seenAssistantText: false,
    lastAssistantMessage: undefined,
    notifications: Promise.resolve(),
    subscription: undefined,
    context: undefined,
    snapshotSeen: false,
    snapshotResolve: undefined,
    early: [],
    fetches: new Set(),
    fetchedItems: new Set(),
  };
}

interface SessionState {
  readonly sessionId: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly projectId: string;
  active: ActivePrompt | undefined;
}

export interface AgentOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly serverUrl?: string;
  readonly cliPath?: string;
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

function modelSelectionFrom(value: unknown): ModelSelection | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.instanceId !== "string" || typeof value.model !== "string") return undefined;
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

const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);

export class T3AcpAgent {
  private readonly auth: ServerAuth;
  private readonly client: T3Client;
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly options: AgentOptions = {}) {
    this.auth = new ServerAuth({ ...(options.serverUrl === undefined ? {} : { serverUrl: options.serverUrl }), ...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }) });
    this.client = new T3Client(this.auth);
  }

  app(): acp.AgentApp {
    const app = acp.agent({ name: "t3-acp-adapter" });
    app.onRequest(acp.methods.agent.initialize, (context) => this.initialize(context.params));
    app.onRequest(acp.methods.agent.session.new, (context) => this.newSession(context.params));
    app.onRequest(acp.methods.agent.session.prompt, (context) => this.prompt(context.params, context));
    app.onNotification(acp.methods.agent.session.cancel, (context) => this.cancel(context.params));
    return app;
  }

  private initialize(params: acp.InitializeRequest): acp.InitializeResponse {
    return {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
      },
      agentInfo: { name: "t3-acp-adapter", version: "0.1.0" },
    };
  }

  private async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    try {
      return await this.createSession(params);
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    }
  }

  private async createSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    const cwd = path.resolve(params.cwd);
    const canonicalCwd = await canonicalPath(cwd);
    const projects = await this.client.projects();
    const canonicalProjects: T3Project[] = [];
    for (const project of projects) {
      canonicalProjects.push({ ...project, workspaceRoot: await canonicalPath(project.workspaceRoot) });
    }
    const project = findProjectForCwd(canonicalProjects, canonicalCwd);
    if (project === undefined) {
      throw new acp.RequestError(
        -32602,
        `No T3 project contains ${cwd}. Add this folder as a project in T3 Code, then start a new session.`,
      );
    }
    const settings = await this.client.settings();
    const modelSelection = await this.resolveModelSelection(project, settings);
    const runtimeMode = typeof settings.defaultRuntimeMode === "string" && RUNTIME_MODES.has(settings.defaultRuntimeMode)
      ? settings.defaultRuntimeMode
      : "full-access";
    const threadId = await this.client.createThread({
      projectId: project.id,
      title: path.basename(cwd) || "ACP session",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
    });
    const sessionId = threadId;
    this.sessions.set(sessionId, {
      sessionId,
      threadId,
      cwd,
      projectId: project.id,
      active: undefined,
    });
    info(`session ${sessionId} uses project "${project.title}" (${project.id})`);
    return { sessionId };
  }

  private async resolveModelSelection(
    project: T3Project,
    settings: { defaultModelSelection?: ModelSelection | null; fallbackModelSelection?: ModelSelection | null },
  ): Promise<ModelSelection> {
    const provider = this.options.provider;
    const model = this.options.model;
    if (provider !== undefined || model !== undefined) {
      if (provider === undefined || model === undefined) {
        throw new acp.RequestError(-32602, "Pass both --provider and --model to override the T3 model.");
      }
      return { instanceId: provider, model };
    }
    const candidates = [project.defaultModelSelection, settings.defaultModelSelection, settings.fallbackModelSelection];
    for (const candidate of candidates) {
      const selection = modelSelectionFrom(candidate);
      if (selection !== undefined) return selection;
    }
    throw new acp.RequestError(
      -32602,
      "T3 has no default model for this project. Start a thread in T3 Code once to choose one, or run t3-acp-adapter with --provider and --model.",
    );
  }

  private async prompt(params: acp.PromptRequest, context: acp.AgentRequestContext<acp.PromptRequest>): Promise<acp.PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session === undefined) {
      throw new acp.RequestError(-32602, `Unknown session ${params.sessionId}.`);
    }
    if (session.active !== undefined) {
      throw new acp.RequestError(-32603, "A T3 run is already active in this session.");
    }
    const text = promptFromBlocks(params.prompt, readSavedFile);
    if (text.trim().length === 0) {
      throw new acp.RequestError(-32602, "The prompt contains no text.");
    }

    const active = createActivePrompt(randomUUID());
    active.context = context;
    session.active = active;
    let queue = false;

    try {
      const snapshotArrived = new Promise<void>((resolve) => {
        active.snapshotResolve = resolve;
      });
      const stream = await this.client.subscribeThread(session.threadId, (values) => {
        this.handleValues(session, active, values, context, (snapshotRuns) => {
          queue = snapshotRuns;
        });
      });
      active.subscription = stream;
      // If the subscription ends (T3 restarted, connection lost) the run's end will never arrive.
      void stream.done.then(
        () => this.failIfOpen(session, active, "The connection to T3 ended before the run finished."),
        (error: unknown) => this.failIfOpen(session, active, `The connection to T3 failed: ${describeError(error)}`),
      );
      let snapshotTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        snapshotArrived,
        active.outcomePromise,
        new Promise<void>((resolve) => {
          snapshotTimer = setTimeout(resolve, 10_000);
          snapshotTimer.unref();
        }),
      ]);
      clearTimeout(snapshotTimer);
      if (active.cancelRequested && active.outcome === undefined) {
        this.finish(session, active, "cancelled");
      }
      if (active.outcome === undefined) {
        // Set before awaiting, so a cancel during the dispatch call arms the stop fallback.
        active.dispatched = true;
        await this.client.dispatchMessage(session.threadId, text, { messageId: active.messageId, queue });
        debug(`dispatched ${active.messageId} (${queue ? "queued" : "starting"})`);
      }
      const outcome = await active.outcomePromise;
      while (active.fetches.size > 0) await Promise.allSettled([...active.fetches]);
      await active.notifications;
      if (outcome === "failed") {
        throw new acp.RequestError(-32603, active.failureMessage ?? "The T3 run failed.");
      }
      if (outcome === "cancelled") return { stopReason: "cancelled" };
      return { stopReason: "end_turn" };
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(-32603, describeError(error));
    } finally {
      active.subscription?.interrupt();
      if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
      session.active = undefined;
    }
  }

  private handleValues(
    session: SessionState,
    active: ActivePrompt,
    values: ReadonlyArray<unknown>,
    context: acp.AgentRequestContext<acp.PromptRequest>,
    onSnapshot: (queue: boolean) => void,
  ): void {
    for (const value of values) {
      if (active.outcome !== undefined) return;
      if (!isObject(value)) continue;
      if (value.kind === "snapshot") {
        const projection = value.projection;
        if (isObject(projection)) {
          const runs = Array.isArray(projection.runs) ? projection.runs : [];
          const hasActiveRun = runs.some((run) => isObject(run) && isActiveRunStatus(run.status));
          onSnapshot(hasActiveRun);
          for (const run of runs) {
            if (!isObject(run)) continue;
            if (run.userMessageId === active.messageId && typeof run.id === "string") {
              this.learnRun(session, active, run.id, run.status, context);
            }
          }
          active.snapshotSeen = true;
          active.snapshotResolve?.();
        }
        continue;
      }
      if (value.kind === "event" && isObject(value.event)) {
        this.handleEvent(session, active, value.event, context);
        continue;
      }
      if (value.kind === "unknown-event") {
        debug(`ignored unknown T3 thread event ${String(value.eventType)}`);
        continue;
      }
      if (value.kind !== "synchronized") {
        debug("ignored an unknown T3 thread stream item");
      }
    }
  }

  private handleEvent(
    session: SessionState,
    active: ActivePrompt,
    event: Record<string, unknown>,
    context: acp.AgentRequestContext<acp.PromptRequest>,
  ): void {
    const type = typeof event.type === "string" ? event.type : "";
    const payload = event.payload;
    const eventRunId = typeof event.runId === "string" ? event.runId : undefined;
    switch (type) {
      case "message.updated": {
        if (!isObject(payload)) return;
        if (payload.id === active.messageId && typeof payload.runId === "string") {
          this.learnRun(session, active, payload.runId, undefined, context);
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
        if (runId !== undefined) this.learnRun(session, active, runId, payload.status, context);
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
        this.handleRunEvent(session, active, type, payload, context);
        return;
      }
      case "runtime-request.updated": {
        if (!isObject(payload) || typeof payload.id !== "string") return;
        if (payload.status !== "pending") {
          const approval = active.approvals.get(payload.id);
          if (approval !== undefined) approval.resolved = true;
          else active.approvals.set(payload.id, { requested: false, resolved: true });
        }
        return;
      }
      case "thread.created":
      case "thread.updated":
        return;
      default:
        debug(`ignored unknown T3 event ${type}`);
    }
  }

  private handleRunEvent(
    session: SessionState,
    active: ActivePrompt,
    type: string,
    payload: unknown,
    context: acp.AgentRequestContext<acp.PromptRequest>,
  ): void {
    if (type === "plan.updated") {
      const plan = planFromArtifact(payload);
      if (plan !== undefined) this.notifyUpdate(session, active, context, { sessionUpdate: "plan", entries: plan.entries });
      return;
    }
    if (isObject(payload)) this.handleTurnItem(session, active, payload as T3TurnItem, context);
  }

  private replayEarly(session: SessionState, active: ActivePrompt, context: acp.AgentRequestContext<acp.PromptRequest>): void {
    const early = active.early.splice(0);
    for (const { runId, event } of early) {
      if (runId !== undefined && runId !== active.runId) continue;
      this.handleRunEvent(session, active, String(event.type), event.payload, context);
    }
  }

  private failIfOpen(session: SessionState, active: ActivePrompt, message: string): void {
    if (active.outcome !== undefined) return;
    active.failureMessage = message;
    this.finish(session, active, "failed");
  }

  /** Every way T3 can reveal this prompt's run (snapshot, message, run events) goes through here. */
  private learnRun(
    session: SessionState,
    active: ActivePrompt,
    runId: string,
    status: unknown,
    context: acp.AgentRequestContext<acp.PromptRequest>,
  ): void {
    if (active.runId !== undefined && active.runId !== runId) return;
    const learned = active.runId === undefined;
    active.runId = runId;
    if (typeof status === "string") active.runStatus = status;
    const outcome = terminalOutcome(status);
    if (learned) {
      if (active.cancelRequested) {
        // Cancel arrived before T3 reported the run: cancel it now that it has an id.
        if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
        active.cancelFallback = undefined;
        if (outcome === undefined) this.cancelRun(session, active);
      }
      this.replayEarly(session, active, context);
    }
    if (outcome !== undefined) this.finish(session, active, outcome);
  }

  /** Queued runs need `queued-run.cancel`; T3 rejects `run.interrupt` until a run has started. */
  private cancelRun(session: SessionState, active: ActivePrompt, attempt = 0): void {
    const runId = active.runId;
    if (runId === undefined || active.outcome !== undefined) return;
    const queued = active.runStatus === "queued";
    const primary = queued ? this.client.cancelQueuedRun(session.threadId, runId) : this.client.interruptRun(session.threadId, runId);
    void primary
      .catch(() => (queued ? this.client.interruptRun(session.threadId, runId) : this.client.cancelQueuedRun(session.threadId, runId)))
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
  private fetchFullItem(session: SessionState, active: ActivePrompt, item: T3TurnItem): void {
    const wanted =
      (item.type === "file_change" && item.oldStr === undefined) ||
      ((item.type === "command_execution" || item.type === "dynamic_tool") &&
        (item as { outputOmitted?: unknown }).outputOmitted === true);
    if (!wanted || typeof item.id !== "string") return;
    if (item.status !== "completed" && item.status !== "failed") return;
    const key = `${item.id}:${item.status}`;
    if (active.fetchedItems.has(key)) return;
    active.fetchedItems.add(key);
    const context = active.context;
    if (context === undefined) return;
    const itemId = item.id;
    const fetch: Promise<void> = this.client
      .turnItem(session.threadId, itemId)
      .then((full) => {
        if (isObject(full) && full.id === itemId) this.sendTool(session, active, context, full as T3TurnItem);
      })
      .catch((error: unknown) => {
        debug(`could not fetch turn item ${itemId}: ${describeError(error)}`);
      })
      .finally(() => {
        active.fetches.delete(fetch);
      });
    active.fetches.add(fetch);
  }

  private handleTurnItem(
    session: SessionState,
    active: ActivePrompt,
    item: T3TurnItem,
    context: acp.AgentRequestContext<acp.PromptRequest>,
  ): void {
    switch (item.type) {
      case "assistant_message": {
        if (typeof item.text !== "string") return;
        const key = item.id ?? item.type;
        let tracker = active.deltas.get(key);
        if (tracker === undefined) {
          tracker = new DeltaTracker();
          active.deltas.set(key, tracker);
        }
        const delta = tracker.update(item.text);
        if (delta.length === 0) return;
        active.seenAssistantText = true;
        this.notifyUpdate(session, active, context, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
          ...(typeof item.id === "string" ? { messageId: item.id } : {}),
        });
        return;
      }
      case "reasoning": {
        if (typeof item.text !== "string") return;
        const key = item.id ?? "reasoning";
        let tracker = active.deltas.get(key);
        if (tracker === undefined) {
          tracker = new DeltaTracker();
          active.deltas.set(key, tracker);
        }
        const delta = tracker.update(item.text);
        if (delta.length === 0) return;
        this.notifyUpdate(session, active, context, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta },
          ...(typeof item.id === "string" ? { messageId: item.id } : {}),
        });
        return;
      }
      case "error": {
        const failure = isObject(item) && isObject((item as { failure?: unknown }).failure) ? (item as { failure: Record<string, unknown> }).failure : undefined;
        if (failure !== undefined && typeof failure.message === "string") active.failureMessage = failure.message;
        return;
      }
      case "approval_request": {
        this.sendTool(session, active, context, item);
        this.handleApproval(session, active, item, context);
        return;
      }
      case "todo_list": {
        const plan = planFromTurnItem(item);
        if (plan !== undefined) this.notifyUpdate(session, active, context, { sessionUpdate: "plan", entries: plan.entries });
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
      case "subagent":
      case "user_input_request":
      case "proposed_plan":
      case "secret_request":
      case "link_request":
      case "feedback_request":
        return;
      default: {
        this.sendTool(session, active, context, item);
        this.fetchFullItem(session, active, item);
      }
    }
  }

  private sendTool(
    session: SessionState,
    active: ActivePrompt,
    context: acp.AgentRequestContext<acp.PromptRequest>,
    item: T3TurnItem,
  ): void {
    const descriptor = describeToolItem(item, session.cwd);
    if (descriptor === undefined) {
      if (typeof item.type === "string") debug(`ignored unsupported turn item ${item.type}`);
      return;
    }
    const previous = active.toolStates.get(descriptor.toolCallId);
    active.toolStates.set(descriptor.toolCallId, descriptor);
    if (previous === undefined) {
      this.notifyUpdate(session, active, context, {
        sessionUpdate: "tool_call",
        toolCallId: descriptor.toolCallId,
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
    if (!contentChanged && !locationsChanged && previous.status === descriptor.status && previous.title === descriptor.title) {
      return;
    }
    this.notifyUpdate(session, active, context, {
      sessionUpdate: "tool_call_update",
      toolCallId: descriptor.toolCallId,
      status: descriptor.status,
      title: descriptor.title,
      ...(contentChanged && descriptor.content !== undefined ? { content: [...descriptor.content] } : {}),
      ...(locationsChanged && descriptor.locations !== undefined ? { locations: [...descriptor.locations] } : {}),
      ...(descriptor.rawOutput === undefined ? {} : { rawOutput: descriptor.rawOutput }),
    });
  }

  private handleApproval(
    session: SessionState,
    active: ActivePrompt,
    item: T3TurnItem,
    context: acp.AgentRequestContext<acp.PromptRequest>,
  ): void {
    const requestId = item.requestId;
    if (typeof requestId !== "string") return;
    let state = active.approvals.get(requestId);
    if (state === undefined) {
      state = { requested: false, resolved: false };
      active.approvals.set(requestId, state);
    }
    if (state.requested || state.resolved) return;
    // Already answered elsewhere (T3's web or mobile app), or replayed from history.
    if (item.status !== undefined && item.status !== "pending" && item.status !== "waiting" && item.status !== "running") return;
    state.requested = true;

    const descriptor = describeToolItem(item, session.cwd);
    if (descriptor === undefined) return;
    const { options, decisionByOptionId } = approvalOptions(item);
    const toolCall: acp.ToolCallUpdate = {
      toolCallId: descriptor.toolCallId,
      title: descriptor.title,
      kind: descriptor.kind,
      status: "pending",
      ...(descriptor.content === undefined ? {} : { content: [...descriptor.content] }),
      rawInput: descriptor.rawInput,
    };
    // The tool_call notification must reach the editor before a prompt that refers to it.
    void active.notifications
      .then(() => {
        // Answered elsewhere, or the prompt ended, while earlier updates were being sent.
        if (state?.resolved === true || active.outcome !== undefined) return undefined;
        return context.client.request(acp.methods.client.session.requestPermission, { sessionId: session.sessionId, toolCall, options });
      })
      .then(async (response) => {
        if (response === undefined || state?.resolved === true || active.outcome !== undefined) return;
        if (response.outcome.outcome === "cancelled") {
          await this.respondToApproval(session, active, requestId, "cancel");
          return;
        }
        const decision = decisionByOptionId.get(response.outcome.optionId);
        if (decision === undefined) {
          warn(`the editor selected an unknown permission option ${response.outcome.optionId}; declining`);
          await this.respondToApproval(session, active, requestId, "decline");
          return;
        }
        await this.respondToApproval(session, active, requestId, decision);
      })
      .catch(async (error: unknown) => {
        warn(`permission prompt failed: ${describeError(error)}`);
        if (active.outcome !== undefined) return;
        // Otherwise the T3 run would wait on this approval forever.
        await this.respondToApproval(session, active, requestId, "decline");
      });
  }

  private async respondToApproval(
    session: SessionState,
    active: ActivePrompt,
    requestId: string,
    decision: string,
  ): Promise<void> {
    const state = active.approvals.get(requestId);
    if (state?.resolved === true) return;
    if (state !== undefined) state.resolved = true;
    try {
      await this.client.respondToRuntimeRequest(session.threadId, requestId, decision);
    } catch (error) {
      warn(`could not answer T3 approval ${requestId}: ${describeError(error)}`);
    }
  }

  private notifyUpdate(
    session: SessionState,
    active: ActivePrompt,
    context: acp.AgentRequestContext<acp.PromptRequest>,
    update: acp.SessionUpdate,
  ): void {
    const notification: acp.SessionNotification = { sessionId: session.sessionId, update };
    active.notifications = active.notifications
      .then(() => context.client.notify(acp.methods.client.session.update, notification))
      .catch((error: unknown) => {
        warn(`could not send an ACP update: ${describeError(error)}`);
      });
  }

  private finish(session: SessionState, active: ActivePrompt, outcome: RunOutcome): void {
    if (active.outcome !== undefined) return;
    if (active.cancelRequested) outcome = "cancelled";
    active.outcome = outcome;
    if (active.cancelFallback !== undefined) clearTimeout(active.cancelFallback);
    active.cancelFallback = undefined;
    if (outcome === "completed" && !active.seenAssistantText && active.lastAssistantMessage !== undefined) {
      const message = active.lastAssistantMessage;
      const tracker = new DeltaTracker();
      active.deltas.set(message.messageId, tracker);
      const delta = tracker.update(message.text);
      if (delta.length > 0 && active.context !== undefined) {
        this.notifyUpdate(session, active, active.context, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
          messageId: message.messageId,
        });
      }
    }
    info(`run finished: ${outcome}`);
    active.resolveOutcome(outcome);
  }

  private cancel(params: acp.CancelNotification): void {
    const session = this.sessions.get(params.sessionId);
    const active = session?.active;
    if (session === undefined || active === undefined) return;
    active.cancelRequested = true;
    if (active.runId !== undefined) {
      this.cancelRun(session, active);
      return;
    }
    // Not dispatched yet: prompt() sees cancelRequested and ends without sending anything.
    if (!active.dispatched || active.cancelFallback !== undefined) return;
    const timer = setTimeout(() => {
      if (active.runId !== undefined || active.outcome !== undefined) return;
      void this.client.stopThread(session.threadId).catch((error: unknown) => {
        warn(`could not stop the T3 thread: ${describeError(error)}`);
      });
    }, 2_000);
    timer.unref();
    active.cancelFallback = timer;
  }

  close(): void {
    this.client.close();
  }
}
