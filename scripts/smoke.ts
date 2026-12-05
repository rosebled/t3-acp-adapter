/**
 * End-to-end smoke test: drives the built adapter over stdio exactly like an editor,
 * then archives the thread it created so T3's sidebar stays clean.
 *
 * Usage: npm run smoke
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import * as acp from "@agentclientprotocol/sdk";

import { ServerAuth } from "../src/t3/auth.js";
import { T3Client } from "../src/t3/client.js";

const cwd = process.env.T3_ACP_ADAPTER_SMOKE_CWD ?? process.cwd();
const mention = process.env.T3_ACP_ADAPTER_SMOKE_MENTION;
/** A PNG to paste into the prompt, as an editor sends a pasted image. */
const image = process.env.T3_ACP_ADAPTER_SMOKE_IMAGE;
const prompt = process.env.T3_ACP_ADAPTER_SMOKE_PROMPT ?? "Reply with just the word pong. Do not use any tools.";

function write(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function archiveThread(threadId: string): Promise<void> {
  const auth = new ServerAuth();
  const client = new T3Client(auth);
  try {
    await client.archiveThread(threadId);
    write(`archived thread ${threadId}`);
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, "..", "src", "main.js"), "--provider", "claudeAgent", "--model", "claude-haiku-5-5"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );

  const stream = acp.ndJsonStream(
    new WritableStream<Uint8Array>({
      write(chunk) {
        if (child.stdin.writable) child.stdin.write(chunk);
      },
      close() {
        child.stdin.end();
      },
    }),
    new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // the ACP connection already closed the stream
          }
        };
        child.stdout.on("data", (data: Buffer) => {
          if (closed) return;
          try {
            controller.enqueue(new Uint8Array(data));
          } catch {
            // the ACP connection closed the stream; late output (e.g. a command list) is dropped
            closed = true;
          }
        });
        child.stdout.on("end", close);
        child.stdout.on("error", close);
      },
    }),
  );

  const app = acp.client({ name: "t3-acp-adapter-smoke" });
  const chunks: string[] = [];
  const tools = new Map<string, string>();
  /** Updates the adapter sends while replaying the session's history (session/load). */
  let replayed: string[] | undefined;

  app.onNotification(acp.methods.client.session.update, (context) => {
    const update = context.params.update;
    if (replayed !== undefined) {
      replayed.push(update.sessionUpdate === "user_message_chunk" && update.content.type === "image" ? "user_image" : update.sessionUpdate);
      return;
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content.type === "text") {
          chunks.push(update.content.text);
          write(`[message] ${JSON.stringify(update.content.text)}`);
        }
        break;
      }
      case "agent_thought_chunk": {
        if (update.content.type === "text") write(`[thought] ${JSON.stringify(update.content.text)}`);
        break;
      }
      case "tool_call": {
        tools.set(update.toolCallId, update.status ?? "pending");
        write(`[tool_call] ${update.kind ?? "other"} ${update.status ?? "pending"} ${update.title}`);
        break;
      }
      case "tool_call_update": {
        tools.set(update.toolCallId, update.status ?? tools.get(update.toolCallId) ?? "pending");
        write(`[tool_update] ${update.status ?? ""} ${update.title ?? update.toolCallId}`);
        for (const item of update.content ?? []) {
          if (item.type === "diff") write(`  [diff] ${item.path}`);
          else if (item.type === "content" && item.content.type === "text") write(`  [content] ${JSON.stringify(item.content.text.slice(0, 120))}`);
        }
        break;
      }
      case "available_commands_update": {
        const names = update.availableCommands.map((command) => command.name);
        write(`[commands] ${names.length}: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`);
        break;
      }
      case "plan": {
        write(`[plan] ${update.entries.map((entry) => `${entry.status}:${entry.content}`).join(" | ")}`);
        break;
      }
      default:
        write(`[update] ${update.sessionUpdate}`);
    }
  });
  app.onRequest(acp.methods.client.session.requestPermission, () => ({ outcome: { outcome: "cancelled" } }));

  let threadId: string | undefined;
  let failure: unknown;
  try {
    await app.connectWith(stream, async (context) => {
      const initialized = await context.request(acp.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      write(`initialize: protocolVersion=${initialized.protocolVersion} agent=${initialized.agentInfo?.name ?? "?"}`);

      const session = await context.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
      threadId = session.sessionId;
      write(`session/new: ${session.sessionId}`);

      const cancelAfter = Number(process.env.T3_ACP_ADAPTER_SMOKE_CANCEL_AFTER_MS ?? "");
      const started = Date.now();
      if (cancelAfter > 0) {
        setTimeout(() => {
          write(`sending session/cancel after ${cancelAfter} ms`);
          void context.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
        }, cancelAfter);
      }
      const result = await context.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: prompt },
          ...(mention === undefined
            ? []
            : [{ type: "resource_link" as const, uri: pathToFileURL(mention).href, name: path.basename(mention) }]),
          ...(image === undefined
            ? []
            : [{ type: "image" as const, data: readFileSync(image).toString("base64"), mimeType: "image/png", uri: "zed:///agent/pasted-image?name=Image" }]),
        ],
      });
      write(`stopReason: ${result.stopReason} after ${Date.now() - started} ms`);

      const listed = await context.request(acp.methods.agent.session.list, { cwd });
      const found = listed.sessions.find((candidate) => candidate.sessionId === session.sessionId);
      write(`session/list: ${listed.sessions.length} sessions; this one ${found === undefined ? "MISSING" : `listed as ${JSON.stringify(found.title)}`}`);
      if (found === undefined) throw new Error("the new thread is not in session/list");

      await context.request(acp.methods.agent.session.close, { sessionId: session.sessionId });
      replayed = [];
      const loadStarted = Date.now();
      await context.request(acp.methods.agent.session.load, { sessionId: session.sessionId, cwd, mcpServers: [] });
      write(`session/load: replayed ${replayed.join(", ") || "nothing"} in ${Date.now() - loadStarted} ms`);
      if (!replayed.includes("user_message_chunk") || !replayed.includes("agent_message_chunk")) {
        throw new Error("session/load did not replay the prompt and reply");
      }
      if (image !== undefined && !replayed.includes("user_image")) throw new Error("session/load did not replay the pasted image");
    });
  } catch (error) {
    failure = error;
    write(`prompt failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    child.kill("SIGTERM");
    if (threadId !== undefined) {
      try {
        await archiveThread(threadId);
      } catch (error) {
        write(`could not archive ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  write(`assistant text: ${JSON.stringify(chunks.join(""))}`);
  write(`tool calls seen: ${tools.size}`);
  if (failure !== undefined) process.exitCode = 1;
}

await main();
