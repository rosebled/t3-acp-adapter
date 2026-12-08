import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import * as acp from "@agentclientprotocol/sdk";

import { T3AcpAgent, type T3Api } from "../src/agent.js";
import type { GitRunner, UpdateCheckOptions } from "../src/update.js";
import type { T3ProviderCatalog } from "../src/t3/commands.js";
import type { ImageUpload } from "../src/t3/map.js";
import { claimRejected, recordRejected, rejectedFolder } from "../src/t3/rejected.js";
import { offerEdits, reviewFolder } from "../src/devin/review.js";
import type { RpcStream } from "../src/t3/socket.js";

const THREAD = "thread-1";

// Keeps the adapter's review and rejected-edit folders out of the real config folder.
process.env.XDG_CONFIG_HOME = mkdtempSync(path.join(os.tmpdir(), "t3-acp-agent-config-"));

interface Subscription {
  readonly threadId: string;
  readonly onValues: (values: ReadonlyArray<unknown>) => void;
  readonly fail: (error: Error) => void;
  interrupted: boolean;
}

/** A scripted T3 server: tests push thread events and react to dispatched commands. */
class FakeT3 {
  readonly workspace = mkdtempSync(path.join(os.tmpdir(), "t3-acp-agent-test-"));
  readonly subscriptions: Subscription[] = [];
  /** Stored image bytes (base64) by attachment id, and the fetches the adapter made. */
  readonly images = new Map<string, string>();
  readonly imageFetches: string[] = [];
  imageGate: Promise<void> = Promise.resolve();
  readonly dispatched: Array<{ messageId: string; queue: boolean; text: string; images?: ReadonlyArray<ImageUpload>; context?: unknown }> = [];
  readonly responses: Array<{ requestId: string; decision: string }> = [];
  readonly questionAnswers: Array<{ requestId: string; answers: Record<string, string | string[]> }> = [];
  readonly cancelledQueued: string[] = [];
  readonly interrupted: Array<{ threadId: string; runId: string }> = [];
  readonly stoppedSubagents: Array<{ threadId: string; runId: string; subagentId: string }> = [];
  /** The thread each approval answer went to, in order. */
  readonly responseThreads: string[] = [];
  /** Other threads' snapshots, such as subagent threads, by id; the session's own thread uses the fields above. */
  readonly otherThreads = new Map<string, { runs?: Array<Record<string, unknown>>; turnItems?: Array<Record<string, unknown>>; thread?: Record<string, unknown> }>();
  runs: Array<Record<string, unknown>> = [];
  turnItems: Array<Record<string, unknown>> = [];
  visibleTurnItems: Array<Record<string, unknown>> | undefined;
  thread: Record<string, unknown> | undefined;
  /** Threads T3's shell snapshot lists (session/list, session/load). */
  shellThreads: Array<Record<string, unknown>> = [];
  readonly subscribedThreads: string[] = [];
  shellGate: Promise<void> | undefined;
  shellCalls = 0;
  projectDeletedAt: string | null = null;
  readonly fullItems = new Map<string, Record<string, unknown>>();
  turnItemCalls = 0;
  createThreadGate: Promise<void> | undefined;
  turnItemGate: Promise<void> | undefined;
  subscribeFailures = 0;
  /** Subscriptions accepted but dropped before any snapshot, like a server that rejects late. */
  dropBeforeSnapshot = 0;
  holdSnapshot = false;
  onDispatch: (messageId: string, queue: boolean) => void = () => {};
  projectDefault: Record<string, unknown> | null = null;
  settings: Record<string, unknown> = { defaultModelSelection: { instanceId: "claudeAgent", model: "test-model" } };
  readonly created: Array<Record<string, unknown>> = [];
  providers: Array<Record<string, unknown>> = [];
  /** Slash commands and skills by provider instance, as server.refreshProviders returns them. */
  readonly catalogs = new Map<string, T3ProviderCatalog>();
  readonly catalogCalls: Array<{ instanceId: string; cwd: string }> = [];
  readonly catalogFailures = new Set<string>();
  readonly threadCommands: Array<Record<string, unknown>> = [];
  /** Runs inside a thread command before it resolves; throwing makes T3 reject the command. */
  onThreadCommand: (command: Record<string, unknown>) => void | Promise<void> = () => {};
  /** What getThreadProjection returns (revert and fork read it). */
  projection: Record<string, unknown> = {};
  readonly projectionCalls: Array<{ threadId: string; fields: ReadonlyArray<string> }> = [];
  readonly rollbacks: Array<{ threadId: string; scopeId: string; checkpointId: string; restoreFiles: boolean; commandId: string }> = [];
  readonly forks: Array<{ sourceThreadId: string; targetThreadId: string; runId: string; title: string | undefined }> = [];
  /** Applies an accepted rewind; by default T3 marks the rewound runs rolled back. */
  onRollback: (rollback: { checkpointId: string; commandId: string }) => void = () => {};

  projectList(): Array<Record<string, unknown>> {
    return [{ id: "project-1", title: "Project", workspaceRoot: this.workspace, defaultModelSelection: this.projectDefault, deletedAt: this.projectDeletedAt }];
  }

  api(): T3Api {
    return {
      projects: async () => this.projectList(),
      shell: async () => {
        this.shellCalls += 1;
        await this.shellGate;
        return { projects: this.projectList(), threads: this.shellThreads };
      },
      config: async () => ({ settings: this.settings, providers: this.providers }),
      providerCatalog: async (instanceId: string, cwd: string) => {
        this.catalogCalls.push({ instanceId, cwd });
        if (this.catalogFailures.has(instanceId)) throw new Error("refresh failed");
        return this.catalogs.get(instanceId);
      },
      setThreadModel: async (threadId: string, modelSelection: unknown) => {
        const command = { type: "model", threadId, modelSelection };
        await this.onThreadCommand(command);
        this.threadCommands.push(command);
      },
      setThreadRuntimeMode: async (threadId: string, runtimeMode: string) => {
        const command = { type: "mode", threadId, runtimeMode };
        await this.onThreadCommand(command);
        this.threadCommands.push(command);
      },
      setThreadTitle: async (threadId: string, title: string) => {
        const command = { type: "title", threadId, title };
        await this.onThreadCommand(command);
        this.threadCommands.push(command);
      },
      createThread: async (input: Record<string, unknown>) => {
        this.created.push(input);
        await this.createThreadGate;
        return THREAD;
      },
      subscribeThread: async (threadId: string, onValues: (values: ReadonlyArray<unknown>) => void): Promise<RpcStream> => {
        this.subscribedThreads.push(threadId);
        if (this.subscribeFailures > 0) {
          this.subscribeFailures -= 1;
          throw new Error("connection refused");
        }
        let fail: (error: Error) => void = () => {};
        let resolve: () => void = () => {};
        const done = new Promise<void>((res, rej) => {
          fail = rej;
          resolve = res;
        });
        const subscription: Subscription = { threadId, onValues, fail, interrupted: false };
        const other = this.otherThreads.get(threadId);
        this.subscriptions.push(subscription);
        if (this.dropBeforeSnapshot > 0) {
          this.dropBeforeSnapshot -= 1;
          setTimeout(() => fail(new Error("subscription rejected")), 5);
        } else if (other !== undefined) {
          queueMicrotask(() => onValues([{ kind: "snapshot", projection: { runs: other.runs ?? [], turnItems: other.turnItems ?? [], ...(other.thread === undefined ? {} : { thread: other.thread }) } }]));
        } else if (!this.holdSnapshot) {
          queueMicrotask(() =>
            onValues([
              {
                kind: "snapshot",
                projection: {
                  runs: this.runs,
                  turnItems: this.turnItems,
                  ...(this.visibleTurnItems === undefined ? {} : { visibleTurnItems: this.visibleTurnItems }),
                  ...(this.thread === undefined ? {} : { thread: this.thread }),
                },
              },
            ]),
          );
        }
        return {
          requestId: String(this.subscriptions.length),
          done,
          interrupt: () => {
            subscription.interrupted = true;
            resolve();
          },
        };
      },
      dispatchMessage: async (
        _threadId: string,
        text: string,
        options: { messageId: string; queue: boolean; images?: ReadonlyArray<ImageUpload>; context?: unknown },
      ) => {
        if ((this as { failNextDispatch?: boolean }).failNextDispatch === true) {
          (this as { failNextDispatch?: boolean }).failNextDispatch = false;
          throw new Error("dispatch boom");
        }
        this.dispatched.push({ ...options, text });
        queueMicrotask(() => this.onDispatch(options.messageId, options.queue));
      },
      interruptRun: async (threadId: string, runId: string) => {
        this.interrupted.push({ threadId, runId });
      },
      stopSubagent: async (threadId: string, runId: string, subagentId: string) => {
        this.stoppedSubagents.push({ threadId, runId, subagentId });
      },
      cancelQueuedRun: async (_threadId: string, runId: string) => {
        this.cancelledQueued.push(runId);
        this.emit({ type: "run.updated", payload: { id: runId, status: "cancelled" } });
      },
      stopThread: async () => {},
      respondToRuntimeRequest: async (threadId: string, requestId: string, decision: string) => {
        this.responses.push({ requestId, decision });
        this.responseThreads.push(threadId);
      },
      answerUserInput: async (_threadId: string, requestId: string, answers: Record<string, string | string[]>) => {
        this.questionAnswers.push({ requestId, answers });
      },
      attachmentImage: async (attachmentId: string, mimeType?: string, signal?: AbortSignal) => {
        this.imageFetches.push(attachmentId);
        await Promise.race([
          this.imageGate,
          new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        if (signal?.aborted) throw new Error("image fetch stopped");
        const data = this.images.get(attachmentId);
        return data === undefined ? undefined : { type: "image" as const, data, mimeType: mimeType ?? "image/png" };
      },
      turnItem: async (_threadId: string, itemId: string) => {
        this.turnItemCalls += 1;
        await this.turnItemGate;
        return this.fullItems.get(itemId);
      },
      threadProjection: async (threadId: string, fields: ReadonlyArray<string>) => {
        this.projectionCalls.push({ threadId, fields });
        return structuredClone(this.projection);
      },
      rollbackThread: async (threadId: string, scopeId: string, checkpointId: string, restoreFiles: boolean) => {
        const commandId = `rollback-${this.rollbacks.length + 1}`;
        this.rollbacks.push({ threadId, scopeId, checkpointId, restoreFiles, commandId });
        queueMicrotask(() => this.onRollback({ checkpointId, commandId }));
        return commandId;
      },
      forkThread: async (sourceThreadId: string, targetThreadId: string, runId: string, title: string | undefined) => {
        this.forks.push({ sourceThreadId, targetThreadId, runId, title });
        setTimeout(() => this.shellThreads.push({ id: targetThreadId, projectId: "project-1", title: title ?? "fork" }), 20);
      },
      close: () => {},
    } as unknown as T3Api;
  }

  /** The newest subscription to the session's own thread (not a subagent thread). */
  get live(): Subscription {
    const subscription = this.subscriptions.findLast((candidate) => !this.otherThreads.has(candidate.threadId));
    assert.ok(subscription, "no thread subscription");
    return subscription;
  }

  /** The newest subscription to `threadId`. */
  watching(threadId: string): Subscription {
    const subscription = this.subscriptions.findLast((candidate) => candidate.threadId === threadId);
    assert.ok(subscription, `no subscription to ${threadId}`);
    return subscription;
  }

  emitTo(threadId: string, event: Record<string, unknown>): void {
    this.watching(threadId).onValues([{ kind: "event", event }]);
  }

  emit(event: Record<string, unknown>): void {
    this.live.onValues([{ kind: "event", event }]);
  }

  item(runId: string, item: Record<string, unknown>): void {
    this.emit({ type: "turn-item.updated", runId, payload: { runId, ...item } });
  }
}

interface Editor {
  /** Every update but the `/` menu's, which goes to `menus`. */
  readonly updates: acp.SessionUpdate[];
  readonly menus: acp.AvailableCommandsUpdate[];
  /** Every update with the session it was sent for. */
  readonly notifications: acp.SessionNotification[];
  readonly permissionRequests: acp.RequestPermissionRequest[];
  permissionAnswer: (request: acp.RequestPermissionRequest, signal: AbortSignal) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>;
  /** Permission prompts the adapter took back before they were answered. */
  withdrawn: number;
  readonly forms: acp.CreateElicitationRequest[];
  formAnswer: (request: acp.CreateElicitationRequest, signal: AbortSignal) => acp.CreateElicitationResponse | Promise<acp.CreateElicitationResponse>;
  /** Forms the adapter took back before they were answered. */
  formsWithdrawn: number;
  /** Devin extension notifications (revert steps, history rewound), in order with `updates`. */
  readonly extensions: Array<{ method: string; params: Record<string, unknown>; afterUpdates: number }>;
}

async function withAgent(
  fake: FakeT3,
  body: (context: acp.ClientContext, editor: Editor, agent: T3AcpAgent) => Promise<void>,
  options: {
    reconnectGraceMs?: number;
    ignoreReplayedChoicesMs?: number;
    titleSettleMs?: number;
    subagents?: boolean;
    forms?: boolean;
    devin?: boolean;
    devinSubagents?: boolean;
    /** Devin's `clientCapabilities._meta`, when a test needs its own shape. */
    devinMeta?: Record<string, unknown>;
    clientVersion?: string;
    devinHealth?: { configDir?: string; appDir?: string | null };
    /** Injected so tests never reach the network or the real checkout; disabled by default. */
    updateCheck?: UpdateCheckOptions;
  } = {},
): Promise<void> {
  const { subagents, forms, devin, devinSubagents, devinMeta, clientVersion, devinHealth, updateCheck, ...agentOptions } = options;
  const agent = new T3AcpAgent(
    {
      ignoreReplayedChoicesMs: 0,
      rollbackPollMs: 5,
      ...(devinHealth === undefined ? {} : { devinHealth }),
      updateCheck: updateCheck ?? { disabled: true },
      ...agentOptions,
    },
    fake.api(),
  );
  const editor: Editor = {
    updates: [],
    menus: [],
    notifications: [],
    permissionRequests: [],
    withdrawn: 0,
    permissionAnswer: (request) => ({ outcome: { outcome: "selected", optionId: request.options[0]!.optionId } }),
    forms: [],
    formsWithdrawn: 0,
    formAnswer: () => ({ action: "cancel" }),
    extensions: [],
  };
  const app = acp.client({ name: "test-editor" });
  for (const method of ["_cognition.ai/revert/stepsUpdated", "_cognition.ai/revert/historyRewound"]) {
    app.onNotification(method, { parse: (params: unknown) => params as Record<string, unknown> }, (context) => {
      editor.extensions.push({ method, params: context.params, afterUpdates: editor.updates.length });
    });
  }
  app.onNotification(acp.methods.client.session.update, (context) => {
    const update = context.params.update;
    if (update.sessionUpdate === "available_commands_update") editor.menus.push(update);
    else editor.updates.push(update);
    editor.notifications.push(context.params);
  });
  app.onRequest(acp.methods.client.session.requestPermission, (context) => {
    editor.permissionRequests.push(context.params);
    context.signal.addEventListener("abort", () => {
      editor.withdrawn += 1;
    });
    return editor.permissionAnswer(context.params, context.signal);
  });
  app.onRequest(acp.methods.client.elicitation.create, (context) => {
    editor.forms.push(context.params);
    context.signal.addEventListener("abort", () => {
      editor.formsWithdrawn += 1;
    });
    return editor.formAnswer(context.params, context.signal);
  });
  try {
    await app.connectWith(agent.app(), async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientInfo: { name: "test-editor", version: clientVersion ?? "3.16.16" },
        clientCapabilities: {
          ...(subagents === true ? { subagents: {} } : {}),
          ...(forms === true ? { elicitation: { form: {} } } : {}),
          ...(devinMeta !== undefined
            ? { _meta: devinMeta }
            : devin === true || devinSubagents === true
              ? { _meta: { ...(devin === true ? { "cognition.ai/revert": true } : {}), ...(devinSubagents === true ? { "cognition.ai/subagentSupport": true } : {}) } }
              : {}),
        },
      });
      await body(context, editor, agent);
    });
  } finally {
    agent.close();
  }
}

async function newSession(context: acp.ClientContext, fake: FakeT3): Promise<string> {
  const session = await context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] });
  return session.sessionId;
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Sends a first prompt that finishes at once, so the session's T3 thread exists and is watched. */
async function startThread(context: acp.ClientContext, fake: FakeT3, sessionId: string): Promise<void> {
  const saved = fake.onDispatch;
  fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-start", userMessageId: id, status: "completed" } });
  await prompt(context, sessionId, "start");
  fake.onDispatch = saved;
}

function prompt(context: acp.ClientContext, sessionId: string, text: string): Promise<acp.PromptResponse> {
  return context.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
}

/** Starts the editor's run as soon as its message is dispatched, then hands control to `script`. */
function runOnDispatch(fake: FakeT3, runId: string, script: (messageId: string) => void): void {
  fake.onDispatch = (messageId) => {
    fake.emit({ type: "run.created", payload: { id: runId, userMessageId: messageId, status: "running" } });
    script(messageId);
  };
}

test("an approval reuses its command's card instead of drawing a second one", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    const nativeItemRef = { driver: "claudeAgent", nativeId: "toolu_1" };
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "cmd-1", type: "command_execution", status: "running", input: "rm -rf build", nativeItemRef });
      fake.item("run-1", { id: "approval-1", type: "approval_request", status: "pending", requestId: "req-1", requestKind: "command", prompt: "rm -rf build", nativeItemRef });
    });
    const finished = prompt(context, sessionId, "clean the build");
    await waitFor(() => fake.responses.length === 1);
    fake.item("run-1", { id: "approval-1", type: "approval_request", status: "completed", requestId: "req-1", requestKind: "command", prompt: "rm -rf build", nativeItemRef });
    fake.item("run-1", { id: "cmd-1", type: "command_execution", status: "completed", input: "rm -rf build", nativeItemRef });
    fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    assert.deepEqual(await finished, { stopReason: "end_turn" });

    const cards = editor.updates.filter((update) => update.sessionUpdate === "tool_call");
    assert.equal(cards.length, 1, "one card for the command and its approval");
    assert.equal(editor.permissionRequests[0]?.toolCall.toolCallId, (cards[0] as { toolCallId: string }).toolCallId);
    assert.equal(editor.permissionRequests[0]?.toolCall.title, undefined, "the command's title is kept");
    assert.deepEqual(fake.responses, [{ requestId: "req-1", decision: "accept" }]);
  });
});

test("an approval that arrives before its command still ends up as one card", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    const nativeItemRef = { driver: "claudeAgent", nativeId: "toolu_2" };
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "approval-2", type: "approval_request", status: "pending", requestId: "req-2", requestKind: "command", prompt: "Allow running make?", nativeItemRef });
    });
    editor.permissionAnswer = (request) => ({ outcome: { outcome: "selected", optionId: request.options.find((option) => option.kind === "reject_once")!.optionId } });
    const finished = prompt(context, sessionId, "build it");
    await waitFor(() => fake.responses.length === 1);
    fake.item("run-1", { id: "cmd-2", type: "command_execution", status: "failed", input: "make", nativeItemRef });
    fake.item("run-1", { id: "approval-2", type: "approval_request", status: "cancelled", requestId: "req-2", requestKind: "command", prompt: "Allow running make?", nativeItemRef });
    fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    await finished;

    const ids = new Set(
      editor.updates
        .filter((update) => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        .map((update) => (update as { toolCallId: string }).toolCallId),
    );
    assert.equal(ids.size, 1);
    const last = editor.updates.filter((update) => update.sessionUpdate === "tool_call_update").at(-1) as acp.ToolCallUpdate;
    assert.equal(last.status, "failed");
    assert.equal(last.title, "make", "the command's own title replaces the approval's");
    const shown = editor.updates.flatMap((update) => (update as acp.ToolCallUpdate).content ?? []);
    assert.ok(!JSON.stringify(shown).includes("Allow running make?"), "the approval prompt never shows as the command's output");
    assert.deepEqual(fake.responses, [{ requestId: "req-2", decision: "decline" }]);
  });
});

test("a prompt that waits behind another run shows a queued card until it starts", async () => {
  const fake = new FakeT3();
  fake.runs = [{ id: "run-other", status: "running" }];
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    let messageId = "";
    fake.onDispatch = (id, queue) => {
      assert.equal(queue, true);
      messageId = id;
      fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    };
    const finished = prompt(context, sessionId, "after that");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    const card = editor.updates.find((update) => update.sessionUpdate === "tool_call") as acp.ToolCall;
    assert.equal(card.toolCallId, `queued:${messageId}`);
    assert.equal(card.title, "Waiting for the current T3 run to finish");

    fake.emit({ type: "run.updated", payload: { id: "run-other", status: "completed" } });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "running" } });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call_update"));
    const closed = editor.updates.find((update) => update.sessionUpdate === "tool_call_update") as acp.ToolCallUpdate;
    assert.equal(closed.status, "completed");

    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    assert.deepEqual(await finished, { stopReason: "end_turn" });
  });
});

test("cancelling a queued prompt cancels only its own run and marks the card", async () => {
  const fake = new FakeT3();
  fake.runs = [{ id: "run-other", status: "running" }];
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    const finished = prompt(context, sessionId, "after that");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    await context.notify(acp.methods.agent.session.cancel, { sessionId });
    assert.deepEqual(await finished, { stopReason: "cancelled" });
    assert.deepEqual(fake.cancelledQueued, ["run-mine"]);
    const closed = editor.updates.find((update) => update.sessionUpdate === "tool_call_update") as acp.ToolCallUpdate;
    assert.equal(closed.status, "failed");
  });
});

