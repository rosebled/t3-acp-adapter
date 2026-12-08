import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { debug, describeError, info } from "../log.js";
import type { ServerAuth } from "./auth.js";
import type { T3ProviderCatalog } from "./commands.js";
import type { ImageUpload } from "./map.js";
import type { T3Provider } from "./models.js";
import type { T3Health } from "./health.js";
import { RpcTransportError, T3RpcSocket, type RpcStream } from "./socket.js";

export interface ModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: unknown;
}

export interface T3Project {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

export interface T3Settings {
  /** Per-project settings keyed by project id; T3 moved project default models here from the project record. */
  readonly projectSettingsOverrides?: Readonly<
    Record<string, { readonly defaultModelSelection?: ModelSelection | null; readonly defaultRuntimeMode?: string } | null>
  > | null;
  /** True once T3 has moved legacy per-project settings into projectSettingsOverrides; the project record is then ignored. */
  readonly projectSettingsFolded?: boolean;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly fallbackModelSelection?: ModelSelection | null;
  readonly defaultRuntimeMode?: string;
}

/** A thread as T3's sidebar lists it (the shell snapshot); only the fields the adapter reads. */
export interface T3ThreadShell {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly modelSelection?: ModelSelection | null;
  readonly runtimeMode?: string;
  readonly worktreePath?: string | null;
  readonly lineage?: {
    readonly parentThreadId?: string | null;
    readonly relationshipToParent?: string | null;
    readonly sideChat?: boolean;
    readonly workflowStep?: boolean;
  } | null;
  readonly latestUserMessageAt?: string | null;
  /** The run going on now, if any. */
  readonly activeRunId?: string | null;
  readonly updatedAt?: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

export interface T3Shell {
  readonly projects: T3Project[];
  /** Live and archived threads; check `archivedAt` and `deletedAt`. */
  readonly threads: T3ThreadShell[];
}

/** Subagents, side chats and workflow steps live inside another thread in T3, never in thread lists. */
export function isListedThread(thread: T3ThreadShell): boolean {
  const lineage = thread.lineage;
  if (lineage == null) return true;
  return lineage.relationshipToParent !== "subagent" && lineage.sideChat !== true && lineage.workflowStep !== true;
}

export interface ThreadCreateInput {
  /** The id to create the thread with; random when absent. */
  readonly threadId?: string;
  readonly projectId: string;
  readonly title: string;
  /** The title was chosen by a person, so T3 must not replace it with a generated one. */
  readonly titleRenamed?: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  /** The folder the thread runs in when it isn't the project's root. */
  readonly worktreePath?: string;
}

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface T3StreamHandle {
  readonly done: Promise<void>;
  interrupt(): void;
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function isActiveRunStatus(status: unknown): boolean {
  return typeof status === "string" && ACTIVE_RUN_STATUSES.has(status);
}

/** Picks the project whose workspace root equals `cwd` or contains it, preferring the deepest root. */
export function findProjectForCwd(projects: ReadonlyArray<T3Project>, cwd: string): T3Project | undefined {
  const resolvedCwd = path.resolve(cwd);
  const candidates: Array<{ project: T3Project; root: string }> = [];
  for (const project of projects) {
    if (project.deletedAt != null) continue;
    const root = path.resolve(project.workspaceRoot);
    const matches = resolvedCwd === root || resolvedCwd.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
    if (matches) candidates.push({ project, root });
  }
  candidates.sort((left, right) => right.root.length - left.root.length);
  return candidates[0]?.project;
}

/** Realpath where possible so a symlinked folder still matches the project T3 registered. */
export async function canonicalPath(input: string): Promise<string> {
  try {
    return await fs.realpath(input);
  } catch {
    return path.resolve(input);
  }
}

/** The folder's real path, or undefined when it doesn't exist (or can't be read). */
export async function existingPath(input: string): Promise<string | undefined> {
  try {
    return await fs.realpath(input);
  } catch {
    return undefined;
  }
}

export class T3Client {
  private socket: T3RpcSocket | undefined;
  private connecting: Promise<T3RpcSocket> | undefined;

  private health: T3Health | undefined;

  constructor(private readonly auth: ServerAuth) {}

  /** Reports T3 changes the adapter can't follow (refused requests, unreadable frames) to `health`. */
  watchHealth(health: T3Health): void {
    this.health = health;
  }

  get serverUrl(): string {
    return this.auth.serverUrl;
  }

  connect(): Promise<T3RpcSocket> {
    if (this.socket?.isOpen === true) return Promise.resolve(this.socket);
    // Concurrent callers share one attempt so no second socket is opened and orphaned.
    this.connecting ??= this.openSocket().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async openSocket(): Promise<T3RpcSocket> {
    this.socket?.close();
    this.socket = undefined;
    const ticket = await this.auth.websocketTicket();
    const socket = new T3RpcSocket(T3RpcSocket.urlFor(this.auth.serverUrl, ticket), {
      onUnreadableFrame: () => this.health?.unreadableFrame(),
    });
    try {
      await socket.open();
    } catch (error) {
      // T3 refuses the upgrade outright when it moved to another protocol; say so plainly.
      const reason = await this.health?.explainConnectFailure().catch(() => undefined);
      if (reason !== undefined) throw new RpcTransportError(reason);
      throw error;
    }
    this.socket = socket;
    debug("connected to the T3 server");
    return socket;
  }

  close(): void {
    this.socket?.close();
    this.socket = undefined;
  }

  private async rpc<T>(tag: string, payload: unknown): Promise<T> {
    const socket = await this.connect();
    try {
      return await socket.request<T>(tag, payload);
    } catch (error) {
      // A closed socket is retried once on a fresh ticket.
      if (this.socket === socket && !socket.isOpen) {
        this.socket = undefined;
        const retry = await this.connect();
        return await retry.request<T>(tag, payload).catch((retryError: unknown) => {
          throw this.noteRefusal(retryError, tag, payload);
        });
      }
      throw this.noteRefusal(error, tag, payload);
    }
  }

  async stream(tag: string, payload: unknown, onValues: (values: ReadonlyArray<unknown>) => void): Promise<RpcStream> {
    const socket = await this.connect();
    const stream = socket.stream(tag, payload, onValues);
    return {
      requestId: stream.requestId,
      interrupt: () => stream.interrupt(),
      done: stream.done.catch((error: unknown) => {
        throw this.noteRefusal(error, tag, payload);
      }),
    };
  }

  /** Tells the health check when T3 refused a request because T3 changed; hands the error back. */
  private noteRefusal(error: unknown, tag: string, payload: unknown): unknown {
    if (error instanceof RpcTransportError && error.incompatible !== undefined) {
      const command = typeof payload === "object" && payload !== null ? (payload as { type?: unknown }).type : undefined;
      this.health?.rejected(tag, error.incompatible, tag === "orchestration.dispatchCommand" && typeof command === "string" ? command : undefined);
    }
    return error;
  }

  async dispatch(command: Record<string, unknown>): Promise<number> {
    const result = await this.rpc<{ sequence?: unknown }>("orchestration.dispatchCommand", command);
    return typeof result.sequence === "number" ? result.sequence : 0;
  }

  async createThread(input: ThreadCreateInput): Promise<string> {
    const threadId = input.threadId ?? randomUUID();
    const commandId = randomUUID();
    await this.dispatch({
      type: "thread.create",
      commandId,
      threadId,
      projectId: input.projectId,
      title: input.title,
      ...(input.titleRenamed === true ? { titleRenamed: true } : {}),
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    info(`created T3 thread ${threadId}`);
    return threadId;
  }

  /** Sends a message; its images are uploaded to T3 first, then attached by the ids T3 gives them. */
  async dispatchMessage(
    threadId: string,
    text: string,
    options: { messageId: string; queue: boolean; images?: ReadonlyArray<ImageUpload>; context?: unknown },
  ): Promise<void> {
    let attachments: unknown[] = [];
    if (options.images !== undefined && options.images.length > 0) {
      const result = await this.rpc<{ attachments?: unknown }>("assets.persistChatAttachments", {
        threadId,
        messageId: options.messageId,
        attachments: options.images,
      });
      if (!Array.isArray(result.attachments) || result.attachments.length !== options.images.length) {
        throw new Error("T3 didn't store the prompt's images.");
      }
      attachments = result.attachments;
    }
    await this.dispatch({
      type: "message.dispatch",
      commandId: randomUUID(),
      threadId,
      messageId: options.messageId,
      text,
      ...(options.context !== undefined ? { context: options.context } : {}),
      attachments,
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: options.queue ? "queue_after_active" : "start_immediately" },
    });
  }

  /** Record slices of a thread (runs, messages, checkpoints, …) next to its `thread` row. */
  async threadProjection(threadId: string, fields: ReadonlyArray<string>): Promise<unknown> {
    return this.rpc<unknown>("orchestration.getThreadProjection", { threadId, fields });
  }

  /** Rewinds a thread to a checkpoint; returns the command id T3 reports a failure under. */
  async rollbackThread(threadId: string, scopeId: string, checkpointId: string, restoreFiles: boolean): Promise<string> {
    const commandId = randomUUID();
    await this.dispatch({ type: "checkpoint.rollback", restoreFiles, commandId, threadId, scopeId, checkpointId });
    return commandId;
  }

  /** Copies a thread up to and including `runId` into a new thread `targetThreadId`. */
  async forkThread(sourceThreadId: string, targetThreadId: string, runId: string, title: string | undefined): Promise<void> {
    await this.dispatch({
      type: "thread.fork",
      commandId: randomUUID(),
      createdBy: "user",
      creationSource: "web",
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "run", runId },
      ...(title === undefined ? {} : { title }),
    });
  }

  async interruptRun(threadId: string, runId: string, reason = "Cancelled from the editor"): Promise<void> {
    await this.dispatch({
      type: "run.interrupt",
      commandId: randomUUID(),
      threadId,
      runId,
      reason,
    });
  }

  async cancelQueuedRun(threadId: string, runId: string): Promise<void> {
    await this.dispatch({ type: "queued-run.cancel", commandId: randomUUID(), threadId, runId });
  }

  /** Stops a subagent task of `runId` in parent thread `threadId`. */
  async stopSubagent(threadId: string, runId: string, subagentId: string): Promise<void> {
    await this.dispatch({ type: "subagent.stop", commandId: randomUUID(), threadId, runId, subagentId });
  }

  async stopThread(threadId: string, reason = "Cancelled from the editor"): Promise<void> {
    await this.dispatch({
      type: "thread.stop",
      commandId: randomUUID(),
      threadId,
      reason,
    });
  }

  async respondToRuntimeRequest(
    threadId: string,
    requestId: string,
    decision: string,
  ): Promise<void> {
    await this.dispatch({
      type: "runtime-request.respond",
      commandId: randomUUID(),
      threadId,
      requestId,
      decision,
    });
  }

  /** Answers an agent's question, keyed by question id, as T3's own app does. */
  async answerUserInput(threadId: string, requestId: string, answers: Record<string, string | string[]>): Promise<void> {
    await this.dispatch({
      type: "runtime-request.respond",
      commandId: randomUUID(),
      threadId,
      requestId,
      answers,
    });
  }

  /** The full turn item; subscriptions omit file-change text and command output. */
  async turnItem(threadId: string, itemId: string): Promise<unknown> {
    const result = await this.rpc<{ item?: unknown }>("orchestration.getTurnItem", { threadId, itemId });
    return result?.item ?? undefined;
  }

  /**
   * An image attached to a message, as ACP image content; undefined when T3 no longer has it.
   * The whole lookup gives up after 15 seconds, or when `signal` aborts.
   */
  async attachmentImage(
    attachmentId: string,
    mimeType?: string,
    signal?: AbortSignal,
  ): Promise<{ type: "image"; data: string; mimeType: string } | undefined> {
    const deadline = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal === undefined ? [] : [signal])]);
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error("image fetch stopped"));
      if (deadline.aborted) fail();
      else deadline.addEventListener("abort", fail, { once: true });
    });
    aborted.catch(() => {});
    const { relativeUrl } = await Promise.race([
      this.rpc<{ relativeUrl: string }>("assets.createUrl", {
        resource: { _tag: "attachment", attachmentId, disposition: "inline", ...(mimeType === undefined ? {} : { mimeType }) },
      }),
      aborted,
    ]);
    // The URL is signed, so it needs no credentials.
    const response = await fetch(new URL(relativeUrl, this.auth.serverUrl), { signal: deadline });
    if (!response.ok) return undefined;
    const type = (response.headers.get("content-type") ?? mimeType ?? "").split(";")[0]!.trim().toLowerCase();
    if (!type.startsWith("image/")) return undefined;
    return { type: "image", data: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType: type };
  }

  /** The provider's slash commands and skills, with its snapshot for `cwd` (T3 scans the folder if needed). */
  async providerCatalog(instanceId: string, cwd: string): Promise<T3ProviderCatalog | undefined> {
    const result = await this.rpc<{ providers?: unknown }>("server.refreshProviders", { instanceId, cwd });
    const providers = Array.isArray(result?.providers) ? (result.providers as Array<{ instanceId?: unknown } & T3ProviderCatalog>) : [];
    return providers.find((provider) => provider.instanceId === instanceId);
  }

  /** Renames the thread as T3's own rename does, which also stops T3 generating a title for it. */
  async setThreadTitle(threadId: string, title: string): Promise<void> {
    await this.dispatch({ type: "thread.metadata.update", commandId: randomUUID(), threadId, title });
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.dispatch({ type: "thread.archive", commandId: randomUUID(), threadId });
  }

  subscribeThread(threadId: string, onValues: (values: ReadonlyArray<unknown>) => void): Promise<RpcStream> {
    return this.stream("orchestration.subscribeThread", { threadId }, onValues);
  }

  private async authorizedFetch(pathname: string, init: RequestInit = {}): Promise<Response> {
    const headers = await this.auth.headers();
    let response = await fetch(`${this.auth.serverUrl}${pathname}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
    if (response.status === 401 || response.status === 403) {
      await this.auth.invalidate();
      const retryHeaders = await this.auth.headers();
      response = await fetch(`${this.auth.serverUrl}${pathname}`, { ...init, headers: { ...retryHeaders, ...(init.headers ?? {}) } });
    }
    return response;
  }

  async projects(): Promise<T3Project[]> {
    try {
      const response = await this.authorizedFetch("/api/projects");
      if (response.ok) {
        const body = (await response.json()) as { projects?: unknown };
        if (Array.isArray(body.projects)) return body.projects as T3Project[];
      } else {
        debug(`GET /api/projects returned ${response.status}; reading the shell snapshot instead`);
      }
    } catch (error) {
      debug(`GET /api/projects failed: ${describeError(error)}`);
    }
    return this.projectsFromShell();
  }

  private async projectsFromShell(): Promise<T3Project[]> {
    return (await this.shell()).projects;
  }

  /** Projects and threads from one shell snapshot, the list T3's own sidebar starts from. */
  async shell(): Promise<T3Shell> {
    const values: unknown[] = [];
    let snapshotResolve: (() => void) | undefined;
    const snapshotArrived = new Promise<void>((resolve) => {
      snapshotResolve = resolve;
    });
    const stream = await this.stream("orchestration.subscribeShell", {}, (chunk) => {
      values.push(...chunk);
      if (values.some((item) => (item as { kind?: unknown }).kind === "snapshot")) snapshotResolve?.();
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 15_000);
      timer.unref();
    });
    // Ending early (closed socket or server error) must not wait out the timeout or go unobserved.
    const ended = stream.done.then(
      () => undefined,
      (error: unknown) => debug(`shell subscription failed: ${describeError(error)}`),
    );
    await Promise.race([snapshotArrived, timeout, ended]);
    clearTimeout(timer);
    stream.interrupt();
    const snapshot = values.find((item) => (item as { kind?: unknown }).kind === "snapshot") as
      | { snapshot?: { projects?: unknown; threads?: unknown; archivedThreads?: unknown } }
      | undefined;
    if (snapshot?.snapshot === undefined) throw new Error("T3 did not send its thread list.");
    const { projects, threads, archivedThreads } = snapshot.snapshot;
    const isThread = (value: unknown): value is T3ThreadShell =>
      typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string" && typeof (value as { projectId?: unknown }).projectId === "string";
    return {
      projects: Array.isArray(projects) ? (projects as T3Project[]) : [],
      threads: [...(Array.isArray(threads) ? threads : []), ...(Array.isArray(archivedThreads) ? archivedThreads : [])].filter(isThread),
    };
  }

  async settings(): Promise<T3Settings> {
    return (await this.config()).settings;
  }

  /** Settings plus the provider instances (accounts) and their models, in one call. */
  async config(): Promise<{ settings: T3Settings; providers: T3Provider[] }> {
    const config = await this.rpc<{ settings?: T3Settings; providers?: unknown }>("server.getConfig", {});
    const providers = Array.isArray(config?.providers)
      ? (config.providers as unknown[]).filter(
          (provider): provider is T3Provider =>
            typeof provider === "object" && provider !== null && typeof (provider as { instanceId?: unknown }).instanceId === "string",
        )
      : [];
    return { settings: config?.settings ?? {}, providers };
  }

  async setThreadModel(threadId: string, modelSelection: ModelSelection): Promise<void> {
    await this.dispatch({ type: "thread.model-selection.set", commandId: randomUUID(), threadId, modelSelection });
  }

  async setThreadRuntimeMode(threadId: string, runtimeMode: string): Promise<void> {
    await this.dispatch({
      type: "thread.runtime-mode.set",
      commandId: randomUUID(),
      threadId,
      runtimeMode,
    });
  }
}