test("runs T3 starts while the editor is idle are mirrored into the session", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", (messageId) => {
      fake.item("run-1", { id: "user-1", type: "user_message", messageId, text: "start a background job" });
      fake.item("run-1", { id: "reply-1", type: "assistant_message", text: "Started; I'll report back." });
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    });
    await prompt(context, sessionId, "start a background job");
    const before = editor.updates.length;

    // The background task finishing starts a follow-up run with no editor prompt.
    fake.item("run-2", { id: "reply-2", type: "assistant_message", text: "The job finished." });
    // A message typed in T3's own app, then its reply.
    fake.item("run-3", { id: "user-3", type: "user_message", messageId: "from-phone", text: "and now?" });
    fake.item("run-3", { id: "reply-3", type: "assistant_message", text: "All done." });
    // A late event from the editor's own run is not echoed again.
    fake.item("run-1", { id: "user-1", type: "user_message", messageId: "ignored", text: "start a background job" });
    await waitFor(() => editor.updates.length >= before + 3);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const mirrored = editor.updates.slice(before).map((update) => {
      const chunk = update as { sessionUpdate: string; content?: { text?: string } };
      return `${chunk.sessionUpdate}:${chunk.content?.text ?? ""}`;
    });
    assert.deepEqual(mirrored, [
      "agent_message_chunk:The job finished.",
      "user_message_chunk:and now?",
      "agent_message_chunk:All done.",
    ]);
    assert.equal(editor.permissionRequests.length, 0);
    void sessionId;
  });
});

test("a mirrored run keeps streaming after an editor prompt queues behind it", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "run.created", payload: { id: "run-phone", status: "running" } });
    fake.item("run-phone", { id: "story", type: "assistant_message", text: "Once upon" });
    await waitFor(() => editor.updates.length === 1);

    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    const finished = prompt(context, sessionId, "after the story");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    fake.item("run-phone", { id: "story", type: "assistant_message", text: "Once upon a time." });
    fake.emit({ type: "run.updated", payload: { id: "run-phone", status: "completed" } });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "running" } });
    fake.item("run-mine", { id: "reply", type: "assistant_message", text: "pong" });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    assert.deepEqual(await finished, { stopReason: "end_turn" });

    const text = editor.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => (update as { content: { text: string } }).content.text);
    assert.deepEqual(text, ["Once upon", "pong"], "the rest of the earlier run does not read as the reply");
    const cardUpdates = editor.updates.filter((update) => update.sessionUpdate === "tool_call_update") as acp.ToolCallUpdate[];
    assert.deepEqual(cardUpdates[0]?.content, [{ type: "content", content: { type: "text", text: " a time." } }]);
    assert.equal(cardUpdates.at(-1)?.title, "Waited for the earlier T3 run to finish");
  });
});

test("a prompt survives a dropped connection and finishes once T3 is back", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "reply-1", type: "assistant_message", text: "Working" });
    });
    const finished = prompt(context, sessionId, "long task");
    await waitFor(() => fake.dispatched.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The run completes while the adapter is disconnected; the fresh snapshot reports it.
    fake.subscribeFailures = 1;
    fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "completed" }];
    fake.live.fail(new Error("The T3 connection closed."));
    assert.deepEqual(await finished, { stopReason: "end_turn" });
    assert.equal(fake.subscriptions.length, 2, "resubscribed after the drop");
  });
});

test("Stop still works while the adapter is reconnecting", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    let messageId = "";
    runOnDispatch(fake, "run-1", (id) => {
      messageId = id;
    });
    const finished = prompt(context, sessionId, "long task");
    await waitFor(() => messageId !== "");
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.runs = [{ id: "run-1", userMessageId: messageId, status: "running" }];
    fake.live.fail(new Error("The T3 connection closed."));
    await context.notify(acp.methods.agent.session.cancel, { sessionId });
    await waitFor(() => fake.subscriptions.length === 2);
    fake.emit({ type: "run.updated", payload: { id: "run-1", status: "interrupted" } });
    assert.deepEqual(await finished, { stopReason: "cancelled" });
  });
});

test("a prompt fails with a clear message when T3 stays unreachable", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => {});
      const finished = prompt(context, sessionId, "long task");
      await waitFor(() => fake.dispatched.length === 1);
      fake.subscribeFailures = 1_000;
      fake.live.fail(new Error("The T3 connection closed."));
      await assert.rejects(finished, /Lost the connection to T3 and could not reconnect/);
    },
    { reconnectGraceMs: 300 },
  );
});

test("interleaved mirrored runs each keep their own text", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    await startThread(context, fake, await newSession(context, fake));
    fake.item("run-2", { id: "r2", type: "assistant_message", text: "Hello " });
    fake.item("run-3", { id: "u3", type: "user_message", messageId: "m3", text: "next?" });
    fake.item("run-2", { id: "r2", type: "assistant_message", text: "Hello world" });
    await waitFor(() => editor.updates.length >= 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const texts = editor.updates.map((update) => (update as { content: { text: string } }).content.text);
    assert.deepEqual(texts, ["Hello ", "next?", "world"]);
  });
});

test("a subscription dropped before its snapshot is not a reconnect, so the grace period still ends", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => {});
      const finished = prompt(context, sessionId, "long task");
      await waitFor(() => fake.dispatched.length === 1);
      fake.dropBeforeSnapshot = 1_000;
      fake.live.fail(new Error("The T3 connection closed."));
      const started = Date.now();
      await assert.rejects(finished, /could not reconnect/);
      assert.ok(Date.now() - started < 2_000);
      // Backoff: 0.5s, 1s, ... so only a few attempts fit in the grace period.
      assert.ok(fake.subscriptions.length <= 4, `subscribed ${fake.subscriptions.length} times`);
    },
    { reconnectGraceMs: 1_200 },
  );
});

test("text produced while disconnected arrives from the reconnect snapshot", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "reply", type: "assistant_message", text: "Working" });
    });
    const finished = prompt(context, sessionId, "long task");
    await waitFor(() => editor.updates.length === 1);
    fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "completed" }];
    fake.turnItems = [{ id: "reply", runId: "run-1", ordinal: 1, type: "assistant_message", text: "Working, all done." }];
    fake.live.fail(new Error("The T3 connection closed."));
    assert.deepEqual(await finished, { stopReason: "end_turn" });
    const texts = editor.updates.map((update) => (update as { content: { text: string } }).content.text);
    assert.deepEqual(texts, ["Working", ", all done."]);
  });
});

test("Stop before T3's first snapshot ends the prompt at once", async () => {
  const fake = new FakeT3();
  fake.holdSnapshot = true;
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    const started = Date.now();
    const finished = prompt(context, sessionId, "anything");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await context.notify(acp.methods.agent.session.cancel, { sessionId });
    assert.deepEqual(await finished, { stopReason: "cancelled" });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(fake.dispatched.length, 0);
  });
});

test("a queued prompt whose run fails says so instead of claiming it was cancelled", async () => {
  const fake = new FakeT3();
  fake.runs = [{ id: "run-other", status: "running" }];
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    const finished = prompt(context, sessionId, "after that");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "failed" } });
    await assert.rejects(finished);
    const closed = editor.updates.find((update) => update.sessionUpdate === "tool_call_update") as acp.ToolCallUpdate;
    assert.equal(closed.title, "Failed while waiting in T3's queue");
  });
});

test("a reconnect snapshot keeps command output that was already fetched", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    const omitted = { id: "c1", type: "command_execution", status: "completed", input: "echo hi", outputOmitted: true };
    fake.fullItems.set("c1", { ...omitted, outputOmitted: false, output: "hi\n", exitCode: 0 });
    runOnDispatch(fake, "run-1", () => fake.item("run-1", omitted));
    const finished = prompt(context, sessionId, "say hi");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call_update"));
    fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "completed" }];
    fake.turnItems = [{ ...omitted, runId: "run-1", ordinal: 1 }];
    fake.live.fail(new Error("The T3 connection closed."));
    await finished;
    const contents = editor.updates
      .filter((update) => update.sessionUpdate === "tool_call_update" && (update as acp.ToolCallUpdate).content !== undefined)
      .map((update) => (update as acp.ToolCallUpdate).content);
    assert.deepEqual(contents.at(-1), [{ type: "content", content: { type: "text", text: "hi\n" } }]);
  });
});

test("events buffered before the run was known do not override a newer reconnect snapshot", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    fake.onDispatch = () => {
      // Arrives before T3 says which run is ours, so it is buffered.
      fake.item("run-1", { id: "c1", type: "command_execution", status: "running", input: "ls" });
    };
    const finished = prompt(context, sessionId, "list");
    await waitFor(() => fake.dispatched.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "completed" }];
    fake.turnItems = [{ id: "c1", runId: "run-1", ordinal: 1, type: "command_execution", status: "completed", input: "ls", output: "a.txt", exitCode: 0 }];
    fake.live.fail(new Error("The T3 connection closed."));
    await finished;
    const last = editor.updates.filter((update) => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update").at(-1) as acp.ToolCallUpdate;
    assert.equal(last.status, "completed");
  });
});

test("closing the adapter while a session's thread is being created starts no reconnect loop", async () => {
  const fake = new FakeT3();
  let release: () => void = () => {};
  fake.createThreadGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fake.subscribeFailures = 1_000;
  const agent = new T3AcpAgent({ updateCheck: { disabled: true } }, fake.api());
  const app = acp.client({ name: "test-editor" });
  await app.connectWith(agent.app(), async (context) => {
    await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const session = await context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] });
    const finished = context.request(acp.methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    agent.close();
    release();
    await assert.rejects(finished, /shutting down/);
  });
  const before = fake.subscribeFailures;
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(fake.subscribeFailures, before, "no subscription attempts after close");
});

test("an approval-first file edit with no diff does not keep the approval prompt", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    const nativeItemRef = { driver: "claudeAgent", nativeId: "toolu_fc" };
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "ap1", type: "approval_request", status: "pending", requestId: "req1", requestKind: "file-change", prompt: "Allow editing foo.ts?", nativeItemRef });
    });
    editor.permissionAnswer = (request) => ({ outcome: { outcome: "selected", optionId: request.options.find((option) => option.kind === "reject_once")!.optionId } });
    const finished = prompt(context, sessionId, "edit foo");
    await waitFor(() => fake.responses.length === 1);
    const declined = { id: "fc1", type: "file_change", status: "failed", fileName: "foo.ts", nativeItemRef };
    fake.fullItems.set("fc1", declined);
    fake.item("run-1", declined);
    fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    await finished;
    const contentUpdate = editor.updates
      .filter((update) => update.sessionUpdate === "tool_call_update" && (update as acp.ToolCallUpdate).content !== undefined)
      .at(-1) as acp.ToolCallUpdate;
    assert.deepEqual(contentUpdate.content, []);
  });
});

test("a cancel pending when a reconnect snapshot shows the run already finished sends no stop to T3", async () => {
  const fake = new FakeT3();
  let interrupts = 0;
  const api = fake.api();
  api.interruptRun = async () => {
    interrupts += 1;
  };
  const agent = new T3AcpAgent({ updateCheck: { disabled: true } }, api);
  const app = acp.client({ name: "test-editor" });
  try {
    await app.connectWith(agent.app(), async (context) => {
      await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
      const sessionId = await newSession(context, fake);
      const finished = prompt(context, sessionId, "anything");
      await waitFor(() => fake.dispatched.length === 1);
      await context.notify(acp.methods.agent.session.cancel, { sessionId });
      await new Promise((resolve) => setTimeout(resolve, 10));
      fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "completed" }];
      fake.live.fail(new Error("The T3 connection closed."));
      assert.deepEqual(await finished, { stopReason: "cancelled" });
    });
  } finally {
    agent.close();
  }
  assert.equal(interrupts, 0);
  assert.deepEqual(fake.cancelledQueued, []);
});

test("a session in a subfolder of the project runs its thread in that folder", async () => {
  const fake = new FakeT3();
  const repo = path.join(fake.workspace, "repo");
  mkdirSync(repo);
  await withAgent(fake, async (context) => {
    const atRoot = await context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] });
    await startThread(context, fake, atRoot.sessionId);
    assert.equal(fake.created[0]?.worktreePath, undefined, "the project's root needs no worktreePath");
    const inRepo = await context.request(acp.methods.agent.session.new, { cwd: repo, mcpServers: [] });
    await startThread(context, fake, inRepo.sessionId);
    assert.equal(fake.created[1]?.projectId, "project-1");
    assert.equal(fake.created[1]?.worktreePath, realpathSync(repo));
  });
});

test("a new session uses the project's default model from T3's project settings", async () => {
  const fake = new FakeT3();
  fake.projectDefault = { instanceId: "old", model: "old-model" };
  fake.settings = {
    projectSettingsOverrides: { "project-1": { defaultModelSelection: { instanceId: "claudeAgentExtra", model: "claude-opus-5-5" } } },
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
  };
  await withAgent(fake, async (context) => {
    await startThread(context, fake, await newSession(context, fake));
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgentExtra", model: "claude-opus-5-5" });
  });
});

test("a new session falls back to the project record, then T3's global default", async () => {
  const onRecord = new FakeT3();
  onRecord.projectDefault = { instanceId: "codex", model: "gpt-test" };
  onRecord.settings = { projectSettingsOverrides: { other: { defaultModelSelection: { instanceId: "x", model: "y" } } }, defaultModelSelection: { instanceId: "claudeAgent", model: "m" } };
  await withAgent(onRecord, async (context) => {
    await startThread(context, onRecord, await newSession(context, onRecord));
    assert.deepEqual(onRecord.created[0]?.modelSelection, { instanceId: "codex", model: "gpt-test" });
  });
  const global = new FakeT3();
  global.settings = { projectSettingsOverrides: null, defaultModelSelection: { instanceId: "claudeAgent", model: "m" } };
  await withAgent(global, async (context) => {
    await startThread(context, global, await newSession(context, global));
    assert.deepEqual(global.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "m" });
  });
});

test("once T3 has folded project settings, the project record's old default is ignored", async () => {
  const fake = new FakeT3();
  fake.projectDefault = { instanceId: "old", model: "stale-model" };
  fake.settings = { projectSettingsFolded: true, projectSettingsOverrides: {}, defaultModelSelection: { instanceId: "claudeAgent", model: "m" } };
  await withAgent(fake, async (context) => {
    await startThread(context, fake, await newSession(context, fake));
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "m" });
  });
});

test("a project override that clears the default model falls back to T3's global default", async () => {
  const fake = new FakeT3();
  fake.projectDefault = { instanceId: "old", model: "stale-model" };
  fake.settings = {
    projectSettingsOverrides: { "project-1": { defaultModelSelection: null } },
    defaultModelSelection: { instanceId: "claudeAgent", model: "m" },
  };
  await withAgent(fake, async (context) => {
    await startThread(context, fake, await newSession(context, fake));
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "m" });
  });
});

test("a new session uses the project's runtime mode override", async () => {
  const fake = new FakeT3();
  fake.settings = {
    defaultRuntimeMode: "auto",
    projectSettingsOverrides: { "project-1": { defaultRuntimeMode: "approval-required" } },
    defaultModelSelection: { instanceId: "claudeAgent", model: "m" },
  };
  await withAgent(fake, async (context) => {
    await startThread(context, fake, await newSession(context, fake));
    assert.equal(fake.created[0]?.runtimeMode, "approval-required");
  });
});

test("an empty model selection is skipped for the next default", async () => {
  const fake = new FakeT3();
  fake.settings = {
    projectSettingsOverrides: { "project-1": { defaultModelSelection: { instanceId: "", model: " " } } },
    defaultModelSelection: { instanceId: "claudeAgent", model: "m" },
  };
  await withAgent(fake, async (context) => {
    await startThread(context, fake, await newSession(context, fake));
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "m" });
  });
});

test("opening a session creates no T3 thread until the first prompt", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 0);
    assert.equal(fake.subscriptions.length, 0);
    await startThread(context, fake, sessionId);
    assert.equal(fake.created.length, 1);
    await startThread(context, fake, sessionId);
    assert.equal(fake.created.length, 1, "later prompts reuse the thread");
  });
});

test("the first prompt uses the default model T3 has at that moment", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    fake.settings = { defaultModelSelection: { instanceId: "claudeAgentExtra", model: "changed" } };
    await startThread(context, fake, sessionId);
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgentExtra", model: "changed" });
  });
});

test("opening a session still fails at once when T3 has no default model", async () => {
  const fake = new FakeT3();
  fake.settings = {};
  await withAgent(fake, async (context) => {
    await assert.rejects(context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] }), /no default model/);
  });
});

test("a prompt after one cancelled during thread creation reuses the same thread", async () => {
  const fake = new FakeT3();
  let release: () => void = () => {};
  fake.createThreadGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    const first = prompt(context, sessionId, "first");
    await waitFor(() => fake.created.length === 1);
    await context.notify(acp.methods.agent.session.cancel, { sessionId });
    assert.deepEqual(await first, { stopReason: "cancelled" });
    runOnDispatch(fake, "run-2", () => fake.emit({ type: "run.updated", payload: { id: "run-2", status: "completed" } }));
    const second = prompt(context, sessionId, "second");
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    assert.deepEqual(await second, { stopReason: "end_turn" });
    assert.equal(fake.created.length, 1, "one thread");
    assert.equal(fake.subscriptions.length, 1, "one subscription");
  });
});

test("the earlier run's text goes into the waiting card from the moment the prompt is sent", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "run.created", payload: { id: "run-phone", status: "running" } });
    fake.item("run-phone", { id: "story", type: "assistant_message", text: "One" });
    await waitFor(() => editor.updates.length === 1);
    fake.onDispatch = (id) => {
      // Arrives during the dispatch round trip, before T3 reports the queued run.
      fake.item("run-phone", { id: "story", type: "assistant_message", text: "One two" });
      fake.item("run-phone", { id: "think", type: "reasoning", text: "hmm" });
      fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    };
    const finished = prompt(context, sessionId, "after");
    await waitFor(() => fake.dispatched.length === 2);
    fake.item("run-phone", { id: "story2", type: "assistant_message", text: "Three" });
    fake.emit({ type: "run.updated", payload: { id: "run-phone", status: "completed" } });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "running" } });
    // A late item from the earlier run after this prompt started.
    fake.item("run-phone", { id: "story2", type: "assistant_message", text: "Three four" });
    fake.item("run-mine", { id: "reply", type: "assistant_message", text: "pong" });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    await finished;

    const chunks = editor.updates.filter((update) => update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk");
    assert.deepEqual(chunks.map((update) => (update as { content: { text: string } }).content.text), ["One", "pong"]);
    const contents = editor.updates
      .filter((update) => update.sessionUpdate === "tool_call_update" && (update as acp.ToolCallUpdate).content !== undefined)
      .map((update) => ((update as acp.ToolCallUpdate).content![0] as { content: { text: string } }).content.text);
    assert.equal(contents.at(-1), " two\n\nThree four");
  });
});

test("a failed dispatch marks the waiting card failed before the prompt reports the error", async () => {
  const fake = new FakeT3();
  fake.runs = [{ id: "run-other", status: "running" }];
  const api = fake.api() as unknown as Record<string, unknown>;
  api.dispatchMessage = async () => {
    throw new Error("dispatch boom");
  };
  const agent = new T3AcpAgent({ updateCheck: { disabled: true } }, api as unknown as T3Api);
  const order: string[] = [];
  const app = acp.client({ name: "test-editor" });
  app.onNotification(acp.methods.client.session.update, (context) => {
    const update = context.params.update as { sessionUpdate: string; status?: string };
    // The command menu arrives whenever T3's catalog does; only the card's order matters here.
    if (update.sessionUpdate === "available_commands_update") return;
    order.push(`${update.sessionUpdate}:${update.status ?? ""}`);
  });
  try {
    await app.connectWith(agent.app(), async (context) => {
      await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
      const sessionId = await newSession(context, fake);
      await assert.rejects(prompt(context, sessionId, "hi"), (error: Error) => {
        order.push("error");
        return /dispatch boom/.test(error.message);
      });
    });
  } finally {
    agent.close();
  }
  assert.deepEqual(order, ["tool_call:pending", "tool_call_update:failed", "error"]);
});

test("a message that couldn't be sent leaves its rejected-edit notes for the next one", async () => {
  const fake = new FakeT3();
  await (await claimRejected(THREAD)).commit();
  await recordRejected([{ threadId: THREAD, path: path.join(fake.workspace, "a.txt"), oldText: "two", newText: "TWO", source: "reject", line: 1 }]);
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    const api = fake as unknown as { failNextDispatch?: boolean };
    api.failNextDispatch = true;
    await assert.rejects(prompt(context, sessionId, "first"), /dispatch boom/);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: `run-${id}`, userMessageId: id, status: "completed" } });
    await prompt(context, sessionId, "second");
    const sent = fake.dispatched.at(-1)?.context as { records: Array<Record<string, unknown>> } | undefined;
    assert.equal(sent?.records[0]?.filePath, "a.txt");
  });
});

/** The thread's rejected-edit notes waiting for its next message, by source. */
function waitingNotes(threadId: string): string[] {
  const folder = rejectedFolder();
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(path.join(folder, name), "utf8")) as { threadId: string; source: string })
    .filter((note) => note.threadId === threadId)
    .map((note) => note.source);
}

test("Lathe's Reject reaches T3 with the next message, unless the user undid it first", async () => {
  const fake = new FakeT3();
  await (await claimRejected(THREAD)).commit();
  const file = path.join(fake.workspace, "a.txt");
  const first = { path: file, oldText: "two\n", newText: "TWO\n", line: 1 };
  const second = { path: file, oldText: "four\n", newText: "FOUR\n", line: 3 };
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: `run-${id}`, userMessageId: id, status: "completed" } });
    const sentRecords = () => (fake.dispatched.at(-1)?.context as { records: Array<Record<string, unknown>> } | undefined)?.records ?? [];

    // Right before the message, as when the user rejects and sends at once.
    await context.notify("_lathe/edits_rejected", { sessionId, edits: [first, second] });
    // Undone before T3 heard of it: T3 never does.
    await context.notify("_lathe/reject_undone", { sessionId, edits: [second] });
    await prompt(context, sessionId, "next");
    assert.deepEqual(
      sentRecords().map((record) => [record.label, record.rangeLabel]),
      [["Rejected: a.txt", "line 2"]],
    );

    // Undone after T3 heard of it: the next message says it's back.
    await context.notify("_lathe/reject_undone", { sessionId, edits: [first] });
    await prompt(context, sessionId, "again");
    assert.deepEqual(sentRecords().map((record) => record.label), ["Restored: a.txt"]);
    assert.match(String(sentRecords()[0]?.text), /undid their rejection/);
  });
});

test("a run that starts while a finished prompt still fetches output does not write into its waiting card", async () => {
  const fake = new FakeT3();
  let release: () => void = () => {};
  fake.turnItemGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "run.created", payload: { id: "run-phone", status: "running" } });
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    const finished = prompt(context, sessionId, "after");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    fake.item("run-phone", { id: "a", type: "assistant_message", text: "earlier" });
    fake.emit({ type: "run.updated", payload: { id: "run-phone", status: "completed" } });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "running" } });
    fake.item("run-mine", { id: "cmd", type: "command_execution", status: "completed", input: "ls", outputOmitted: true });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    await waitFor(() => fake.turnItemCalls === 1);
    // The prompt has its outcome but still waits on the fetch; a new run starts meanwhile.
    try {
      fake.item("run-new", { id: "b", type: "assistant_message", text: "newer" });
    } finally {
      release();
    }
    await finished;
    const chunks = editor.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => (update as { content: { text: string } }).content.text);
    assert.deepEqual(chunks, ["newer"]);
    const queued = editor.updates.filter(
      (update) => update.sessionUpdate === "tool_call_update" && (update as acp.ToolCallUpdate).toolCallId.startsWith("queued:") && (update as acp.ToolCallUpdate).content !== undefined,
    );
    assert.deepEqual(
      queued.map((update) => ((update as acp.ToolCallUpdate).content![0] as { content: { text: string } }).content.text),
      ["earlier"],
    );
  });
});

test("a plan from the run a prompt waited behind does not replace the prompt's own plan", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "run.created", payload: { id: "run-phone", status: "running" } });
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: id, status: "queued" } });
    const finished = prompt(context, sessionId, "after");
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "tool_call"));
    fake.emit({ type: "run.updated", payload: { id: "run-phone", status: "completed" } });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "running" } });
    fake.item("run-phone", { id: "todo", type: "todo_list", steps: [{ text: "old step", status: "pending" }] });
    fake.emit({ type: "plan.updated", runId: "run-phone", payload: { runId: "run-phone", kind: "todo_list", steps: [{ text: "old", status: "pending" }] } });
    fake.item("run-mine", { id: "mine", type: "todo_list", steps: [{ text: "my step", status: "pending" }] });
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    await finished;
    const plans = editor.updates.filter((update) => update.sessionUpdate === "plan") as Array<{ entries: Array<{ content: string }> }>;
    assert.deepEqual(plans.map((plan) => plan.entries.map((entry) => entry.content)), [["my step"]]);
  });
});

const effort = (options: string[], current?: string) => ({
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: options.map((id) => ({ id, label: id.toUpperCase(), ...(id === "medium" ? { isDefault: true } : {}) })),
  ...(current === undefined ? {} : { currentValue: current }),
});

function menuProviders(): Array<Record<string, unknown>> {
  return [
    {
      instanceId: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      models: [
        { slug: "opus", name: "Opus", capabilities: { optionDescriptors: [effort(["low", "medium", "high", "xhigh"])] } },
        { slug: "sonnet", name: "Sonnet", capabilities: { optionDescriptors: [effort(["low", "medium", "high"])] } },
      ],
    },
    {
      instanceId: "claudeAgentExtra",
      displayName: "Claude Extra",
      enabled: true,
      status: "ready",
      models: [{ slug: "opus", name: "Opus", capabilities: { optionDescriptors: [effort(["low", "medium", "high", "xhigh"])] } }],
    },
    {
      instanceId: "opencode",
      displayName: "OpenCode",
      enabled: true,
      status: "ready",
      supportedRuntimeModes: ["approval-required", "full-access"],
      models: [{ slug: "opencode-go/flash", name: "Flash", subProvider: "OpenCode Go", capabilities: { optionDescriptors: [] } }],
    },
    { instanceId: "cursor", displayName: "Cursor", enabled: false, status: "disabled", models: [{ slug: "x" }] },
  ];
}

function option(options: acp.SessionConfigOption[] | null | undefined, id: string): (acp.SessionConfigOption & { type: "select" }) | undefined {
  return options?.find((candidate) => candidate.id === id) as (acp.SessionConfigOption & { type: "select" }) | undefined;
}

test("a new session offers model, approval and reasoning menus built from T3's providers", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgentExtra", model: "opus" }, defaultRuntimeMode: "auto" };
  await withAgent(fake, async (context) => {
    const session = await context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] });
    const model = option(session.configOptions, "model")!;
    assert.equal(model.category, "model");
    assert.equal(model.currentValue, "claudeAgentExtra::opus");
    assert.deepEqual(
      (model.options as acp.SessionConfigSelectGroup[]).map((group) => [group.name, group.options.map((choice) => choice.value)]),
      [
        ["Claude", ["claudeAgent::opus", "claudeAgent::sonnet"]],
        ["Claude Extra", ["claudeAgentExtra::opus"]],
        ["OpenCode", ["opencode::opencode-go/flash"]],
      ],
      "disabled providers are left out",
    );
    assert.deepEqual(
      (model.options as acp.SessionConfigSelectGroup[]).flatMap((group) => group.options.map((choice) => choice.name)),
      ["Opus · Claude", "Sonnet", "Opus · Claude Extra", "Flash"],
      "a model two accounts offer names its account",
    );
    assert.equal(option(session.configOptions, "mode")?.currentValue, "auto");
    const reasoning = option(session.configOptions, "effort")!;
    assert.equal(reasoning.category, "thought_level");
    assert.equal(reasoning.currentValue, "medium", "the model's default effort");
  });
});

test("choices made before the first prompt create the thread with them", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "effort", value: "xhigh" });
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "model", value: "claudeAgentExtra::opus" });
    const response = await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "mode", value: "approval-required" });
    assert.equal(option(response.configOptions, "effort")?.currentValue, "xhigh", "effort carries over to a model that offers it");
    await startThread(context, fake, sessionId);
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgentExtra", model: "opus", options: [{ id: "effort", value: "xhigh" }] });
    assert.equal(fake.created[0]?.runtimeMode, "approval-required");
    assert.deepEqual(fake.threadCommands, [], "nothing to change on a thread created with the choices");
  });
});

test("choices made after the first prompt change the T3 thread", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const response = await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "model", value: "opencode::opencode-go/flash" });
    assert.equal(option(response.configOptions, "effort"), undefined, "no reasoning menu for a model without one");
    assert.equal(option(response.configOptions, "mode")?.currentValue, "approval-required", "auto is not offered by OpenCode, so the safer mode is used");
    assert.deepEqual(
      (option(response.configOptions, "mode")!.options as acp.SessionConfigSelectOption[]).map((choice) => choice.value),
      ["approval-required", "full-access"],
    );
    assert.deepEqual(fake.threadCommands, [
      { type: "model", threadId: THREAD, modelSelection: { instanceId: "opencode", model: "opencode-go/flash" } },
      { type: "mode", threadId: THREAD, runtimeMode: "approval-required" },
    ]);
  });
});

test("unknown models and reasoning levels are refused without changing anything", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "sonnet" } };
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await assert.rejects(context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "model", value: "cursor::x" }), /no usable model/);
    await assert.rejects(context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "effort", value: "xhigh" }), /no reasoning level/);
    await assert.rejects(context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "mode", value: "yolo" }), /Unknown approval mode/);
    await startThread(context, fake, sessionId);
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "sonnet" });
  });
});

test("a model or mode change made in T3 updates the editor's menus", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({
      type: "thread.model-selection-updated",
      payload: { id: THREAD, modelSelection: { instanceId: "claudeAgent", model: "sonnet" }, runtimeMode: "full-access" },
    });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "config_option_update"));
    const update = editor.updates.find((candidate) => candidate.sessionUpdate === "config_option_update") as acp.ConfigOptionUpdate;
    assert.equal(option(update.configOptions, "model")?.currentValue, "claudeAgent::sonnet");
    assert.equal(option(update.configOptions, "mode")?.currentValue, "full-access");
  });
});

test("a model T3 no longer offers still shows as the current choice", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "cursor", model: "x" } };
  await withAgent(fake, async (context) => {
    const session = await context.request(acp.methods.agent.session.new, { cwd: fake.workspace, mcpServers: [] });
    const model = option(session.configOptions, "model")!;
    assert.equal(model.currentValue, "cursor::x");
    assert.equal((model.options as acp.SessionConfigSelectGroup[])[0]?.name, "Current");
  });
});

test("the first prompt follows T3's defaults unless a menu was used", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" } };
  await withAgent(fake, async (context, editor) => {
    const untouched = await newSession(context, fake);
    const touched = await newSession(context, fake);
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId: touched, configId: "effort", value: "high" });
    fake.settings = { defaultModelSelection: { instanceId: "claudeAgentExtra", model: "opus" } };
    await startThread(context, fake, untouched);
    await startThread(context, fake, touched);
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgentExtra", model: "opus" });
    assert.deepEqual(fake.created[1]?.modelSelection, { instanceId: "claudeAgent", model: "opus", options: [{ id: "effort", value: "high" }] });
    assert.ok(editor.updates.some((update) => update.sessionUpdate === "config_option_update"), "the untouched panel's menus follow the new default");
  });
});

async function menuSession(fake: FakeT3, context: acp.ClientContext, started = true): Promise<string> {
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  const sessionId = await newSession(context, fake);
  if (started) await startThread(context, fake, sessionId);
  return sessionId;
}

function setOption(context: acp.ClientContext, sessionId: string, configId: string, value: string): Promise<acp.SetSessionConfigOptionResponse> {
  return context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value });
}

test("T3's switch event reporting the old mode does not stop the mode change that follows", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = async (command) => {
      if (command.type !== "model") return;
      fake.emit({ type: "thread.provider-switched", payload: { id: THREAD, modelSelection: command.modelSelection, runtimeMode: "auto" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const response = await setOption(context, sessionId, "model", "opencode::opencode-go/flash");
    assert.deepEqual(fake.threadCommands.map((command) => command.type), ["model", "mode"]);
    assert.equal(option(response.configOptions, "mode")?.currentValue, "approval-required");
  });
});

test("when T3 accepts the model but rejects the mode, the menus show what the thread has", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = (command) => {
      if (command.type === "mode") throw new Error("mode rejected");
    };
    await assert.rejects(setOption(context, sessionId, "model", "opencode::opencode-go/flash"), /mode rejected/);
    fake.onThreadCommand = () => {};
    const response = await setOption(context, sessionId, "effort", "nonexistent").catch(() => undefined);
    assert.equal(response, undefined);
    const after = await setOption(context, sessionId, "mode", "full-access");
    assert.equal(option(after.configOptions, "model")?.currentValue, "opencode::opencode-go/flash", "the accepted model is kept");
    assert.deepEqual(fake.threadCommands, [
      { type: "model", threadId: THREAD, modelSelection: { instanceId: "opencode", model: "opencode-go/flash" } },
      { type: "mode", threadId: THREAD, runtimeMode: "full-access" },
    ]);
  });
});

test("overlapping changes run in order and a failed one does not undo a later success", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = async (command) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (command.type === "model") throw new Error("busy");
    };
    const first = setOption(context, sessionId, "model", "claudeAgent::sonnet");
    const second = setOption(context, sessionId, "mode", "full-access");
    await assert.rejects(first, /busy/);
    const response = await second;
    assert.equal(option(response.configOptions, "model")?.currentValue, "claudeAgent::opus");
    assert.equal(option(response.configOptions, "mode")?.currentValue, "full-access");
    assert.deepEqual(fake.threadCommands, [{ type: "mode", threadId: THREAD, runtimeMode: "full-access" }]);
  });
});

test("a choice made while the thread is being created sends nothing the creation already used", async () => {
  const fake = new FakeT3();
  let release: () => void = () => {};
  fake.createThreadGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context, false);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-1", userMessageId: id, status: "completed" } });
    const finished = prompt(context, sessionId, "hi");
    await waitFor(() => fake.created.length === 1);
    const changed = setOption(context, sessionId, "model", "claudeAgent::sonnet");
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await finished;
    const response = await changed;
    assert.equal(option(response.configOptions, "model")?.currentValue, "claudeAgent::sonnet");
    assert.deepEqual(fake.threadCommands, [{ type: "model", threadId: THREAD, modelSelection: { instanceId: "claudeAgent", model: "sonnet" } }], "the thread was created with the old model, so the new one is sent once");
  });
});

test("switching models keeps a chosen effort but not the previous model's default", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context, false);
    // Sonnet runs at high unless told otherwise; Opus at medium.
    const claude = fake.providers[0] as { models: Array<{ capabilities: { optionDescriptors: Array<Record<string, unknown>> } }> };
    claude.models[1]!.capabilities.optionDescriptors[0]!.currentValue = "high";
    const unchosen = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
    assert.equal(option(unchosen.configOptions, "effort")?.currentValue, "high", "the new model's own default, not Opus's medium");
    await setOption(context, sessionId, "model", "claudeAgentExtra::opus");
    await setOption(context, sessionId, "effort", "high");
    const chosen = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
    assert.equal(option(chosen.configOptions, "effort")?.currentValue, "high");
    const again = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
    assert.equal(option(again.configOptions, "effort")?.currentValue, "high", "picking the same model again keeps its options");
    await startThread(context, fake, sessionId);
    assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "sonnet", options: [{ id: "effort", value: "high" }] });
  });
});

test("a reconnect snapshot updates the menus with changes made in T3 meanwhile", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    await menuSession(fake, context);
    fake.thread = { id: THREAD, modelSelection: { instanceId: "claudeAgentExtra", model: "opus" }, runtimeMode: "full-access" };
    fake.live.fail(new Error("socket closed"));
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "config_option_update"));
    const update = editor.updates.find((candidate) => candidate.sessionUpdate === "config_option_update") as acp.ConfigOptionUpdate;
    assert.equal(option(update.configOptions, "model")?.currentValue, "claudeAgentExtra::opus");
    assert.equal(option(update.configOptions, "mode")?.currentValue, "full-access");
  });
});

test("after a partly accepted change the editor is told what the thread runs with", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = (command) => {
      if (command.type === "mode") throw new Error("mode rejected");
    };
    await assert.rejects(setOption(context, sessionId, "model", "opencode::opencode-go/flash"), /mode rejected/);
    // Delivered before the error, so no waiting.
    const update = editor.updates.filter((candidate) => candidate.sessionUpdate === "config_option_update").at(-1) as acp.ConfigOptionUpdate;
    assert.equal(option(update.configOptions, "model")?.currentValue, "opencode::opencode-go/flash");
  });
});

test("T3 events during a change do not flash intermediate choices in the menus", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = async (command) => {
      if (command.type !== "model") return;
      fake.emit({ type: "thread.provider-switched", payload: { id: THREAD, modelSelection: command.modelSelection, runtimeMode: "auto" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const response = await setOption(context, sessionId, "model", "opencode::opencode-go/flash");
    assert.equal(option(response.configOptions, "mode")?.currentValue, "approval-required");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(editor.updates.filter((update) => update.sessionUpdate === "config_option_update").length, 0);
  });
});

test("a model change keeps an approval mode changed in T3 meanwhile", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = async (command) => {
      if (command.type !== "model") return;
      fake.emit({ type: "thread.runtime-mode-updated", payload: { id: THREAD, modelSelection: { instanceId: "claudeAgent", model: "opus" }, runtimeMode: "full-access" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const response = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
    assert.deepEqual(fake.threadCommands.map((command) => command.type), ["model"], "no mode command");
    assert.equal(option(response.configOptions, "mode")?.currentValue, "full-access");
  });
});

test("when T3 applied a change but its reply failed, the editor is still told", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await menuSession(fake, context);
    fake.onThreadCommand = async (command) => {
      fake.emit({ type: "thread.model-selection-updated", payload: { id: THREAD, modelSelection: command.modelSelection, runtimeMode: "auto" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("connection dropped before the reply");
    };
    await assert.rejects(setOption(context, sessionId, "model", "claudeAgent::sonnet"), /connection dropped/);
    const update = editor.updates.filter((candidate) => candidate.sessionUpdate === "config_option_update").at(-1) as acp.ConfigOptionUpdate | undefined;
    assert.equal(option(update?.configOptions, "model")?.currentValue, "claudeAgent::sonnet");
  });
});

test("choices the editor replays right after a session opens are ignored", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await menuSession(fake, context, false);
      const replayed = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
      assert.equal(option(replayed.configOptions, "model")?.currentValue, "claudeAgent::opus", "the project default stays");
      await new Promise((resolve) => setTimeout(resolve, 250));
      const picked = await setOption(context, sessionId, "model", "claudeAgent::sonnet");
      assert.equal(option(picked.configOptions, "model")?.currentValue, "claudeAgent::sonnet", "a later pick applies");
      await startThread(context, fake, sessionId);
      assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgent", model: "sonnet" });
    },
    { ignoreReplayedChoicesMs: 200 },
  );
});

test("an unchanged session still follows T3's defaults after a replay was ignored", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await menuSession(fake, context, false);
      await setOption(context, sessionId, "effort", "high");
      fake.settings = { defaultModelSelection: { instanceId: "claudeAgentExtra", model: "opus" } };
      await startThread(context, fake, sessionId);
      assert.deepEqual(fake.created[0]?.modelSelection, { instanceId: "claudeAgentExtra", model: "opus" });
    },
    { ignoreReplayedChoicesMs: 1_000 },
  );
});

test("a pick made soon after the first prompt is applied, not taken for a replay", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await menuSession(fake, context, false);
      await startThread(context, fake, sessionId);
      const picked = await setOption(context, sessionId, "mode", "full-access");
      assert.equal(option(picked.configOptions, "mode")?.currentValue, "full-access");
      assert.deepEqual(fake.threadCommands, [{ type: "mode", threadId: THREAD, runtimeMode: "full-access" }]);
    },
    { ignoreReplayedChoicesMs: 60_000 },
  );
});

function shellThread(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    projectId: "project-1",
    title: `Thread ${id}`,
    modelSelection: { instanceId: "claudeAgent", model: "test-model" },
    runtimeMode: "full-access",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    latestUserMessageAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    ...fields,
  };
}

test("the editor is told the adapter can list, load, resume and close sessions", async () => {
  const fake = new FakeT3();
  const agent = new T3AcpAgent({ updateCheck: { disabled: true } }, fake.api());
  const app = acp.client({ name: "test-editor" });
  try {
    await app.connectWith(agent.app(), async (context) => {
      const response = await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(response.agentCapabilities?.loadSession, true);
      assert.ok(response.agentCapabilities?.sessionCapabilities?.list);
      assert.ok(response.agentCapabilities?.sessionCapabilities?.resume);
      assert.ok(response.agentCapabilities?.sessionCapabilities?.close);
      assert.ok((response.agentCapabilities?.sessionCapabilities as { title?: unknown } | undefined)?.title, "the editor may rename sessions");
      assert.equal(response.agentCapabilities?._meta?.["lathe/edit_rejections"], true, "Lathe may say which edits were rejected");
      assert.equal(response.agentCapabilities?._meta?.["lathe/skip_saved_defaults"], true, "Lathe needn't replay saved picks");
    });
  } finally {
    agent.close();
  }
});

test("session/list shows the project's listed threads, newest first, in pages", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [
    shellThread("old", { latestUserMessageAt: "2026-11-01T00:00:00.000Z" }),
    shellThread("new", { latestUserMessageAt: "2026-12-03T00:00:00.000Z" }),
    shellThread("no-message", { latestUserMessageAt: null, updatedAt: "2026-12-02T00:00:00.000Z" }),
    shellThread("archived", { archivedAt: "2026-12-01T00:00:00.000Z" }),
    shellThread("deleted", { deletedAt: "2026-12-01T00:00:00.000Z" }),
    shellThread("subagent", { lineage: { parentThreadId: "new", relationshipToParent: "subagent", rootThreadId: "new" } }),
    shellThread("side-chat", { lineage: { parentThreadId: "new", relationshipToParent: null, rootThreadId: "new", sideChat: true } }),
    shellThread("other-project", { projectId: "project-2" }),
    ...Array.from({ length: 55 }, (_, index) => shellThread(`bulk-${index}`, { latestUserMessageAt: "2026-10-01T00:00:00.000Z" })),
  ];
  await withAgent(fake, async (context) => {
    const first = await context.request(acp.methods.agent.session.list, { cwd: fake.workspace });
    assert.deepEqual(
      first.sessions.slice(0, 4).map((session) => session.sessionId),
      ["new", "no-message", "old", "bulk-0"],
    );
    assert.equal(first.sessions[0]?.title, "Thread new");
    assert.equal(first.sessions[0]?.cwd, fake.workspace);
    assert.equal(first.sessions[0]?.updatedAt, "2026-12-03T00:00:00.000Z");
    assert.equal(first.sessions.length, 50);
    assert.ok(first.nextCursor);
    const second = await context.request(acp.methods.agent.session.list, { cwd: fake.workspace, cursor: first.nextCursor });
    assert.equal(second.sessions.length, 8);
    assert.equal(second.nextCursor ?? undefined, undefined);
    const ids = new Set([...first.sessions, ...second.sessions].map((session) => session.sessionId));
    for (const hidden of ["archived", "deleted", "subagent", "side-chat", "other-project"]) assert.ok(!ids.has(hidden), hidden);

    const elsewhere = await context.request(acp.methods.agent.session.list, { cwd: os.tmpdir() });
    assert.deepEqual(elsewhere.sessions, []);
  });
});

test("session/list without a folder lists a thread under the folder it runs in", async () => {
  const fake = new FakeT3();
  const repo = path.join(fake.workspace, "repo");
  fake.shellThreads = [shellThread("in-repo", { worktreePath: repo }), shellThread("at-root", { latestUserMessageAt: "2026-01-01T00:00:00.000Z" })];
  await withAgent(fake, async (context) => {
    const listed = await context.request(acp.methods.agent.session.list, {});
    const cwds = Object.fromEntries(listed.sessions.map((session) => [session.sessionId, session.cwd]));
    assert.equal(cwds["in-repo"], repo);
    assert.equal(cwds["at-root"], fake.workspace);
  });
});

test("session/load replays the thread's history in order, with full edits", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1", { title: "Fix the build", runtimeMode: "approval-required" })];
  fake.runs = [{ id: "run-a", status: "completed" }];
  const items = [
    { id: "u-1", type: "user_message", runId: "run-a", ordinal: 1, status: "completed", text: "Fix the build" },
    { id: "edit-1", type: "file_change", runId: "run-a", ordinal: 3, status: "completed", fileName: path.join(fake.workspace, "a.ts") },
    { id: "a-1", type: "assistant_message", runId: "run-a", ordinal: 2, status: "completed", text: "Looking." },
    { id: "a-2", type: "assistant_message", runId: "run-a", ordinal: 4, status: "completed", text: "Done." },
  ];
  fake.turnItems = items;
  fake.visibleTurnItems = [items[0], items[2], items[1], items[3]].map((item, position) => ({ position, item }));
  fake.fullItems.set("edit-1", { ...items[1], oldStr: "old", newStr: "new" });
  await withAgent(fake, async (context, editor) => {
    const loaded = await context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    assert.deepEqual(fake.subscribedThreads, ["t-1"]);
    const kinds = editor.updates.map((update) => update.sessionUpdate);
    assert.deepEqual(kinds, ["user_message_chunk", "agent_message_chunk", "tool_call", "agent_message_chunk", "tool_call_update"]);
    const diff = (editor.updates[4] as acp.ToolCallUpdate).content?.[0];
    assert.equal(diff?.type, "diff", "the full edit arrives before the load returns");
    const mode = loaded.configOptions?.find((option) => option.id === "mode");
    assert.equal(mode?.type === "select" ? mode.currentValue : undefined, "approval-required", "the thread's own mode is shown");

    // A later prompt goes to the same thread, without creating one.
    runOnDispatch(fake, "run-b", () => {
      fake.item("run-b", { id: "a-3", type: "assistant_message", status: "completed", text: "Again." });
      fake.emit({ type: "run.updated", payload: { id: "run-b", status: "completed" } });
    });
    await prompt(context, "t-1", "and again");
    assert.equal(fake.created.length, 0);
    assert.equal(fake.dispatched.length, 1);
  });
});

test("a run still going when a session is resumed continues without repeating its text", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-2")];
  fake.runs = [{ id: "run-live", status: "running" }];
  fake.turnItems = [
    { id: "u-1", type: "user_message", runId: "run-live", ordinal: 1, status: "completed", text: "Write a poem" },
    { id: "a-1", type: "assistant_message", runId: "run-live", ordinal: 2, status: "running", text: "Roses are" },
  ];
  await withAgent(fake, async (context, editor) => {
    await context.request(acp.methods.agent.session.resume, { sessionId: "t-2", cwd: fake.workspace });
    assert.deepEqual(editor.updates, [], "resume sends no history");
    fake.item("run-live", { id: "a-1", type: "assistant_message", status: "running", text: "Roses are red" });
    await waitFor(() => editor.updates.length === 1);
    assert.equal((editor.updates[0] as unknown as { content: { text: string } }).content.text, " red");
  });
});

test("loading a session the editor never prompted in starts its thread with that id", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await context.request(acp.methods.agent.session.close, { sessionId });
    await context.request(acp.methods.agent.session.load, { sessionId, cwd: fake.workspace, mcpServers: [] });
    assert.equal(fake.subscriptions.length, 0, "nothing to watch until the first prompt");
    await startThread(context, fake, sessionId);
    assert.equal(fake.created[0]?.threadId, sessionId);
  });
});

test("loading a deleted thread fails clearly", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("gone", { deletedAt: "2026-12-01T00:00:00.000Z" })];
  await withAgent(fake, async (context) => {
    await assert.rejects(
      context.request(acp.methods.agent.session.load, { sessionId: "gone", cwd: fake.workspace, mcpServers: [] }),
      /deleted/,
    );
  });
});

test("closing a session stops watching its thread", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-3")];
  await withAgent(fake, async (context) => {
    await context.request(acp.methods.agent.session.load, { sessionId: "t-3", cwd: fake.workspace, mcpServers: [] });
    await context.request(acp.methods.agent.session.close, { sessionId: "t-3" });
    assert.equal(fake.live.interrupted, true);
    await assert.rejects(prompt(context, "t-3", "hello"), /Unknown session/);
  });
});

test("T3's title for the thread reaches the editor, but not the placeholder it was created with", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    fake.thread = { id: THREAD, title: path.basename(fake.workspace) };
    await startThread(context, fake, sessionId);
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: path.basename(fake.workspace) } });
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Fix the flaky test", updatedAt: "2026-12-04T00:00:00.000Z" } });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
    const infos = editor.updates.filter((update) => update.sessionUpdate === "session_info_update");
    assert.deepEqual(infos, [{ sessionUpdate: "session_info_update", title: "Fix the flaky test", updatedAt: "2026-12-04T00:00:00.000Z" }]);
  });
});

/** session/set_title is unstable in ACP, so the stable client's types don't list it. */
function setTitle(context: acp.ClientContext, sessionId: string, title: string): Promise<{ title: string }> {
  return (context.request as unknown as (method: string, params: unknown) => Promise<{ title: string }>)("session/set_title", { sessionId, title });
}

test("renaming a session in the editor renames its T3 thread, and T3's echo isn't sent back", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const response = await setTitle(context, sessionId, "  Fix   the flaky test ");
    assert.equal(response.title, "Fix the flaky test");
    assert.deepEqual(fake.threadCommands, [{ type: "title", threadId: THREAD, title: "Fix the flaky test" }]);
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Fix the flaky test" } });
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Renamed in T3" } });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
    const infos = editor.updates.filter((update) => update.sessionUpdate === "session_info_update");
    assert.deepEqual(infos, [{ sessionUpdate: "session_info_update", title: "Renamed in T3" }]);
  });
});

test("Devin's own Rename request renames the T3 thread the same way", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      const rename = (method: string, params: unknown) => (context.request as unknown as (method: string, params: unknown) => Promise<unknown>)(method, params);
      await rename("_cognition.ai/session/rename", { sessionId, title: " Devin   name " });
      assert.deepEqual(fake.threadCommands, [{ type: "title", threadId: THREAD, title: "Devin name" }]);
      await assert.rejects(rename("_cognition.ai/session/rename", { sessionId }), (error: { code?: number }) => error.code === -32602);
    },
    { devin: true },
  );
});

test("a session renamed before its first prompt creates its T3 thread with that name, kept from T3's titling", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    assert.equal((await setTitle(context, sessionId, "Release notes")).title, "Release notes");
    assert.equal(fake.created.length, 0, "no empty T3 thread for a rename");
    assert.deepEqual(fake.threadCommands, []);
    await startThread(context, fake, sessionId);
    assert.equal(fake.created.length, 1);
    assert.equal(fake.created[0]!.title, "Release notes");
    assert.equal(fake.created[0]!.titleRenamed, true);
  });
});

test("a session never renamed creates its thread with the placeholder T3 may replace", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    assert.equal(fake.created[0]!.title, path.basename(fake.workspace));
    assert.equal(fake.created[0]!.titleRenamed, undefined);
  });
});

test("a rename while the thread is being created goes to the thread once it exists", async () => {
  const fake = new FakeT3();
  const creating = gate();
  fake.createThreadGate = creating.promise;
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    const started = startThread(context, fake, sessionId);
    await waitFor(() => fake.created.length === 1);
    const renamed = setTitle(context, sessionId, "Late name");
    creating.release();
    assert.equal((await renamed).title, "Late name");
    await started;
    assert.deepEqual(fake.threadCommands, [{ type: "title", threadId: THREAD, title: "Late name" }]);
  });
});

test("T3's echo of a rename is not sent back even when it arrives before T3's reply", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.onThreadCommand = (command) => {
      if (command.type === "title") fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: command.title } });
    };
    await setTitle(context, sessionId, "Early echo");
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Later T3 rename" } });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
    assert.deepEqual(
      editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
      ["Later T3 rename"],
    );
  });
});

test("renames sent together reach T3 in order, and the older one's late echo doesn't undo the newer", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const first = gate();
    fake.onThreadCommand = async (command) => {
      if (command.title === "First") await first.promise;
    };
    const one = setTitle(context, sessionId, "First");
    const two = setTitle(context, sessionId, "Second");
    await waitFor(() => fake.threadCommands.length === 0);
    first.release();
    await Promise.all([one, two]);
    assert.deepEqual(fake.threadCommands.map((command) => command.title), ["First", "Second"]);
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "First" } });
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Second" } });
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "From T3" } });
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
    assert.deepEqual(
      editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
      ["From T3"],
    );
  });
});

test("a snapshot taken before a rename doesn't put the placeholder back in the editor", async () => {
  const fake = new FakeT3();
  fake.holdSnapshot = true;
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    const started = startThread(context, fake, sessionId);
    await waitFor(() => fake.subscriptions.length === 1);
    await setTitle(context, sessionId, "Named early");
    fake.live.onValues([{ kind: "snapshot", projection: { runs: [], turnItems: [], thread: { id: THREAD, title: path.basename(fake.workspace) } } }]);
    fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Named early" } });
    fake.emit({ type: "run.created", payload: { id: "run-start", userMessageId: fake.dispatched[0]?.messageId, status: "completed" } });
    await started;
    assert.deepEqual(editor.updates.filter((update) => update.sessionUpdate === "session_info_update"), []);
  });
});

test("a listed session the editor hasn't opened is renamed in T3; a subagent's or unknown one is refused", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1"), { ...shellThread("t-2"), archivedAt: "2026-12-01T00:00:00.000Z" }];
  await withAgent(fake, async (context) => {
    assert.equal((await setTitle(context, "t-1", "From the sidebar")).title, "From the sidebar");
    assert.deepEqual(fake.threadCommands, [{ type: "title", threadId: "t-1", title: "From the sidebar" }]);
    await assert.rejects(setTitle(context, "t-2", "Archived"), (error: { code?: number }) => error.code === -32002);
    await assert.rejects(setTitle(context, "missing", "Name"), (error: { code?: number }) => error.code === -32002);
  });
});

test("if a rename's echo never matches, T3's latest title reaches the editor after a while", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      await setTitle(context, sessionId, "A very long name");
      // T3 stored it differently, so the exact echo never comes.
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "A very long" } });
      assert.deepEqual(editor.updates.filter((update) => update.sessionUpdate === "session_info_update"), []);
      await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
      assert.deepEqual(
        editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
        ["A very long"],
      );
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Renamed in T3" } });
      await waitFor(() => editor.updates.filter((update) => update.sessionUpdate === "session_info_update").length === 2);
    },
    { titleSettleMs: 30 },
  );
});

test("a rename while a loaded session's snapshot is on its way isn't stuck waiting for an echo", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.holdSnapshot = true;
  await withAgent(fake, async (context, editor) => {
    const loading = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.subscriptions.length === 1);
    await setTitle(context, "t-1", "New");
    // T3 applied the rename before taking the snapshot, so no separate echo follows.
    fake.live.onValues([{ kind: "snapshot", projection: { runs: [], turnItems: [], thread: { id: "t-1", title: "New" } } }]);
    await loading;
    fake.live.onValues([{ kind: "event", event: { type: "thread.metadata-updated", payload: { id: "t-1", title: "From T3" } } }]);
    await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
    assert.deepEqual(
      editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
      ["From T3"],
    );
  });
});

test("a T3 rename seen while an editor rename fails reaches the editor", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.onThreadCommand = (command) => {
      if (command.type !== "title") return;
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Renamed in T3" } });
      throw new Error("refused");
    };
    await assert.rejects(setTitle(context, sessionId, "Mine"), /refused/);
    assert.deepEqual(
      editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
      ["Renamed in T3"],
    );
  });
});

test("a title T3 sent before a newer rename isn't adopted when that rename's wait runs out", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      await setTitle(context, sessionId, "First");
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Stale" } });
      await setTitle(context, sessionId, "Second");
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.deepEqual(editor.updates.filter((update) => update.sessionUpdate === "session_info_update"), []);
    },
    { titleSettleMs: 30 },
  );
});

test("an earlier rename's wait running out doesn't cut short a newer rename in flight", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      await setTitle(context, sessionId, "First");
      const slow = gate();
      let secondSent = false;
      fake.onThreadCommand = async (command) => {
        if (command.title !== "Second") return;
        secondSent = true;
        await slow.promise;
      };
      const second = setTitle(context, sessionId, "Second");
      await waitFor(() => secondSent);
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Stale" } });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(editor.updates.filter((update) => update.sessionUpdate === "session_info_update"), []);
      slow.release();
      await second;
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Second" } });
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "From T3" } });
      await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
      assert.deepEqual(
        editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
        ["From T3"],
      );
    },
    { titleSettleMs: 30 },
  );
});

test("a newer rename failing gives back what T3 said while an earlier rename waits", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      await setTitle(context, sessionId, "First");
      fake.emit({ type: "thread.metadata-updated", payload: { id: THREAD, title: "Renamed in T3" } });
      fake.onThreadCommand = () => {
        throw new Error("refused");
      };
      await assert.rejects(setTitle(context, sessionId, "Second"), /refused/);
      await waitFor(() => editor.updates.some((update) => update.sessionUpdate === "session_info_update"));
      assert.deepEqual(
        editor.updates.filter((update) => update.sessionUpdate === "session_info_update").map((update) => (update as { title?: string }).title),
        ["Renamed in T3"],
      );
    },
    { titleSettleMs: 30 },
  );
});

test("a thread whose project was deleted can't be renamed", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.projectDeletedAt = "2026-12-01T00:00:00.000Z";
  await withAgent(fake, async (context) => {
    await assert.rejects(setTitle(context, "t-1", "Name"), (error: { code?: number }) => error.code === -32002);
    assert.deepEqual(fake.threadCommands, []);
  });
});

test("an empty title, an unknown session and a rename T3 refuses are errors", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await assert.rejects(setTitle(context, sessionId, "   "), /empty/);
    await assert.rejects(setTitle(context, "nope", "Name"), /Unknown session/);
    await assert.rejects(
      (context.request as unknown as (method: string, params: unknown) => Promise<unknown>)("session/set_title", { sessionId }),
      (error: { code?: number }) => error.code === -32602,
    );
    await startThread(context, fake, sessionId);
    fake.onThreadCommand = () => {
      throw new Error("thread is archived");
    };
    await assert.rejects(setTitle(context, sessionId, "Name"), /thread is archived/);
  });
});

function gate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** A finished thread whose one edit needs a full-item fetch. */
function threadWithEdit(fake: FakeT3, id: string): void {
  fake.shellThreads = [shellThread(id)];
  fake.runs = [{ id: "run-a", status: "completed" }];
  const edit = { id: "edit-1", type: "file_change", runId: "run-a", ordinal: 1, status: "completed", fileName: path.join(fake.workspace, "a.ts") };
  fake.turnItems = [edit];
  fake.fullItems.set("edit-1", { ...edit, oldStr: "old", newStr: "new" });
}

test("overlapping loads of one session leave only the newest watching", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  const shell = gate();
  fake.shellGate = shell.promise;
  await withAgent(fake, async (context) => {
    const first = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    const second = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.shellCalls === 2);
    shell.release();
    const results = await Promise.allSettled([first, second]);
    assert.equal(results[1].status, "fulfilled");
    assert.equal(results[0].status, "rejected", "the replaced load says so");
    assert.equal(fake.subscriptions.filter((subscription) => !subscription.interrupted).length, 1);
    await context.request(acp.methods.agent.session.close, { sessionId: "t-1" });
    assert.ok(fake.subscriptions.every((subscription) => subscription.interrupted));
  });
});

test("a session closed while its history loads sends nothing more", async () => {
  const fake = new FakeT3();
  threadWithEdit(fake, "t-1");
  const fetches = gate();
  fake.turnItemGate = fetches.promise;
  await withAgent(fake, async (context, editor) => {
    const loading = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.turnItemCalls === 1);
    await context.request(acp.methods.agent.session.close, { sessionId: "t-1" });
    const before = editor.updates.length;
    fetches.release();
    await assert.rejects(loading, /closed or reopened/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(editor.updates.length, before);
  });
});

test("a prompt sent while a session is still loading waits for its history", async () => {
  const fake = new FakeT3();
  threadWithEdit(fake, "t-1");
  const fetches = gate();
  fake.turnItemGate = fetches.promise;
  await withAgent(fake, async (context) => {
    const loading = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.turnItemCalls === 1);
    runOnDispatch(fake, "run-b", () => fake.emit({ type: "run.updated", payload: { id: "run-b", status: "completed" } }));
    const prompted = prompt(context, "t-1", "next question");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.dispatched.length, 0, "not sent before the history is in");
    fetches.release();
    await loading;
    await prompted;
    assert.equal(fake.dispatched.length, 1);
  });
});

test("resuming a thread whose settings changed in T3 sends nothing before the response", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-2", { runtimeMode: "auto" })];
  fake.thread = { id: "t-2", modelSelection: { instanceId: "claudeAgent", model: "test-model" }, runtimeMode: "full-access" };
  await withAgent(fake, async (context, editor) => {
    const resumed = await context.request(acp.methods.agent.session.resume, { sessionId: "t-2", cwd: fake.workspace });
    assert.deepEqual(editor.updates, []);
    const mode = resumed.configOptions?.find((option) => option.id === "mode");
    assert.equal(mode?.type === "select" ? mode.currentValue : undefined, "full-access", "the response shows the snapshot's mode");
  });
});

test("a thread whose project was deleted cannot be loaded", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.projectDeletedAt = "2026-12-01T00:00:00.000Z";
  await withAgent(fake, async (context) => {
    await assert.rejects(
      context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] }),
      /no longer exists/,
    );
  });
});

test("later pages of a listing reuse the first page's snapshot", async () => {
  const fake = new FakeT3();
  fake.shellThreads = Array.from({ length: 120 }, (_, index) => shellThread(`bulk-${index}`));
  await withAgent(fake, async (context) => {
    let cursor: string | undefined;
    const ids: string[] = [];
    do {
      const page = await context.request(acp.methods.agent.session.list, cursor === undefined ? {} : { cursor });
      ids.push(...page.sessions.map((session) => session.sessionId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.equal(ids.length, 120);
    assert.equal(new Set(ids).size, 120);
    assert.equal(fake.shellCalls, 1);
    await context.request(acp.methods.agent.session.list, {});
    assert.equal(fake.shellCalls, 2, "a new listing reads T3 again");
  });
});

test("a malformed list cursor is refused", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    await assert.rejects(context.request(acp.methods.agent.session.list, { cursor: "10abc" }), /Bad cursor/);
  });
});

test("a menu change queued behind another is dropped once the session closes", async () => {
  const fake = new FakeT3();
  fake.providers = [
    {
      instanceId: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      models: [
        { slug: "test-model", name: "Test" },
        { slug: "other-model", name: "Other" },
      ],
    },
  ];
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const slow = gate();
    fake.onThreadCommand = () => slow.promise;
    const first = context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "mode", value: "auto" });
    const second = context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "mode", value: "approval-required" });
    await context.request(acp.methods.agent.session.close, { sessionId });
    slow.release();
    await first.catch(() => undefined);
    await assert.rejects(second, /Unknown session/);
    assert.deepEqual(fake.threadCommands.map((command) => command.runtimeMode), ["auto"]);
  });
});

/** An editor that keeps permission prompts open until they are withdrawn. */
function holdPrompts(editor: Editor): void {
  editor.permissionAnswer = (_request, signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }));
    });
}

test("an approval in a run T3 started is asked in the editor and the answer goes to T3", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.item("run-phone", { id: "approval-9", type: "approval_request", status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
    await waitFor(() => fake.responses.length === 1);
    assert.equal(editor.permissionRequests.length, 1);
    assert.deepEqual(fake.responses, [{ requestId: "req-9", decision: "accept" }]);
  });
});

test("a prompt for a T3-started run is withdrawn once the approval is answered in T3", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    fake.item("run-phone", { id: "approval-9", type: "approval_request", status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.emit({ type: "runtime-request.updated", payload: { id: "req-9", status: "resolved" } });
    await waitFor(() => editor.withdrawn === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.responses, [], "nothing is sent for an approval T3 already has");
  });
});

test("a prompt for a T3-started run that the editor drops leaves the approval open in T3", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    editor.permissionAnswer = () => ({ outcome: { outcome: "cancelled" } });
    fake.item("run-phone", { id: "approval-9", type: "approval_request", status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.item("run-phone", { id: "approval-9", type: "approval_request", status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.responses, []);
    assert.equal(editor.permissionRequests.length, 1, "not asked again in the same session");
  });
});

test("closing a session withdraws its open prompts", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    fake.item("run-phone", { id: "approval-9", type: "approval_request", status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
    await waitFor(() => editor.permissionRequests.length === 1);
    await context.request(acp.methods.agent.session.close, { sessionId });
    await waitFor(() => editor.withdrawn === 1);
    assert.deepEqual(fake.responses, []);
  });
});

test("reopening a thread with an open approval asks for it", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-5")];
  fake.runs = [{ id: "run-phone", status: "waiting" }];
  fake.turnItems = [
    { id: "approval-9", type: "approval_request", runId: "run-phone", ordinal: 1, status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" },
  ];
  await withAgent(fake, async (context, editor) => {
    await context.request(acp.methods.agent.session.load, { sessionId: "t-5", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.responses.length === 1);
    assert.equal(editor.permissionRequests.length, 1);
  });
});

test("the waiting card says what it waits for", async () => {
  const fake = new FakeT3();
  fake.runs = [{ id: "run-other", status: "running" }];
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    fake.onDispatch = (messageId) => {
      fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: messageId, status: "cancelled" } });
    };
    await prompt(context, sessionId, "after that");
    const card = editor.updates.find((update) => update.sessionUpdate === "tool_call") as acp.ToolCall | undefined;
    assert.deepEqual((card?.rawInput as { waitingFor?: unknown } | undefined)?.waitingFor, ["run-other"]);
  });
});

function phoneApproval(fake: FakeT3, status = "pending"): void {
  fake.item("run-phone", { id: "approval-9", type: "approval_request", status, requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" });
}

test("an approval settled in T3 while an editor prompt waits behind its run is withdrawn", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    fake.emit({ type: "run.created", payload: { id: "run-phone", status: "running" } });
    phoneApproval(fake);
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-mine", userMessageId: messageId, status: "queued" } });
    const queued = prompt(context, sessionId, "after that");
    await waitFor(() => fake.dispatched.length === 2);
    fake.emit({ type: "runtime-request.updated", payload: { id: "req-9", status: "resolved" } });
    await waitFor(() => editor.withdrawn === 1);
    fake.emit({ type: "run.updated", payload: { id: "run-mine", status: "completed" } });
    await queued;
    assert.deepEqual(fake.responses, []);
  });
});

test("an approval settled before its run's first item is never asked", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "runtime-request.updated", payload: { id: "req-9", status: "resolved" } });
    phoneApproval(fake);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(editor.permissionRequests.length, 0);
  });
});

test("a T3-started run that ends takes its open prompt with it", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    phoneApproval(fake);
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.emit({ type: "run.updated", payload: { id: "run-phone", status: "cancelled" } });
    await waitFor(() => editor.withdrawn === 1);
    assert.deepEqual(fake.responses, []);
  });
});

test("an editor prompt whose run fails withdraws its open approval", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    holdPrompts(editor);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "approval-1", type: "approval_request", status: "pending", requestId: "req-1", requestKind: "command", prompt: "Allow make?" });
    });
    const finished = prompt(context, sessionId, "build it");
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.emit({ type: "run.updated", payload: { id: "run-1", status: "failed" } });
    await assert.rejects(finished);
    await waitFor(() => editor.withdrawn === 1);
    assert.deepEqual(fake.responses, []);
  });
});

test("an unknown option picked for a T3-started run declines nothing", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    editor.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "unexpected" } });
    phoneApproval(fake);
    await waitFor(() => editor.permissionRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.responses, []);
  });
});

test("an approval reported settled before it was reported open is not asked", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    phoneApproval(fake, "completed");
    phoneApproval(fake, "pending");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(editor.permissionRequests.length, 0);
  });
});

test("a reconnect snapshot withdraws prompts settled while cut off", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    phoneApproval(fake);
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.runs = [{ id: "run-phone", status: "completed" }];
    fake.live.fail(new Error("socket closed"));
    await waitFor(() => editor.withdrawn === 1, 3_000);
    assert.deepEqual(fake.responses, []);
  });
});

test("resuming a thread with an open approval does not ask before the response", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-6")];
  fake.runs = [{ id: "run-phone", status: "waiting" }];
  fake.turnItems = [
    { id: "approval-9", type: "approval_request", runId: "run-phone", ordinal: 1, status: "pending", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" },
  ];
  await withAgent(fake, async (context, editor) => {
    await context.request(acp.methods.agent.session.resume, { sessionId: "t-6", cwd: fake.workspace });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(editor.permissionRequests.length, 0);
  });
});

test("a reconnect snapshot withdraws a prompt answered while cut off in a run still going", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    holdPrompts(editor);
    phoneApproval(fake);
    await waitFor(() => editor.permissionRequests.length === 1);
    fake.runs = [{ id: "run-phone", status: "running" }];
    fake.turnItems = [{ id: "approval-9", type: "approval_request", runId: "run-phone", ordinal: 1, status: "completed", requestId: "req-9", requestKind: "command", prompt: "Allow npm test?" }];
    fake.live.fail(new Error("socket closed"));
    await waitFor(() => editor.withdrawn === 1, 3_000);
    assert.deepEqual(fake.responses, []);
  });
});

test("an open status other than pending does not settle an approval", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    fake.emit({ type: "runtime-request.updated", payload: { id: "req-9" } });
    phoneApproval(fake);
    await waitFor(() => fake.responses.length === 1);
    assert.equal(editor.permissionRequests.length, 1);
  });
});

const CHILD = "thread:subagent:child-1";

function subagentItem(status: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-item-1",
    type: "subagent",
    status,
    title: "Check the docs",
    subagentId: "node:task-1",
    origin: "app_owned",
    driver: "codex",
    childThreadId: CHILD,
    prompt: "Read the docs and report back.",
    result: null,
    ...fields,
  };
}

function isFinished(state: acp.StateUpdate | null | undefined): boolean {
  return state?.state === "idle" && (state as { stopReason?: unknown }).stopReason === "end_turn";
}

function updatesFor(editor: Editor, sessionId: string): acp.SessionUpdate[] {
  return editor.notifications.filter((notification) => notification.sessionId === sessionId).map((notification) => notification.update);
}

test("a T3 subagent becomes an ACP subagent session that streams its own thread", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "running" }],
    turnItems: [
      { id: "child-u", type: "user_message", runId: "child-run", ordinal: 1, status: "completed", text: "Read the docs and report back." },
      { id: "child-a", type: "assistant_message", runId: "child-run", ordinal: 2, status: "running", text: "Reading." },
    ],
    thread: { id: CHILD, title: "Docs check" },
  });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      let finishParent: () => void = () => {};
      runOnDispatch(fake, "run-1", () => {
        fake.item("run-1", subagentItem("running"));
        finishParent = () => {
          fake.item("run-1", subagentItem("completed", { result: "All good." }));
          fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
        };
      });
      const reply = prompt(context, sessionId, "delegate it");
      await waitFor(() => updatesFor(editor, CHILD).some((update) => update.sessionUpdate === "agent_message_chunk"));

      const parentUpdates = updatesFor(editor, sessionId);
      const announce = parentUpdates.find((update) => update.sessionUpdate === "subagent_update") as acp.SubagentUpdate | undefined;
      assert.equal(announce?.sessionId, CHILD);
      assert.equal(announce?.title, "Check the docs");
      assert.deepEqual(announce?.state, { state: "running" });
      assert.deepEqual(announce?.capabilities, { cancel: {} }, "a delegated task can be stopped");
      const outgoing = parentUpdates.find((update) => update.sessionUpdate === "session_message" && update.recipientSessionId === CHILD) as acp.SessionMessage | undefined;
      assert.equal(outgoing?.senderSessionId, sessionId);
      assert.deepEqual(outgoing?.content, [{ type: "text", text: "Read the docs and report back." }]);
      assert.ok(
        parentUpdates.indexOf(announce as acp.SessionUpdate) < parentUpdates.indexOf(outgoing as acp.SessionUpdate),
        "the child is announced before the message that draws its card",
      );
      assert.ok(
        editor.notifications.findIndex((notification) => notification.sessionId === CHILD) >
          editor.notifications.findIndex((notification) => notification.update.sessionUpdate === "subagent_update"),
        "nothing reaches the child before it is announced",
      );

      // The child's prompt is the parent's message to it, linked both ways; no user message is shown.
      const childUpdates = updatesFor(editor, CHILD);
      const info = childUpdates.find((update) => update.sessionUpdate === "session_info_update") as acp.SessionInfoUpdate | undefined;
      assert.equal(info?.title, "Docs check", "the subagent's own view gets its T3 title");
      assert.equal(childUpdates.some((update) => update.sessionUpdate === "user_message_chunk"), false);
      const incoming = childUpdates.find((update) => update.sessionUpdate === "session_message") as acp.SessionMessage | undefined;
      assert.equal(incoming?.messageId, "child-u");
      assert.equal(incoming?.senderSessionId, sessionId);
      assert.equal(incoming?.senderMessageId, outgoing?.messageId);
      await waitFor(() =>
        updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "session_message" && update.recipientMessageId === "child-u"),
      );

      fake.emitTo(CHILD, { type: "turn-item.updated", runId: "child-run", payload: { id: "child-a", type: "assistant_message", runId: "child-run", status: "completed", text: "Reading. Done." } });
      await waitFor(() => updatesFor(editor, CHILD).filter((update) => update.sessionUpdate === "agent_message_chunk").length === 2);

      finishParent();
      assert.equal((await reply).stopReason, "end_turn");
      const last = updatesFor(editor, sessionId).filter((update) => update.sessionUpdate === "subagent_update").at(-1) as acp.SubagentUpdate;
      assert.deepEqual(last.state, { state: "idle", stopReason: "end_turn" });
      assert.equal(last.capabilities, null, "a finished task can no longer be stopped");
      assert.equal(
        updatesFor(editor, sessionId).filter((update) => update.sessionUpdate === "subagent_update").length,
        2,
        "an unchanged task sends nothing more",
      );
    },
    { subagents: true },
  );
});

test("a subagent's edits rejected in Lathe reach its parent thread with the next message", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "running" }],
    turnItems: [{ id: "child-u", type: "user_message", runId: "child-run", ordinal: 1, status: "completed", text: "Read the docs and report back." }],
    thread: { id: CHILD, title: "Docs check" },
  });
  await (await claimRejected(THREAD)).commit();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => {
        fake.item("run-1", subagentItem("running"));
        fake.item("run-1", subagentItem("completed", { result: "All good." }));
        fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      });
      await prompt(context, sessionId, "delegate it");
      await waitFor(() => updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "subagent_update"));
      const edit = { path: path.join(fake.workspace, "docs.md"), oldText: "old\n", newText: "new\n", line: 0 };
      await context.notify("_lathe/edits_rejected", { sessionId: CHILD, edits: [edit] });
      fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: `run-${id}`, userMessageId: id, status: "completed" } });
      await prompt(context, sessionId, "next");
      const sent = fake.dispatched.at(-1)?.context as { records: Array<Record<string, unknown>> } | undefined;
      assert.deepEqual(sent?.records.map((record) => record.label), ["Rejected: docs.md"]);
    },
    { subagents: true },
  );
});

test("without ACP subagent support a T3 subagent is a plain card with its result", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", subagentItem("completed", { result: "All good." }));
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    });
    await prompt(context, sessionId, "delegate it");
    assert.equal(fake.subscribedThreads.includes(CHILD), false);
    const card = editor.updates.find((update) => update.sessionUpdate === "tool_call") as acp.ToolCall | undefined;
    assert.equal(card?.title, "Check the docs");
    assert.equal(card?.status, "completed");
    assert.deepEqual(card?.content, [{ type: "content", content: { type: "text", text: "All good." } }]);
  });
});

test("stopping a subagent from the editor stops the T3 task and its running thread", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscribedThreads.includes(CHILD));
      await new Promise((resolve) => setTimeout(resolve, 10));
      await context.notify(acp.methods.agent.session.cancel, { sessionId: CHILD });
      await waitFor(() => fake.stoppedSubagents.length === 1 && fake.interrupted.length === 1);
      assert.deepEqual(fake.stoppedSubagents, [{ threadId: THREAD, runId: "run-phone", subagentId: "node:task-1" }]);
      assert.deepEqual(fake.interrupted, [{ threadId: CHILD, runId: "child-run" }]);
      await assert.rejects(prompt(context, CHILD, "hello"), /subagent/);
    },
    { subagents: true },
  );
});

test("an approval inside a subagent is asked on the subagent's session and answered in its thread", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscriptions.some((subscription) => subscription.threadId === CHILD));
      await new Promise((resolve) => setTimeout(resolve, 10));
      fake.emitTo(CHILD, {
        type: "turn-item.updated",
        runId: "child-run",
        payload: { id: "approval-c", type: "approval_request", runId: "child-run", status: "pending", requestId: "req-c", requestKind: "command", prompt: "Allow ls?" },
      });
      await waitFor(() => fake.responses.length === 1);
      assert.equal(editor.permissionRequests[0]?.sessionId, CHILD);
      assert.deepEqual(fake.responseThreads, [CHILD]);
    },
    { subagents: true },
  );
});

test("loading a thread replays its finished subagents' threads before returning, then stops watching them", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.runs = [{ id: "run-a", status: "completed" }];
  fake.turnItems = [
    { id: "u-1", type: "user_message", runId: "run-a", ordinal: 1, status: "completed", text: "Delegate it" },
    { ...subagentItem("completed", { result: "All good." }), runId: "run-a", ordinal: 2 },
    { id: "a-1", type: "assistant_message", runId: "run-a", ordinal: 3, status: "completed", text: "It said all good." },
  ];
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "completed" }],
    turnItems: [
      { id: "child-u", type: "user_message", runId: "child-run", ordinal: 1, status: "completed", text: "Read the docs and report back." },
      { id: "child-a", type: "assistant_message", runId: "child-run", ordinal: 2, status: "completed", text: "All good." },
    ],
  });
  await withAgent(
    fake,
    async (context, editor) => {
      await context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
      const childText = updatesFor(editor, CHILD).filter((update) => update.sessionUpdate === "agent_message_chunk");
      assert.equal(childText.length, 1, "the child's history arrives before the load returns");
      const announce = updatesFor(editor, "t-1").find((update) => update.sessionUpdate === "subagent_update") as acp.SubagentUpdate | undefined;
      assert.deepEqual(announce?.state, { state: "idle", stopReason: "end_turn" });
      assert.equal(announce?.capabilities, null);
      assert.equal(fake.watching(CHILD).interrupted, true, "a finished child is not watched");
      // The editor takes state sent during a load as history, so it is sent again afterwards.
      await waitFor(() => updatesFor(editor, "t-1").filter((update) => update.sessionUpdate === "subagent_update").length === 2);
      const resent = updatesFor(editor, "t-1").filter((update) => update.sessionUpdate === "subagent_update").at(-1) as acp.SubagentUpdate;
      assert.deepEqual(resent.state, { state: "idle", stopReason: "end_turn" });

      // The task runs again: the child is watched again.
      fake.emit({ type: "turn-item.updated", runId: "run-a", payload: { ...subagentItem("running"), runId: "run-a" } });
      await waitFor(() => fake.subscriptions.filter((subscription) => subscription.threadId === CHILD).length === 2);
      assert.equal(fake.watching(CHILD).interrupted, false);
    },
    { subagents: true },
  );
});

test("closing a session ends its subagent sessions", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscriptions.some((subscription) => subscription.threadId === CHILD));
      await context.request(acp.methods.agent.session.close, { sessionId });
      assert.equal(fake.watching(CHILD).interrupted, true);
      await assert.rejects(prompt(context, CHILD, "hello"), /Unknown session/);
    },
    { subagents: true },
  );
});

function devinMetaOf(update: acp.SessionUpdate): Record<string, unknown> {
  return ((update as { _meta?: Record<string, unknown> })._meta ?? {}) as Record<string, unknown>;
}

test("in Devin a T3 subagent is an inline block on the parent's session holding its thread's updates", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "running" }],
    turnItems: [
      { id: "child-u", type: "user_message", runId: "child-run", ordinal: 1, status: "completed", text: "Read the docs and report back." },
      { id: "child-a", type: "assistant_message", runId: "child-run", ordinal: 2, status: "running", text: "Reading." },
    ],
    thread: { id: CHILD, title: "Docs check" },
  });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      let finishParent: () => void = () => {};
      runOnDispatch(fake, "run-1", () => {
        fake.item("run-1", subagentItem("running"));
        finishParent = () => {
          fake.item("run-1", subagentItem("completed", { result: "All good." }));
          fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
        };
      });
      const reply = prompt(context, sessionId, "delegate it");
      const inBlock = (update: acp.SessionUpdate) => devinMetaOf(update)["cognition.ai/subagent_context"] !== undefined;
      await waitFor(() => updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "agent_message_chunk" && inBlock(update)));

      assert.equal(editor.notifications.some((notification) => notification.sessionId === CHILD), false, "nothing goes to a session Devin doesn't know");
      const updates = updatesFor(editor, sessionId);
      const opened = updates.find((update) => update.sessionUpdate === "tool_call");
      assert.deepEqual(devinMetaOf(opened!)["cognition.ai/subagent_started"], {
        agentId: CHILD,
        title: "Check the docs",
        task: "Read the docs and report back.",
        depth: 0,
        isBackground: false,
      });
      const childText = updates.find((update) => update.sessionUpdate === "agent_message_chunk" && inBlock(update))!;
      assert.deepEqual(devinMetaOf(childText)["cognition.ai/subagent_context"], { parentAgentId: CHILD });
      assert.ok(updates.indexOf(opened!) < updates.indexOf(childText), "the block opens before its contents");
      for (const kind of ["subagent_update", "session_message", "session_info_update"]) {
        assert.equal(updates.some((update) => update.sessionUpdate === kind), false, kind);
      }
      assert.equal(updates.some((update) => update.sessionUpdate === "user_message_chunk" && inBlock(update)), false, "the task isn't repeated as a user message");

      finishParent();
      assert.equal((await reply).stopReason, "end_turn");
      const ended = updatesFor(editor, sessionId).filter((update) => devinMetaOf(update)["cognition.ai/subagent_completed"] !== undefined);
      assert.equal(ended.length, 1);
      assert.deepEqual(devinMetaOf(ended[0]!)["cognition.ai/subagent_completed"], { agentId: CHILD, success: true, summary: "All good.", depth: 0 });
    },
    { devinSubagents: true },
  );
});

test("Devin's Stop on a subagent block stops the T3 task, and the adapter offers Stop only to Devin", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscribedThreads.includes(CHILD));
      await assert.rejects(context.request("_cognition.ai/subagent/cancel", { sessionId, agentId: "nope" }), /No such subagent/);
      await assert.rejects(context.request("_cognition.ai/subagent/cancel", { sessionId: "other-session", agentId: CHILD }), /No such subagent/);
      await context.request("_cognition.ai/subagent/cancel", { sessionId, agentId: CHILD });
      await waitFor(() => fake.stoppedSubagents.length === 1 && fake.interrupted.length === 1);
      assert.deepEqual(fake.stoppedSubagents, [{ threadId: THREAD, runId: "run-phone", subagentId: "node:task-1" }]);
      assert.deepEqual(fake.interrupted, [{ threadId: CHILD, runId: "child-run" }]);
    },
    { devinSubagents: true },
  );
  const native = new FakeT3();
  native.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    native,
    async (context) => {
      const sessionId = await newSession(context, native);
      await startThread(context, native, sessionId);
      native.item("run-phone", subagentItem("running", { origin: "provider_native", driver: "codex" }));
      await waitFor(() => native.subscribedThreads.includes(CHILD));
      await assert.rejects(context.request("_cognition.ai/subagent/cancel", { sessionId, agentId: CHILD }), /can't stop/);
      assert.equal(native.stoppedSubagents.length, 0);
    },
    { devinSubagents: true },
  );
});

test("an approval inside a Devin subagent block is asked on the parent's session, tagged with the block", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscriptions.some((subscription) => subscription.threadId === CHILD));
      await new Promise((resolve) => setTimeout(resolve, 10));
      fake.emitTo(CHILD, {
        type: "turn-item.updated",
        runId: "child-run",
        payload: { id: "approval-c", type: "approval_request", runId: "child-run", status: "pending", requestId: "req-c", requestKind: "command", prompt: "Allow ls?" },
      });
      await waitFor(() => fake.responses.length === 1);
      assert.equal(editor.permissionRequests[0]?.sessionId, sessionId);
      assert.deepEqual((editor.permissionRequests[0]?.toolCall._meta as Record<string, unknown>)["cognition.ai/subagent_context"], { parentAgentId: CHILD });
      assert.deepEqual(fake.responseThreads, [CHILD]);
    },
    { devinSubagents: true },
  );
});

test("a nested subagent's Devin block sits inside its parent's block", async () => {
  const fake = new FakeT3();
  const GRANDCHILD = "thread:subagent:grandchild-1";
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "running" }],
    turnItems: [{ ...subagentItem("running", { id: "nested-item", subagentId: "node:nested", childThreadId: GRANDCHILD, title: "Nested" }), runId: "child-run", ordinal: 1 }],
  });
  fake.otherThreads.set(GRANDCHILD, { runs: [{ id: "g-run", status: "running" }], turnItems: [{ id: "g-a", type: "assistant_message", runId: "g-run", ordinal: 1, status: "running", text: "Deep." }] });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "agent_message_chunk"));
      const updates = updatesFor(editor, sessionId);
      const nested = updates.find((update) => (devinMetaOf(update)["cognition.ai/subagent_started"] as { agentId?: string } | undefined)?.agentId === GRANDCHILD)!;
      assert.deepEqual(devinMetaOf(nested)["cognition.ai/subagent_context"], { parentAgentId: CHILD });
      assert.equal((devinMetaOf(nested)["cognition.ai/subagent_started"] as { depth: number }).depth, 1);
      const deep = updates.find((update) => update.sessionUpdate === "agent_message_chunk")!;
      assert.deepEqual(devinMetaOf(deep)["cognition.ai/subagent_context"], { parentAgentId: GRANDCHILD });
    },
    { devinSubagents: true },
  );
});

for (const mode of ["devin", "acp"] as const) {
  test(`a subagent that finishes after the editor's turn ended still shows as finished (${mode})`, async () => {
    const fake = new FakeT3();
    fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
    await withAgent(
      fake,
      async (context, editor) => {
        const sessionId = await newSession(context, fake);
        runOnDispatch(fake, "run-1", () => {
          fake.item("run-1", subagentItem("running"));
          fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
        });
        assert.equal((await prompt(context, sessionId, "delegate it")).stopReason, "end_turn");
        await waitFor(() => fake.subscribedThreads.includes(CHILD));
        fake.item("run-1", subagentItem("completed", { result: "Done late." }));
        if (mode === "devin") {
          await waitFor(() => updatesFor(editor, sessionId).some((update) => devinMetaOf(update)["cognition.ai/subagent_completed"] !== undefined));
          const ended = updatesFor(editor, sessionId).find((update) => devinMetaOf(update)["cognition.ai/subagent_completed"] !== undefined)!;
          assert.deepEqual(devinMetaOf(ended)["cognition.ai/subagent_completed"], { agentId: CHILD, success: true, summary: "Done late.", depth: 0 });
        } else {
          await waitFor(() =>
            updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "subagent_update" && isFinished((update as acp.SubagentUpdate).state)),
          );
        }
        assert.equal(editor.updates.filter((update) => update.sessionUpdate === "tool_call" && !String(update.toolCallId).startsWith("subagent:")).length, 0, "no stray cards");
      },
      mode === "devin" ? { devinSubagents: true } : { subagents: true },
    );
  });
}

test("other items that name a child thread are not taken for subagents", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [], turnItems: [] });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => {
        fake.item("run-1", { ...subagentItem("running"), id: "fork-1", type: "fork" });
        fake.item("run-1", { ...subagentItem("running"), id: "handoff-1", type: "handoff" });
        fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      });
      await prompt(context, sessionId, "go");
      assert.equal(fake.subscribedThreads.includes(CHILD), false);
      assert.equal(editor.updates.some((update) => update.sessionUpdate === "subagent_update" || update.sessionUpdate === "tool_call"), false);
    },
    { subagents: true },
  );
});

test("a woken subagent catches up on what its new run did before it was watched again", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.runs = [{ id: "run-a", status: "completed" }];
  fake.turnItems = [{ ...subagentItem("completed"), runId: "run-a", ordinal: 1 }];
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "completed" }],
    turnItems: [{ id: "child-a", type: "assistant_message", runId: "child-run", ordinal: 1, status: "completed", text: "First." }],
  });
  await withAgent(
    fake,
    async (context, editor) => {
      await context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
      assert.equal(fake.watching(CHILD).interrupted, true);
      fake.otherThreads.set(CHILD, {
        runs: [{ id: "child-run", status: "completed" }, { id: "child-run-2", status: "running" }],
        turnItems: [
          { id: "child-a", type: "assistant_message", runId: "child-run", ordinal: 1, status: "completed", text: "First." },
          { id: "child-b", type: "assistant_message", runId: "child-run-2", ordinal: 2, status: "running", text: "Second." },
        ],
      });
      fake.emit({ type: "turn-item.updated", runId: "run-a", payload: { ...subagentItem("running"), runId: "run-a" } });
      await waitFor(() =>
        updatesFor(editor, CHILD).some((update) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text === "Second."),
      );
      const texts = updatesFor(editor, CHILD).filter((update) => update.sessionUpdate === "agent_message_chunk");
      assert.equal(texts.length, 2, "the earlier run is not repeated");
    },
    { subagents: true },
  );
});

test("a finished subagent keeps watching while its own subagent runs", async () => {
  const fake = new FakeT3();
  const GRANDCHILD = "thread:subagent:grandchild-1";
  fake.shellThreads = [shellThread("t-1")];
  fake.runs = [{ id: "run-a", status: "completed" }];
  fake.turnItems = [{ ...subagentItem("completed"), runId: "run-a", ordinal: 1 }];
  fake.otherThreads.set(CHILD, {
    runs: [{ id: "child-run", status: "completed" }],
    turnItems: [{ ...subagentItem("running", { id: "nested-item", subagentId: "node:nested", childThreadId: GRANDCHILD }), runId: "child-run", ordinal: 1 }],
  });
  fake.otherThreads.set(GRANDCHILD, { runs: [{ id: "g-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context, editor) => {
      await context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
      assert.equal(fake.watching(CHILD).interrupted, false, "the grandchild's updates arrive on the child's thread");
      // Closing the grandchild's own view does not stop the child from watching for its updates.
      await context.request(acp.methods.agent.session.close, { sessionId: GRANDCHILD });
      fake.emit({ type: "turn-item.updated", runId: "run-a", payload: { ...subagentItem("completed"), runId: "run-a", title: "Docs" } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(fake.watching(CHILD).interrupted, false);
      assert.ok(updatesFor(editor, CHILD).some((update) => update.sessionUpdate === "subagent_update" && update.sessionId === GRANDCHILD));
      fake.emitTo(CHILD, { type: "turn-item.updated", runId: "child-run", payload: { ...subagentItem("completed", { id: "nested-item", subagentId: "node:nested", childThreadId: GRANDCHILD }), runId: "child-run" } });
      await waitFor(() =>
        updatesFor(editor, CHILD).some(
          (update) => update.sessionUpdate === "subagent_update" && update.sessionId === GRANDCHILD && isFinished(update.state),
        ),
      );
    },
    { subagents: true },
  );
});

test("the parent's card still follows a subagent whose own view the editor closed", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [] });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.item("run-phone", subagentItem("running"));
      await waitFor(() => fake.subscribedThreads.includes(CHILD));
      await context.request(acp.methods.agent.session.close, { sessionId: CHILD });
      fake.item("run-phone", subagentItem("completed"));
      await waitFor(() =>
        updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "subagent_update" && isFinished(update.state)),
      );
      assert.equal(fake.subscribedThreads.filter((thread) => thread === CHILD).length, 1, "the closed child is not watched again");
    },
    { subagents: true },
  );
});

test("stopping a subagent uses the event's run when the item does not repeat it", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [], turnItems: [] });
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      await startThread(context, fake, sessionId);
      fake.emit({ type: "turn-item.updated", runId: "run-phone", payload: subagentItem("running") });
      await waitFor(() => fake.subscribedThreads.includes(CHILD));
      await context.notify(acp.methods.agent.session.cancel, { sessionId: CHILD });
      await waitFor(() => fake.stoppedSubagents.length === 1);
      assert.equal(fake.stoppedSubagents[0]?.runId, "run-phone");
    },
    { subagents: true },
  );
});

const QUESTION = {
  id: "ask-1",
  type: "user_input_request",
  status: "waiting",
  requestId: "q-1",
  questions: [
    {
      id: "auth",
      header: "Auth",
      question: "Which auth method?",
      options: [
        { label: "OAuth", description: "Sign in with a provider", value: "oauth" },
        { label: "API key", description: "Paste a key" },
      ],
    },
  ],
};

function cardsFor(editor: Editor, toolCallId: string): Array<Record<string, unknown>> {
  return editor.updates.filter(
    (update) => (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && (update as { toolCallId: string }).toolCallId === toolCallId,
  ) as unknown as Array<Record<string, unknown>>;
}

function cardText(card: Record<string, unknown> | undefined): string {
  const content = (card?.content as Array<{ content?: { text?: string } }> | undefined) ?? [];
  return content.map((block) => block.content?.text ?? "").join("\n");
}

test("an agent's question is asked as a form on its card, and the answer goes back to T3", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      editor.formAnswer = () => ({ action: "accept", content: { q0: "oauth" } });
      runOnDispatch(fake, "run-1", () => fake.item("run-1", QUESTION));
      const finished = prompt(context, sessionId, "add auth");
      await waitFor(() => fake.questionAnswers.length === 1);
      assert.deepEqual(fake.questionAnswers, [{ requestId: "q-1", answers: { auth: "oauth" } }]);
      const form = editor.forms[0] as unknown as { toolCallId?: string; requestedSchema: { properties: Record<string, unknown> } };
      assert.equal(form.toolCallId, "question:q-1", "the form sits on the question's card");
      assert.deepEqual(Object.keys(form.requestedSchema.properties), ["q0", "q0_other"]);
      assert.equal(cardText(cardsFor(editor, "question:q-1")[0]), "Which auth method?\n- OAuth: Sign in with a provider\n- API key: Paste a key");

      fake.item("run-1", { ...QUESTION, status: "completed", questionAnswer: { answers: { auth: "oauth" } } });
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      assert.deepEqual(await finished, { stopReason: "end_turn" });
      const last = cardsFor(editor, "question:q-1").at(-1);
      assert.equal(last?.status, "completed");
      assert.match(cardText(last), /Answer: OAuth/);
    },
    { forms: true },
  );
});

for (const [name, answer] of [
  ["declining", { action: "decline" }],
  ["closing", { action: "cancel" }],
  ["submitting empty", { action: "accept", content: {} }],
] as const) {
  test(`${name} a question's form leaves it open in T3 and says so on the card`, async () => {
    const fake = new FakeT3();
    await withAgent(
      fake,
      async (context, editor) => {
        const sessionId = await newSession(context, fake);
        editor.formAnswer = () => answer;
        runOnDispatch(fake, "run-1", () => fake.item("run-1", QUESTION));
        const finished = prompt(context, sessionId, "add auth");
        await waitFor(() => /Answer it in T3 Code, or stop the turn/.test(cardText(cardsFor(editor, "question:q-1").at(-1))));
        assert.equal(fake.questionAnswers.length, 0, "nothing is sent to T3");
        // Answered in T3 afterwards.
        fake.item("run-1", { ...QUESTION, status: "completed", questionAnswer: { answers: { auth: "API key" } } });
        fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
        await finished;
        const last = cardsFor(editor, "question:q-1").at(-1);
        assert.equal(last?.status, "completed");
        assert.match(cardText(last), /Answer: API key/);
        assert.equal(editor.forms.length, 1, "not asked again");
      },
      { forms: true },
    );
  });
}

test("a form the editor fails to show leaves the question to T3", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      editor.formAnswer = () => {
        throw new Error("no forms today");
      };
      runOnDispatch(fake, "run-1", () => fake.item("run-1", QUESTION));
      const finished = prompt(context, sessionId, "add auth");
      await waitFor(() => /Answer it in T3 Code/.test(cardText(cardsFor(editor, "question:q-1").at(-1))));
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      await finished;
      assert.equal(fake.questionAnswers.length, 0);
    },
    { forms: true },
  );
});

test("a question settled while the editor was cut off takes its form back on reconnect", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      editor.formAnswer = (_request, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ action: "cancel" })));
      runOnDispatch(fake, "run-1", () => fake.item("run-1", QUESTION));
      const finished = prompt(context, sessionId, "add auth");
      await waitFor(() => editor.forms.length === 1);
      fake.runs = [{ id: "run-1", userMessageId: fake.dispatched[0]!.messageId, status: "running" }];
      fake.turnItems = [{ ...QUESTION, runId: "run-1", status: "completed", questionAnswer: { answers: { auth: "oauth" } } }];
      fake.live.fail(new Error("socket closed"));
      await waitFor(() => editor.formsWithdrawn === 1);
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      await finished;
      assert.equal(fake.questionAnswers.length, 0);
    },
    { forms: true },
  );
});

test("a question answered in T3 takes its form back from the editor", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      editor.formAnswer = (_request, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ action: "cancel" })));
      runOnDispatch(fake, "run-1", () => fake.item("run-1", QUESTION));
      const finished = prompt(context, sessionId, "add auth");
      await waitFor(() => editor.forms.length === 1);
      fake.emit({ type: "runtime-request.updated", payload: { id: "q-1", status: "resolved" } });
      await waitFor(() => editor.formsWithdrawn === 1);
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      await finished;
      assert.equal(fake.questionAnswers.length, 0);
    },
    { forms: true },
  );
});

test("without editor forms, a question's card says to answer in T3", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", QUESTION);
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    });
    await prompt(context, sessionId, "add auth");
    assert.equal(editor.forms.length, 0);
    const card = cardsFor(editor, "question:q-1")[0];
    assert.equal(card?.title, "Question: Which auth method?");
    assert.match(cardText(card), /- OAuth: Sign in with a provider/);
    assert.match(cardText(card), /Answer it in T3 Code, or stop the turn\./);
  });
});

test("plans and requests only T3 can answer show as cards", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    runOnDispatch(fake, "run-1", () => {
      fake.item("run-1", { id: "plan-1", type: "proposed_plan", status: "completed", planId: "p1", markdown: "# Plan\n1. Do it", streaming: false });
      fake.item("run-1", { id: "secret-1", type: "secret_request", status: "waiting", label: "GitHub token", reason: "To open the PR", secretStatus: "pending" });
      fake.item("run-1", { id: "link-1", type: "link_request", status: "completed", reason: "To run tests on the VPS", linkStatus: "declined" });
      fake.item("run-1", { id: "fb-1", type: "feedback_request", status: "waiting", feedbackStatus: "pending", preview: { kind: "bug", subject: "Subagent tool failed", expected: "", actual: "", workaround: "", trace: null } });
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
    });
    await prompt(context, sessionId, "plan it");
    const plan = cardsFor(editor, "t3:plan-1")[0];
    assert.equal(plan?.title, "Proposed plan");
    assert.equal(cardText(plan), "# Plan\n1. Do it");
    const secret = cardsFor(editor, "t3:secret-1")[0];
    assert.equal(secret?.title, "T3 needs GitHub token");
    assert.equal(secret?.status, "in_progress");
    assert.match(cardText(secret), /Secrets never pass through the editor/);
    const link = cardsFor(editor, "t3:link-1")[0];
    assert.equal(link?.status, "failed", "declined");
    assert.match(cardText(link), /To run tests on the VPS/);
    assert.match(cardText(cardsFor(editor, "t3:fb-1")[0]), /Subagent tool failed/);
  });
});

test("the question keeps the card it shares with the tool that asked it", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      const nativeItemRef = { driver: "claudeAgent", nativeId: "toolu_ask" };
      editor.formAnswer = () => ({ action: "accept", content: { q0: "oauth" } });
      runOnDispatch(fake, "run-1", () => {
        fake.item("run-1", { id: "tool-ask", type: "dynamic_tool", status: "running", toolName: "AskUserQuestion", title: "AskUserQuestion", nativeItemRef });
        fake.item("run-1", { ...QUESTION, nativeItemRef });
      });
      const finished = prompt(context, sessionId, "add auth");
      await waitFor(() => fake.questionAnswers.length === 1);
      fake.item("run-1", { ...QUESTION, nativeItemRef, status: "completed", questionAnswer: { answers: { auth: "oauth" } } });
      fake.item("run-1", { id: "tool-ask", type: "dynamic_tool", status: "completed", toolName: "AskUserQuestion", title: "AskUserQuestion", input: { questions: [] }, output: "{}", nativeItemRef });
      fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } });
      await finished;
      const cards = editor.updates.filter((update) => update.sessionUpdate === "tool_call");
      assert.equal(cards.length, 1, "one card for the tool and its question");
      const toolCallId = (cards[0] as { toolCallId: string }).toolCallId;
      assert.equal((editor.forms[0] as unknown as { toolCallId?: string }).toolCallId, toolCallId);
      const last = cardsFor(editor, toolCallId).at(-1);
      assert.equal(last?.title, "Question: Which auth method?");
      assert.match(cardText(last), /Answer: OAuth/);
    },
    { forms: true },
  );
});

test("pasted images are advertised and sent to T3 with the prompt", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const sessionId = await newSession(context, fake);
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-img", userMessageId: id, status: "completed" } });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    await context.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: "text", text: "What's this?" },
        { type: "image", data: png, mimeType: "image/png", uri: "zed:///agent/pasted-image?name=Image" },
      ],
    });
    assert.equal(fake.dispatched[0]?.text, "What's this?");
    assert.deepEqual(fake.dispatched[0]?.images, [
      { type: "image", name: "Image.png", mimeType: "image/png", sizeBytes: 4, dataUrl: `data:image/png;base64,${png}` },
    ]);

    // An image alone is a valid prompt.
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-img-2", userMessageId: id, status: "completed" } });
    await context.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "image", data: png, mimeType: "image/png" }] });
    assert.equal(fake.dispatched[1]?.text, "");
    assert.equal(fake.dispatched[1]?.images?.[0]?.name, "image-1.png");

    // A type T3 refuses is reported before anything is sent.
    await assert.rejects(
      context.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "image", data: png, mimeType: "image/tiff", uri: "file:///p/scan.tiff" }] }),
      /scan\.tiff \(image\/tiff\).*PNG, JPEG, GIF and WebP/,
    );
    assert.equal(fake.dispatched.length, 2);
  });
});

test("the agent tells the editor it accepts images", async () => {
  const agent = new T3AcpAgent({ ignoreReplayedChoicesMs: 0, updateCheck: { disabled: true } }, new FakeT3().api());
  const app = acp.client({ name: "test-editor" });
  try {
    await app.connectWith(agent.app(), async (context) => {
      const result = await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(result.agentCapabilities?.promptCapabilities?.image, true);
      // --keep-editor-choices: the editor's saved picks are wanted.
      assert.equal(result.agentCapabilities?._meta?.["lathe/skip_saved_defaults"], undefined);
    });
  } finally {
    agent.close();
  }
});

test("images in messages sent from T3 show in the editor after their text, in order", async () => {
  const fake = new FakeT3();
  fake.images.set("att-1", "AAAA");
  let release!: () => void;
  fake.imageGate = new Promise((resolve) => {
    release = resolve;
  });
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const before = editor.updates.length;
    const attachments = [
      { type: "image", id: "att-1", name: "shot.png", mimeType: "image/png", sizeBytes: 3 },
      { type: "image", id: "att-gone", name: "old.png", mimeType: "image/png", sizeBytes: 3 },
      { type: "file", id: "att-file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 3 },
    ];
    fake.item("run-9", { id: "user-9", type: "user_message", messageId: "from-phone", text: "look", attachments });
    fake.item("run-9", { id: "reply-9", type: "assistant_message", text: "Nice." });
    // The same message seen again doesn't send its images twice.
    fake.item("run-9", { id: "user-9", type: "user_message", messageId: "from-phone", text: "look", attachments });
    await waitFor(() => fake.imageFetches.length === 2);
    release();
    await waitFor(() => editor.updates.length >= before + 4);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mirrored = editor.updates.slice(before).map((update) => {
      const chunk = update as { sessionUpdate: string; content?: { type: string; text?: string; data?: string } };
      return `${chunk.sessionUpdate}:${chunk.content?.type}:${chunk.content?.text ?? chunk.content?.data ?? ""}`;
    });
    assert.deepEqual(mirrored, [
      "user_message_chunk:text:look",
      "user_message_chunk:image:AAAA",
      "user_message_chunk:text:\n[Image: old.png]",
      "agent_message_chunk:text:Nice.",
    ]);
    assert.deepEqual(fake.imageFetches, ["att-1", "att-gone"]);
  });
});

test("an image-only message from T3 still shows its image", async () => {
  const fake = new FakeT3();
  fake.images.set("att-1", "AAAA");
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await startThread(context, fake, sessionId);
    const before = editor.updates.length;
    fake.item("run-9", { id: "user-9", type: "user_message", messageId: "from-phone", attachments: [{ type: "image", id: "att-1", name: "", mimeType: null }] });
    await waitFor(() => editor.updates.length >= before + 1);
    const update = editor.updates[before] as { sessionUpdate: string; content: { type: string; mimeType?: string } };
    assert.equal(update.sessionUpdate, "user_message_chunk");
    assert.equal(update.content.type, "image");
    assert.equal(update.content.mimeType, "image/png", "a missing type isn't passed on as null");
  });
});

test("images in history absorbed by session/resume aren't sent again by later updates", async () => {
  const fake = new FakeT3();
  fake.images.set("att-1", "AAAA");
  fake.shellThreads = [shellThread("t-2")];
  fake.runs = [{ id: "run-live", status: "running" }];
  const user = { id: "u-1", type: "user_message", runId: "run-live", ordinal: 1, status: "completed", text: "look", attachments: [{ type: "image", id: "att-1", name: "a.png", mimeType: "image/png" }] };
  fake.turnItems = [user];
  await withAgent(fake, async (context, editor) => {
    await context.request(acp.methods.agent.session.resume, { sessionId: "t-2", cwd: fake.workspace });
    fake.item("run-live", user);
    fake.item("run-live", { id: "a-1", type: "assistant_message", status: "running", text: "Seen." });
    await waitFor(() => editor.updates.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(editor.updates.map((update) => update.sessionUpdate), ["agent_message_chunk"]);
    assert.deepEqual(fake.imageFetches, []);
  });
});

test("closing a session while its history's images load ends the load at once", async () => {
  const fake = new FakeT3();
  fake.shellThreads = [shellThread("t-1")];
  fake.runs = [{ id: "run-a", status: "completed" }];
  fake.turnItems = [{ id: "u-1", type: "user_message", runId: "run-a", ordinal: 1, status: "completed", text: "look", attachments: [{ type: "image", id: "att-1", name: "a.png", mimeType: "image/png" }] }];
  fake.imageGate = new Promise(() => {});
  await withAgent(fake, async (context) => {
    const loading = context.request(acp.methods.agent.session.load, { sessionId: "t-1", cwd: fake.workspace, mcpServers: [] });
    await waitFor(() => fake.imageFetches.length === 1);
    await context.request(acp.methods.agent.session.close, { sessionId: "t-1" });
    await assert.rejects(loading, /closed or reopened/);
  });
});

function commandsOf(editor: Editor): string[][] {
  // The adapter's own /undo-edits leads every menu; these tests are about T3's commands.
  return editor.menus.map((update) => update.availableCommands.map((command) => command.name).filter((name) => name !== "undo-edits"));
}

test("the editor's / menu lists T3's commands and skills, and follows the model's provider", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  fake.catalogs.set("claudeAgent", {
    slashCommands: [{ name: "machine-only" }],
    workspaceSnapshots: [
      {
        cwd: fake.workspace,
        slashCommands: [{ name: "compact", description: "Summarize", input: { hint: "<instructions>" } }, { name: "review" }],
        skills: [
          { name: "deploy", description: "Ship it", enabled: true },
          { name: "review", enabled: true },
          { name: "off", enabled: false },
          { name: "agent-only", enabled: true, userInvocable: false },
        ],
      },
    ],
  });
  fake.catalogs.set("opencode", { slashCommands: [{ name: "init", description: "Set up AGENTS.md" }] });
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await waitFor(() => commandsOf(editor).length === 1);
    const update = editor.menus[0]!;
    assert.deepEqual(update.availableCommands, [
      // The adapter's own command, which never reaches T3.
      { name: "undo-edits", description: "Undo the file edits from T3's last turn that has any (only the lines it changed); again for the turn before" },
      { name: "compact", description: "Summarize", input: { hint: "<instructions>" } },
      { name: "review", description: "" },
      { name: "deploy", description: "Ship it" },
    ]);
    assert.deepEqual(fake.catalogCalls, [{ instanceId: "claudeAgent", cwd: fake.workspace }]);

    // A picked skill goes to T3 as a $mention; commands and plain text go as typed.
    for (const text of ["/deploy to staging", "/compact keep the plan", "/unknown thing", "use /deploy later"]) {
      fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: `run-${text}`, userMessageId: id, status: "completed" } });
      await prompt(context, sessionId, text);
    }
    assert.deepEqual(fake.dispatched.map((sent) => sent.text), ["$deploy to staging", "/compact keep the plan", "/unknown thing", "use /deploy later"]);

    // Switching to another provider's model swaps the menu.
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "model", value: "opencode::opencode-go/flash" });
    await waitFor(() => commandsOf(editor).length === 2);
    assert.deepEqual(commandsOf(editor)[1], ["init"]);

    // A second session on the same provider and folder reuses the list.
    const before = fake.catalogCalls.length;
    await newSession(context, fake);
    await waitFor(() => commandsOf(editor).length === 3);
    assert.equal(fake.catalogCalls.length, before);
  });
});

test("a provider whose commands can't be listed clears the menu, and a later menu change retries", async () => {
  const fake = new FakeT3();
  fake.providers = menuProviders();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" }, defaultRuntimeMode: "auto" };
  fake.catalogs.set("claudeAgent", { slashCommands: [{ name: "compact" }], skills: [{ name: "deploy", enabled: true }] });
  fake.catalogs.set("opencode", { slashCommands: [{ name: "init" }] });
  fake.catalogFailures.add("opencode");
  await withAgent(fake, async (context, editor) => {
    const sessionId = await newSession(context, fake);
    await waitFor(() => commandsOf(editor).length === 1);
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "model", value: "opencode::opencode-go/flash" });
    await waitFor(() => commandsOf(editor).length === 2);
    assert.deepEqual(commandsOf(editor)[1], [], "the other provider's commands are gone");
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: "run-x", userMessageId: id, status: "completed" } });
    await prompt(context, sessionId, "/deploy now");
    assert.equal(fake.dispatched[0]?.text, "/deploy now", "not rewritten as the other provider's skill");

    fake.catalogFailures.delete("opencode");
    await context.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: "mode", value: "approval-required" });
    await waitFor(() => commandsOf(editor).length === 3);
    assert.deepEqual(commandsOf(editor)[2], ["init"]);
  });
});

test("a list T3 is still building is fetched again, and isn't kept for other sessions", async () => {
  const fake = new FakeT3();
  fake.settings = { defaultModelSelection: { instanceId: "claudeAgent", model: "opus" } };
  fake.providers = menuProviders();
  fake.catalogs.set("claudeAgent", { workspaceSnapshots: [{ cwd: fake.workspace, slashCommands: [{ name: "compact" }], slashCommandsPending: true }] });
  await withAgent(fake, async (context, editor) => {
    const first = await newSession(context, fake);
    await waitFor(() => commandsOf(editor).length === 1);
    await context.request(acp.methods.agent.session.close, { sessionId: first });
    fake.catalogs.set("claudeAgent", { workspaceSnapshots: [{ cwd: fake.workspace, slashCommands: [{ name: "compact" }, { name: "review" }] }] });
    const calls = fake.catalogCalls.length;
    await newSession(context, fake);
    await waitFor(() => commandsOf(editor).length === 2);
    assert.equal(fake.catalogCalls.length, calls + 1, "fetched at once, not after the retry delay");
    assert.deepEqual(commandsOf(editor)[1], ["compact", "review"]);
  });
});

test("a subagent's own view can't be renamed; its card follows the parent", async () => {
  const fake = new FakeT3();
  fake.otherThreads.set(CHILD, { runs: [{ id: "child-run", status: "running" }], turnItems: [], thread: { id: CHILD, title: "Docs check" } });
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => fake.item("run-1", subagentItem("running")));
      void prompt(context, sessionId, "delegate it").catch(() => undefined);
      await waitFor(() => updatesFor(editor, sessionId).some((update) => update.sessionUpdate === "subagent_update"));
      await assert.rejects(setTitle(context, CHILD, "Custom"), (error: { code?: number }) => error.code === -32602);
      assert.ok(!fake.threadCommands.some((command) => command.type === "title"));
    },
    { subagents: true },
  );
});

/** A thread of three settled runs: T3 snapshotted the start and run 1, but run 2's snapshot is missing. */
function revertableThread(fake: FakeT3): void {
  fake.shellThreads = [shellThread("t-rev", { title: "Rewind me" })];
  const runs = [
    { id: "run-1", ordinal: 1, userMessageId: "msg-1", status: "completed" },
    { id: "run-2", ordinal: 2, userMessageId: "msg-2", status: "completed" },
    { id: "run-3", ordinal: 3, userMessageId: "msg-3", status: "interrupted" },
  ];
  fake.runs = runs.map((run) => ({ ...run }));
  fake.turnItems = runs.map((run, index) => ({
    id: `u-${index + 1}`,
    type: "user_message",
    runId: run.id,
    ordinal: index * 2,
    status: "completed",
    messageId: run.userMessageId,
    text: `ask ${index + 1}`,
    startedAt: `2026-12-0${index + 1}T10:00:00.000Z`,
    updatedAt: "2026-12-06T10:00:00.000Z",
  }));
  fake.projection = {
    thread: { id: "t-rev", worktreePath: "/work/t-rev" },
    runs,
    messages: runs.map((run, index) => ({ id: run.userMessageId, role: "user", text: `ask ${index + 1}\nmore detail` })),
    checkpointScopes: [{ id: "root" }, { id: "repo", repositoryPath: "/elsewhere" }],
    checkpoints: [
      { id: "cp-0", scopeId: "root", runId: null, appRunOrdinal: null, ordinalWithinScope: 0, status: "ready", files: [] },
      { id: "cp-1", scopeId: "root", runId: "run-1", appRunOrdinal: 1, ordinalWithinScope: 1, status: "ready", files: [{ path: "a.ts", kind: "added", additions: 3, deletions: 0 }] },
      { id: "cp-2", scopeId: "root", runId: "run-2", appRunOrdinal: 2, ordinalWithinScope: 2, status: "missing", files: [{ path: "b.ts", kind: "modified", additions: 1, deletions: 1 }] },
      { id: "cp-3", scopeId: "root", runId: "run-3", appRunOrdinal: 3, ordinalWithinScope: 3, status: "ready", files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }] },
      { id: "cp-r", scopeId: "repo", runId: "run-3", appRunOrdinal: 3, ordinalWithinScope: 1, status: "ready", files: [{ path: "x.ts", kind: "modified", additions: 1, deletions: 0 }] },
    ],
  };
  // T3 marks every run after the checkpoint rolled back.
  fake.onRollback = ({ checkpointId }) => {
    const keep = Number(checkpointId.slice(3));
    for (const run of fake.projection.runs as Array<Record<string, unknown>>) if ((run.ordinal as number) > keep) run.status = "rolled_back";
  };
}

async function loadDevinThread(context: acp.ClientContext, fake: FakeT3): Promise<void> {
  await context.request(acp.methods.agent.session.load, { sessionId: "t-rev", cwd: fake.workspace, mcpServers: [] });
}

test("revert is offered only to editors that send Devin's revert flag", async () => {
  const fake = new FakeT3();
  await withAgent(fake, async (context) => {
    const response = await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    assert.deepEqual(Object.keys(response.agentCapabilities?._meta ?? {}).filter((key) => key.startsWith("cognition.ai/")), []);
    const sessionId = await newSession(context, fake);
    await assert.rejects(context.request("_cognition.ai/revert/listSteps", { sessionId }), /not found/i);
  });
  await withAgent(
    fake,
    async (context) => {
      const response = await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: { _meta: { "cognition.ai/revert": true } } });
      assert.equal(response.agentCapabilities?._meta?.["cognition.ai/revert"], true);
      assert.equal(response.agentCapabilities?._meta?.["cognition.ai/revertHistoryRewound"], true);
      assert.equal(response.agentCapabilities?._meta?.["cognition.ai/sessionRename"], true);
      assert.equal(response.agentCapabilities?._meta?.["cognition.ai/subagentControl"], undefined, "no Stop button without Devin's subagent blocks");
      const both = await context.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: { _meta: { "cognition.ai/revert": true, "cognition.ai/subagentSupport": true } },
      });
      assert.equal(both.agentCapabilities?._meta?.["cognition.ai/subagentControl"], true);
      assert.equal(both.agentCapabilities?._meta?.["cognition.ai/revert"], true);
    },
    { devin: true },
  );
});

test("Devin's revert steps follow T3's checkpoints, and replayed messages carry their ids", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      const users = editor.updates.filter((update) => update.sessionUpdate === "user_message_chunk");
      assert.deepEqual(
        users.map((update) => update._meta?.["cognition.ai/clientMessageId"]),
        ["msg-1", "msg-2", "msg-3"],
      );
      // Reopened history keeps T3's own times, which Devin shows on each message.
      assert.deepEqual(
        users.map((update) => update._meta?.["cognition.ai/timestamp"]),
        ["2026-12-01T10:00:00.000Z", "2026-12-02T10:00:00.000Z", "2026-12-03T10:00:00.000Z"],
      );
      const listed = (await context.request("_cognition.ai/revert/listSteps", { sessionId: "t-rev" })) as { steps: Array<Record<string, unknown>> };
      assert.deepEqual(listed.steps, [
        { stepId: "msg-1", stepNumber: 0, kind: "prompt", userMessageId: "msg-1", revertTargetNodeId: 0, forkTargetNodeId: 1, summary: "ask 1" },
        { stepId: "msg-2", stepNumber: 1, kind: "prompt", userMessageId: "msg-2", revertTargetNodeId: 1, forkTargetNodeId: 2, summary: "ask 2" },
        { stepId: "msg-3", stepNumber: 2, kind: "prompt", userMessageId: "msg-3", revertTargetNodeId: 2, forkTargetNodeId: 3, summary: "ask 3" },
      ]);
      // The steps are also pushed once the history is in.
      await waitFor(() => editor.extensions.some((entry) => entry.method === "_cognition.ai/revert/stepsUpdated"));
    },
    { devin: true },
  );
});

test("a Devin prompt keeps its message id in T3", async () => {
  const fake = new FakeT3();
  await withAgent(
    fake,
    async (context) => {
      const sessionId = await newSession(context, fake);
      runOnDispatch(fake, "run-1", () => fake.emit({ type: "run.updated", payload: { id: "run-1", status: "completed" } }));
      await context.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "hi" }],
        _meta: { "cognition.ai/clientMessageId": "devin-msg-1" },
      });
      assert.equal(fake.dispatched[0]?.messageId, "devin-msg-1");
    },
    { devin: true },
  );
});

test("Devin's revert preview lists the files a rewind puts back, or warns when only the conversation can go back", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const toStart = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-1" })) as Record<string, unknown>;
      assert.deepEqual(toStart, {
        fileActions: [
          // Added by a rewound run, so the rewind deletes it; the repository scope's x.ts isn't the thread's.
          { path: "a.ts", kind: { type: "delete" }, diffStats: { insertions: 1, deletions: 0 } },
          { path: "b.ts", kind: { type: "restore", originalContent: "" }, diffStats: { insertions: 1, deletions: 1 } },
        ],
        conflicts: [],
        irreversibleWarnings: [],
      });
      const toMissing = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-3" })) as Record<string, unknown>;
      assert.deepEqual(toMissing.fileActions, []);
      assert.equal((toMissing.irreversibleWarnings as unknown[]).length, 1);
      await assert.rejects(context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "nope" }), /can't rewind/);
    },
    { devin: true },
  );
});

test("Devin's revert rewinds T3 to before the message, then cuts the editor's history", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2" })) as Record<string, unknown>;
      assert.deepEqual(fake.rollbacks.map(({ threadId, scopeId, checkpointId, restoreFiles }) => ({ threadId, scopeId, checkpointId, restoreFiles })), [
        { threadId: "t-rev", scopeId: "root", checkpointId: "cp-1", restoreFiles: true },
      ]);
      assert.deepEqual(result, { forkedSessionId: "t-rev", outcomes: [{ path: "b.ts", status: "success" }, { path: "a.ts", status: "success" }] });
      const rewound = editor.extensions.find((entry) => entry.method === "_cognition.ai/revert/historyRewound");
      assert.deepEqual(rewound?.params, { sessionId: "t-rev", revertTargetNodeId: 1, firstRemovedUserMessageId: "msg-2" });

      // Unticking "Apply these reverts" rewinds only the conversation.
      await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1", skipFileUndo: true });
      assert.equal(fake.rollbacks[1]?.checkpointId, "cp-0");
      assert.equal(fake.rollbacks[1]?.restoreFiles, false);
    },
    { devin: true },
  );
});

test("a rewind T3 refuses fails Devin's revert with T3's reason", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.onRollback = ({ commandId }) => {
    fake.projection.thread = { id: "t-rev", rollbackFailure: { requestId: commandId, message: "Snapshot is gone." } };
  };
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      await assert.rejects(context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2" }), /Snapshot is gone/);
      assert.equal(editor.extensions.some((entry) => entry.method === "_cognition.ai/revert/historyRewound"), false);
    },
    { devin: true },
  );
});

test("Devin's fork copies the thread up to the message into a new T3 thread", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const result = (await context.request("_cognition.ai/revert/forkFromStep", { sessionId: "t-rev", userMessageId: "msg-3" })) as { forkedSessionId: string };
      assert.equal(fake.forks.length, 1);
      assert.deepEqual({ ...fake.forks[0] }, { sourceThreadId: "t-rev", targetThreadId: result.forkedSessionId, runId: "run-2", title: "Rewind me fork" });
      assert.ok(fake.shellThreads.some((thread) => thread.id === result.forkedSessionId), "the fork is listed before Devin opens it");
      await assert.rejects(context.request("_cognition.ai/revert/forkFromStep", { sessionId: "t-rev", userMessageId: "msg-1" }), /first message/);
    },
    { devin: true },
  );
});

/** Agent edits in runs 1-3 of the revertable thread, with the files as they are now on disk. */
function agentEdits(fake: FakeT3): { notes: string; created: string; edited: string } {
  const notes = path.join(fake.workspace, "notes.txt");
  const created = path.join(fake.workspace, "new.txt");
  const edited = path.join(fake.workspace, "edited.txt");
  writeFileSync(notes, "alpha\nbeta\ngamma\n");
  writeFileSync(created, "hi\n");
  // Run 2 set x = 2; the user changed it again since.
  writeFileSync(edited, "x = 3\n");
  const edits: Array<Record<string, unknown>> = [
    { id: "e1", runId: "run-1", ordinal: 10, fileName: notes, diffStr: "--- a\n+++ b\n@@ -1,1 +1,2 @@\n alpha\n+beta\n" },
    { id: "e2", runId: "run-2", ordinal: 20, fileName: notes, diffStr: "--- a\n+++ b\n@@ -1,2 +1,3 @@\n alpha\n beta\n+gamma\n" },
    { id: "e3", runId: "run-2", ordinal: 21, fileName: edited, oldStr: "x = 1", newStr: "x = 2" },
    { id: "e4", runId: "run-3", ordinal: 30, fileName: created, diffStr: "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+hi\n" },
    // An edit that failed changed nothing.
    { id: "e5", runId: "run-3", ordinal: 31, status: "failed", fileName: notes, oldStr: "alpha", newStr: "ALPHA" },
  ];
  // T3's thread data leaves the edit text out; the full items have it.
  fake.projection.turnItems = edits.map(({ diffStr: _diff, oldStr: _old, newStr: _new, ...item }) => ({ type: "file_change", status: "completed", ...item }));
  for (const edit of edits) fake.fullItems.set(edit.id as string, { type: "file_change", status: "completed", ...edit });
  return { notes, created, edited };
}

test("where T3 can't restore files, Devin's revert takes back the agent's own edits instead", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  // A thread in the shared project folder: T3 never restores files there.
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, created, edited } = agentEdits(fake);
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const preview = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-2" })) as Record<string, unknown>;
      assert.deepEqual(preview.fileActions, [
        { path: "notes.txt", kind: { type: "restore", originalContent: "" } },
        { path: "new.txt", kind: { type: "delete" } },
      ]);
      const warnings = (preview.irreversibleWarnings as Array<{ description: string }>).map((warning) => warning.description);
      assert.match(warnings[0]!, /^Changes made by commands the agent ran stay: T3 restores files only for a thread with its own worktree, so only the agent's own edits are taken back/);
      assert.match(warnings[1]!, /^edited\.txt stays as it is: the agent's change was edited since/);
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\ngamma\n", "a preview changes nothing");

      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2" })) as Record<string, unknown>;
      assert.equal(fake.rollbacks[0]?.restoreFiles, false);
      assert.deepEqual(result.outcomes, [
        { path: "notes.txt", status: "success" },
        { path: "edited.txt", status: "skipped", reason: "the agent's change was edited since" },
        { path: "new.txt", status: "success" },
      ]);
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\n");
      assert.equal(existsSync(created), false);
      assert.equal(readFileSync(edited, "utf8"), "x = 3\n");
    },
    { devin: true },
  );

  // Unticking "Apply these reverts" leaves every file alone.
  const untouched = new FakeT3();
  revertableThread(untouched);
  untouched.projection.thread = { id: "t-rev", worktreePath: null };
  const files = agentEdits(untouched);
  await withAgent(
    untouched,
    async (context) => {
      await loadDevinThread(context, untouched);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2", skipFileUndo: true })) as Record<string, unknown>;
      assert.deepEqual(result.outcomes, []);
      assert.equal(readFileSync(files.notes, "utf8"), "alpha\nbeta\ngamma\n");
      assert.equal(existsSync(files.created), true);
    },
    { devin: true },
  );
});

test("when T3 refuses a file restore the check didn't foresee, Devin's revert takes back the agent's edits", async () => {
  const shared = new FakeT3();
  revertableThread(shared);
  const { notes, created } = agentEdits(shared);
  const api = shared.api() as unknown as Record<string, unknown>;
  const rollback = api.rollbackThread as (threadId: string, scopeId: string, checkpointId: string, restoreFiles: boolean) => Promise<string>;
  api.rollbackThread = async (threadId: string, scopeId: string, checkpointId: string, restoreFiles: boolean) => {
    if (restoreFiles) throw new Error("File restore requires an isolated worktree. This workspace may contain changes from another thread.");
    return rollback(threadId, scopeId, checkpointId, restoreFiles);
  };
  shared.api = () => api as unknown as T3Api;
  await withAgent(
    shared,
    async (context) => {
      await loadDevinThread(context, shared);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2" })) as { outcomes: Array<{ status: string }> };
      assert.deepEqual(shared.rollbacks.map((entry) => entry.restoreFiles), [false]);
      assert.deepEqual(result.outcomes.map((outcome) => outcome.status), ["success", "skipped", "success"]);
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\n");
      assert.equal(existsSync(created), false);
    },
    { devin: true },
  );
});

test("Devin's revert preview predicts T3's refusal when another thread works in an overlapping folder", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  const worktree = path.join(fake.workspace, "repo");
  mkdirSync(worktree);
  fake.projection.thread = { id: "t-rev", worktreePath: worktree };
  fake.shellThreads.push(
    // This thread's idle subagent and side chat in the same folder don't count, nor does another project's thread.
    shellThread("sub", { worktreePath: worktree, activeRunId: null, lineage: { parentThreadId: "t-rev", relationshipToParent: "subagent" } }),
    shellThread("side", { worktreePath: worktree, activeRunId: null, lineage: { parentThreadId: "t-rev", sideChat: true } }),
    shellThread("elsewhere", { worktreePath: path.join(os.tmpdir(), "somewhere-else") }),
    shellThread("gone", { deletedAt: "2026-12-01T00:00:00.000Z" }),
    // Like T3, a folder that no longer exists, and a sibling whose name only starts the same, don't overlap.
    shellThread("vanished", { worktreePath: path.join(worktree, "removed") }),
    shellThread("sibling", { worktreePath: `${worktree}-2` }),
  );
  mkdirSync(`${worktree}-2`);
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const isolated = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-1" })) as Record<string, unknown>;
      assert.equal((isolated.fileActions as unknown[]).length, 2);

      // A thread in a folder inside this one, or at the project's root holding it: T3 would refuse the restore.
      mkdirSync(path.join(worktree, "inner"));
      fake.shellThreads.push(shellThread("inner", { worktreePath: path.join(worktree, "inner") }));
      const inner = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-1" })) as Record<string, unknown>;
      assert.deepEqual(inner.fileActions, []);
      fake.shellThreads.pop();
      fake.shellThreads.push(shellThread("at-root"));
      const shared = (await context.request("_cognition.ai/revert/preview", { sessionId: "t-rev", userMessageId: "msg-1" })) as Record<string, unknown>;
      assert.deepEqual(shared.fileActions, []);
      assert.match(String((shared.irreversibleWarnings as Array<{ description: string }>)[0]?.description), /another thread works in/);
      await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-2" });
      assert.equal(fake.rollbacks[0]?.restoreFiles, false);
    },
    { devin: true },
  );
});

test("Devin's revert names steps by node id per action, survives a dropped check, and holds prompts meanwhile", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  let checks = 0;
  // T3 applies the rewind only after the dropped check below.
  const apply = fake.onRollback;
  fake.onRollback = () => {};
  const api = fake.api() as unknown as Record<string, unknown>;
  const read = api.threadProjection as (threadId: string, fields: ReadonlyArray<string>) => Promise<unknown>;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  api.threadProjection = async (threadId: string, fields: ReadonlyArray<string>) => {
    // The rewind's own checks: the first is held, the second fails like a dropped socket.
    if (fields.length === 1 && fake.rollbacks.length > 0) {
      checks += 1;
      if (checks === 1) await gate;
      if (checks === 2) {
        apply({ checkpointId: "cp-1", commandId: "rollback-1" });
        throw new Error("socket closed");
      }
    }
    return read(threadId, fields);
  };
  fake.api = () => api as unknown as T3Api;
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const forked = (await context.request("_cognition.ai/revert/forkFromStep", { sessionId: "t-rev", targetNodeId: 2 })) as { forkedSessionId: string };
      assert.equal(fake.forks[0]?.runId, "run-1", "fork node 2 is msg-2's run");
      assert.ok(forked.forkedSessionId);
      // revertTargetNodeId of msg-2 is 1 (its turn count); fork node ids are run ordinals.
      const rewinding = context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", targetNodeId: 1 });
      await waitFor(() => checks === 1);
      await assert.rejects(prompt(context, "t-rev", "too soon"), /being rewound/);
      release();
      await rewinding;
      assert.equal(fake.rollbacks[0]?.checkpointId, "cp-1", "node 1 is msg-2's revert target, not msg-1's run");
      assert.ok(checks >= 3, "the failed check was retried");
    },
    { devin: true },
  );
});

test("a message whose continuation still runs isn't offered for revert", async () => {
  const { revertSteps } = await import("../src/devin/steps.js");
  const checkpoints = [
    { id: "cp-0", scopeId: "root", runId: null, appRunOrdinal: null, ordinalWithinScope: 0, status: "ready", files: [] },
    { id: "cp-1", scopeId: "root", runId: "run-1", appRunOrdinal: 1, ordinalWithinScope: 1, status: "ready", files: [] },
  ];
  const runs = [
    { id: "run-1", ordinal: 1, userMessageId: "msg-1", status: "completed" },
    { id: "run-2", ordinal: 2, userMessageId: "msg-1", status: "running" },
  ];
  assert.deepEqual(revertSteps({ runs, checkpoints, checkpointScopes: [] }), []);
});

test("a replayed image-only message still carries Devin's id and time", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.images.set("img-1", "aGk=");
  fake.turnItems[0] = { ...fake.turnItems[0], text: "", attachments: [{ type: "image", id: "img-1", name: "a.png", mimeType: "image/png" }] };
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      const image = editor.updates.find((update) => update.sessionUpdate === "user_message_chunk" && update.content.type === "image");
      assert.equal(image?._meta?.["cognition.ai/clientMessageId"], "msg-1");
      assert.equal(image?._meta?.["cognition.ai/timestamp"], "2026-12-01T10:00:00.000Z");
    },
    { devin: true },
  );
});

function agentText(editor: Editor): string {
  return editor.updates
    .flatMap((update) => (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []))
    .join("");
}

test("/undo-edits takes back one turn's file edits at a time, newest first, without asking T3", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, created } = agentEdits(fake);
  await withAgent(fake, async (context, editor) => {
    await loadDevinThread(context, fake);
    const undo = async () => {
      editor.updates.length = 0;
      assert.deepEqual(await prompt(context, "t-rev", "/undo-edits"), { stopReason: "end_turn" });
      return agentText(editor);
    };
    // Run 3 created new.txt; its failed edit changed nothing.
    const first = await undo();
    assert.match(first, /^Undid T3's file edits from the turn for \u201cask 3\u201d:\n- new\.txt: deleted \(T3 created it\)\n/);
    assert.equal(existsSync(created), false);
    assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\ngamma\n");

    const second = await undo();
    assert.match(second, /\u201cask 2\u201d:\n- notes\.txt: undone\n- edited\.txt: left as it is, because the agent's change was edited since\n/);
    assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\n");

    await undo();
    assert.equal(readFileSync(notes, "utf8"), "alpha\n");
    assert.match(await undo(), /^Nothing to undo/);
    assert.deepEqual(fake.dispatched, [], "T3 never sees the command");
    assert.equal(editor.menus[0]?.availableCommands[0]?.name, "undo-edits");
  });
});

test("the next message tells T3 which edits /undo-edits took back, once", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  agentEdits(fake);
  // Earlier tests leave notes for this thread id behind.
  await (await claimRejected("t-rev")).commit();
  await withAgent(fake, async (context) => {
    await loadDevinThread(context, fake);
    await prompt(context, "t-rev", "/undo-edits");
    fake.onDispatch = (id) => fake.emit({ type: "run.created", payload: { id: `run-${id}`, userMessageId: id, status: "completed" } });
    await prompt(context, "t-rev", "go on");
    const sent = fake.dispatched.at(-1)?.context as { version: number; records: Array<Record<string, unknown>> } | undefined;
    assert.equal(sent?.version, 1);
    assert.equal(sent?.records.length, 1);
    assert.equal(sent?.records[0]?.kind, "review-comment");
    assert.equal(sent?.records[0]?.filePath, "new.txt");
    assert.equal(sent?.records[0]?.rangeLabel, "whole file");
    assert.match(String(sent?.records[0]?.text), /undid this file you created/);
    await prompt(context, "t-rev", "and again");
    assert.equal(fake.dispatched.at(-1)?.context, undefined, "each note goes to T3 once");
  });
});

test("Devin's revert skips edits /undo-edits already took back, and leaves whole a file with an edit T3 kept no text of", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, created, edited } = agentEdits(fake);
  writeFileSync(edited, "x = 2\n");
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      await prompt(context, "t-rev", "/undo-edits");
      await prompt(context, "t-rev", "/undo-edits");
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\n");
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1" })) as Record<string, unknown>;
      assert.deepEqual(result.outcomes, [{ path: "notes.txt", status: "success" }]);
      assert.equal(readFileSync(notes, "utf8"), "alpha\n");
      assert.equal(existsSync(created), false);
      assert.equal(readFileSync(edited, "utf8"), "x = 1\n");
    },
    { devin: true },
  );

  const partial = new FakeT3();
  revertableThread(partial);
  partial.projection.thread = { id: "t-rev", worktreePath: null };
  const files = agentEdits(partial);
  // T3 kept no text for run 2's edit of notes.txt.
  partial.fullItems.set("e2", { type: "file_change", status: "completed", id: "e2", runId: "run-2", ordinal: 20, fileName: files.notes });
  await withAgent(
    partial,
    async (context) => {
      await loadDevinThread(context, partial);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1" })) as { outcomes: Array<{ path: string; status: string }> };
      assert.deepEqual(
        result.outcomes.filter((outcome) => outcome.path === "notes.txt"),
        [{ path: "notes.txt", status: "skipped", reason: "T3 didn't keep the text of an edit to it" }],
      );
      assert.equal(readFileSync(files.notes, "utf8"), "alpha\nbeta\ngamma\n");
    },
    { devin: true },
  );
});

test("an edit /undo-edits had to leave is still reported, and still guards its file, when Devin reverts", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes } = agentEdits(fake);
  // T3 kept no text for run 2's edit of notes.txt.
  fake.fullItems.set("e2", { type: "file_change", status: "completed", id: "e2", runId: "run-2", ordinal: 20, fileName: notes });
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      await prompt(context, "t-rev", "/undo-edits");
      editor.updates.length = 0;
      await prompt(context, "t-rev", "/undo-edits");
      assert.match(agentText(editor), /notes\.txt: left as it is, because T3 didn't keep the text/);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1" })) as { outcomes: Array<{ path: string }> };
      assert.deepEqual(
        result.outcomes.filter((outcome) => outcome.path === "notes.txt"),
        [{ path: "notes.txt", status: "skipped", reason: "T3 didn't keep the text of an edit to it" }],
      );
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\ngamma\n");
    },
    { devin: true },
  );
});

test("after /undo-edits takes back only one file of a two-file edit, Devin's revert still undoes that file's earlier edits", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, edited } = agentEdits(fake);
  // Run 2's edits to notes.txt and edited.txt arrive as one item with a two-file diff.
  const twoFiles =
    "--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n alpha\n beta\n+gamma\n" + "--- a/edited.txt\n+++ b/edited.txt\n@@ -1,1 +1,1 @@\n-x = 1\n+x = 2\n";
  fake.fullItems.set("e2", { type: "file_change", status: "completed", id: "e2", runId: "run-2", ordinal: 20, fileName: notes, changes: [{ path: notes }, { path: edited }], diffStr: twoFiles });
  fake.fullItems.set("e3", { type: "file_change", status: "completed", id: "e3", runId: "run-2", ordinal: 21, fileName: edited, oldStr: "x = 2", newStr: "x = 2" });
  await withAgent(
    fake,
    async (context, editor) => {
      await loadDevinThread(context, fake);
      await prompt(context, "t-rev", "/undo-edits");
      editor.updates.length = 0;
      await prompt(context, "t-rev", "/undo-edits");
      assert.match(agentText(editor), /- notes\.txt: undone\n- edited\.txt: left as it is/);
      assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\n");
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1" })) as { outcomes: Array<{ path: string; status: string }> };
      assert.deepEqual(
        result.outcomes.map((outcome) => [outcome.path, outcome.status]),
        [["notes.txt", "success"], ["edited.txt", "skipped"]],
      );
      assert.equal(readFileSync(notes, "utf8"), "alpha\n");
    },
    { devin: true },
  );
});

test("a file a T3 edit names but kept no text for is left whole on Devin's revert", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, edited } = agentEdits(fake);
  writeFileSync(edited, "x = 2\n");
  // Run 2's edit names both files, but its diff covers only notes.txt.
  fake.fullItems.set("e2", {
    type: "file_change", status: "completed", id: "e2", runId: "run-2", ordinal: 20, fileName: notes,
    changes: [{ path: notes }, { path: edited }],
    diffStr: "--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n alpha\n beta\n+gamma\n",
  });
  await withAgent(
    fake,
    async (context) => {
      await loadDevinThread(context, fake);
      const result = (await context.request("_cognition.ai/revert/execute", { sessionId: "t-rev", userMessageId: "msg-1" })) as { outcomes: Array<{ path: string; status: string }> };
      assert.deepEqual(
        result.outcomes.filter((outcome) => outcome.path === "edited.txt").map((outcome) => outcome.status),
        ["skipped"],
      );
      assert.equal(readFileSync(edited, "utf8"), "x = 2\n");
    },
    { devin: true },
  );
});

test("/undo-edits withdraws from Devin's edit review only the edits it put back", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  fake.projection.thread = { id: "t-rev", worktreePath: null };
  const { notes, edited } = agentEdits(fake);
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(path.join(os.tmpdir(), "review-config-"));
  try {
    const folder = reviewFolder();
    mkdirSync(folder, { recursive: true });
    await offerEdits("t-rev", "e2", [{ path: notes, oldText: "alpha\nbeta", newText: "alpha\nbeta\ngamma", wholeLines: true }]);
    await offerEdits("t-rev", "e3", [{ path: edited, oldText: "x = 1", newText: "x = 2", wholeLines: false }]);
    await withAgent(
      fake,
      async (context) => {
        await loadDevinThread(context, fake);
        await prompt(context, "t-rev", "/undo-edits");
        await prompt(context, "t-rev", "/undo-edits");
        await new Promise((resolve) => setTimeout(resolve, 50));
        // notes.txt was undone; edited.txt was changed since, so its edit stays up for review.
        const left = readdirSync(folder).map((name) => JSON.parse(readFileSync(path.join(folder, name), "utf8")).itemId);
        assert.deepEqual(left, ["e3"]);
      },
      { devin: true },
    );
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("/undo-edits waits for T3 to finish its run", async () => {
  const fake = new FakeT3();
  revertableThread(fake);
  const { notes } = agentEdits(fake);
  fake.runs.push({ id: "run-4", ordinal: 4, userMessageId: "msg-4", status: "running" });
  await withAgent(fake, async (context, editor) => {
    await loadDevinThread(context, fake);
    await prompt(context, "t-rev", "/undo-edits");
    assert.match(agentText(editor), /still working/);
    assert.equal(readFileSync(notes, "utf8"), "alpha\nbeta\ngamma\n");
  });
});

test("Devin missing its revert flag hears once, in the chat, before the prompt's other updates", async () => {
  const fake = new FakeT3();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-devin-health-"));
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      const completeRun = (runId: string) => {
        fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: runId, userMessageId: messageId, status: "completed" } });
      };
      // A prompt that is turned down doesn't use the notice up.
      await assert.rejects(prompt(context, sessionId, "   "));
      assert.equal(updatesFor(editor, sessionId).filter((update) => JSON.stringify(update).includes("T3 adapter:")).length, 0);

      completeRun("run-notice-1");
      await prompt(context, sessionId, "hello");

      const updates = updatesFor(editor, sessionId);
      assert.equal(updates[0]?.sessionUpdate, "agent_message_chunk", "the notice goes first");
      const text = (updates[0] as { content: { text: string } }).content.text;
      assert.match(text, /^⚠️ T3 adapter: Revert and Fork from a message is off because Devin stopped sending `cognition\.ai\/revert`\./);
      assert.match(text, /\n\n$/, "a blank line keeps the reply from running into it");

      // Once only: the next prompt carries no notice.
      completeRun("run-notice-2");
      await prompt(context, sessionId, "again");
      const noticeChunks = updatesFor(editor, sessionId).filter((update) => JSON.stringify(update).includes("T3 adapter:"));
      assert.equal(noticeChunks.length, 1);
    },
    { devinMeta: { "cognition.ai/subagentSupport": true }, devinHealth: { configDir, appDir: null } },
  );
});

test("a non-Devin client gets no Devin health notice and no health files", async () => {
  const fake = new FakeT3();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-devin-health-"));
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-plain", userMessageId: messageId, status: "completed" } });
      await prompt(context, sessionId, "hello");
      assert.equal(updatesFor(editor, sessionId).some((update) => JSON.stringify(update).includes("T3 adapter:")), false);
      assert.equal(existsSync(path.join(configDir, "t3-acp-adapter")), false, "the health check never ran");
    },
    { devinHealth: { configDir, appDir: null } },
  );
});

test("a non-Devin client hears about a newer adapter at the start of its next prompt", async () => {
  const fake = new FakeT3();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-update-"));
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-update-repo-"));
  mkdirSync(path.join(repoDir, ".git"));
  const localSha = "1".repeat(40);
  const latestSha = "2".repeat(40);
  const git: GitRunner = async (args) => {
    switch (args.join(" ")) {
      case "rev-parse --abbrev-ref HEAD":
        return { code: 0, stdout: "main\n", stderr: "" };
      case "rev-parse HEAD":
        return { code: 0, stdout: `${localSha}\n`, stderr: "" };
      case "status --porcelain":
        return { code: 0, stdout: "", stderr: "" };
      case "remote get-url origin":
        return { code: 0, stdout: "https://github.com/rosebled/t3-acp-adapter.git\n", stderr: "" };
      default:
        return { code: 1, stdout: "", stderr: "" };
    }
  };
  const fetch: NonNullable<UpdateCheckOptions["fetch"]> = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ahead_by: 2, behind_by: 0, commits: [{ sha: "aaaa" }, { sha: latestSha }], files: [] }),
  });
  await withAgent(
    fake,
    async (context, editor, agent) => {
      await agent.whenUpdateChecked();
      const sessionId = await newSession(context, fake);
      fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-update", userMessageId: messageId, status: "completed" } });
      await prompt(context, sessionId, "hello");
      const first = updatesFor(editor, sessionId)[0] as { content?: { text?: string } };
      const text = first.content?.text ?? "";
      assert.match(text, /^⚠️ T3 adapter: an update is available \(2 new changes\)\. To install it, run `git pull && npm run build` in /);
      assert.ok(text.includes(repoDir), "the chat names the checkout to update");
      assert.match(text, /then restart the agent\.\n\n$/);
    },
    { updateCheck: { configDir, repoDir, git, fetch } },
  );
});

test("a Devin request in a shape the adapter can't read fails as before and warns once", async () => {
  const fake = new FakeT3();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-devin-health-"));
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      const request = (method: string, params: unknown) =>
        (context.request as unknown as (method: string, params: unknown) => Promise<unknown>)(method, params);
      await assert.rejects(request("_cognition.ai/revert/execute", {}), (error: { code?: number }) => error.code === -32602);

      fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-bad-1", userMessageId: messageId, status: "completed" } });
      await prompt(context, sessionId, "hello");
      const first = updatesFor(editor, sessionId)[0] as { content?: { text?: string } };
      assert.match(first.content?.text ?? "", /^⚠️ T3 adapter: Devin sent a Revert request the adapter couldn't read; Devin may have changed it\./);

      // Devin's Rename goes through the same check; the standard session/set_title does not.
      await assert.rejects(request("_cognition.ai/session/rename", { sessionId }), (error: { code?: number }) => error.code === -32602);
      fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-bad-2", userMessageId: messageId, status: "completed" } });
      await prompt(context, sessionId, "again");
      const texts = updatesFor(editor, sessionId)
        .filter((update) => update.sessionUpdate === "agent_message_chunk")
        .map((update) => (update as { content: { text: string } }).content.text);
      assert.equal(texts.filter((text) => text.includes("sent a Rename request")).length, 1);
    },
    {
      devinMeta: { "cognition.ai/revert": true, "cognition.ai/subagentSupport": true },
      devinHealth: { configDir, appDir: null },
    },
  );
});

test("an item or run status T3 added since the adapter was checked shows as a notice once", async () => {
  const fake = new FakeT3();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "t3-acp-t3-health-"));
  await withAgent(
    fake,
    async (context, editor) => {
      const sessionId = await newSession(context, fake);
      fake.onDispatch = (messageId) => {
        fake.emit({ type: "run.created", payload: { id: "run-new-1", userMessageId: messageId, status: "running" } });
        fake.item("run-new-1", { id: "odd-1", type: "hologram_call", status: "completed" });
        fake.item("run-new-1", { id: "odd-2", type: "hologram_call", status: "completed" });
        fake.emit({ type: "thread.archived", payload: {} });
        fake.emit({ type: "run.updated", payload: { id: "run-new-1", userMessageId: messageId, status: "completed" } });
      };
      await prompt(context, sessionId, "hello");
      assert.equal(
        updatesFor(editor, sessionId).some((update) => JSON.stringify(update).includes("T3 adapter:")),
        false,
        "known T3 names raise nothing",
      );

      fake.onDispatch = (messageId) => {
        fake.emit({ type: "run.created", payload: { id: "run-new-2", userMessageId: messageId, status: "levitating" } });
        fake.emit({ type: "run.updated", payload: { id: "run-new-2", userMessageId: messageId, status: "completed" } });
      };
      await prompt(context, sessionId, "again");
      const notices = updatesFor(editor, sessionId)
        .map((update) => JSON.stringify(update))
        .filter((text) => text.includes("T3 adapter:"));
      assert.equal(notices.length, 1, "the item notice goes out with the next prompt");
      assert.match(notices[0]!, /T3 sent a `hologram_call` item the adapter doesn't know/);
      assert.ok(!notices[0]!.includes("levitating"), "the run status arrived after this prompt's notices were sent");

      fake.onDispatch = (messageId) => fake.emit({ type: "run.created", payload: { id: "run-new-3", userMessageId: messageId, status: "completed" } });
      await prompt(context, sessionId, "third");
      const later = updatesFor(editor, sessionId)
        .map((update) => JSON.stringify(update))
        .filter((text) => text.includes("T3 adapter:"));
      assert.equal(later.length, 2);
      assert.match(later[1]!, /reported a run status `levitating` the adapter doesn't know/);
    },
    { devinHealth: { configDir, appDir: null } },
  );
});
