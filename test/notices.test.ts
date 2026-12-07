import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NOTICE_FORMAT, NoticeBoard } from "../src/notices.js";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("without the extension's folder a notice waits for the chat with its chat text", () => {
  const configDir = tempDir("t3-acp-notices-");
  const board = new NoticeBoard({ configDir });
  board.offer({ id: "n1", level: "info", message: "short", chatMessage: "the longer chat text" });

  const [notice] = board.pending();
  assert.equal(notice?.message, "short");
  assert.equal(notice?.chatMessage, "the longer chat text");
});

test("with the extension's folder a notice is one entry with its message and action", async () => {
  const configDir = tempDir("t3-acp-notices-");
  const folder = path.join(configDir, "t3-acp-adapter", "notices");
  mkdirSync(folder, { recursive: true });
  const board = new NoticeBoard({ configDir });
  const action = { kind: "update" as const, repo: "/repos/t3-acp-adapter", nodePath: "/opt/node/bin/node", extensionChanged: true, canApply: true };
  board.offer({ id: "update@abc", level: "info", message: "short", chatMessage: "the longer chat text", action });

  await board.drain();

  const names = readdirSync(folder);
  assert.deepEqual(names, [`${createHash("sha256").update("update@abc").digest("hex").slice(0, 24)}.json`]);
  const entry = JSON.parse(readFileSync(path.join(folder, names[0]!), "utf8"));
  assert.equal(entry.format, NOTICE_FORMAT);
  assert.equal(entry.message, "short");
  assert.deepEqual(entry.action, action);
  assert.equal("chatMessage" in entry, false, "the pop-up's text and action are all the extension needs");
  assert.deepEqual(board.pending(), [], "nothing is left for the chat");
});

test("shown ids kept by an older adapter file are still honored", () => {
  const configDir = tempDir("t3-acp-notices-");
  mkdirSync(path.join(configDir, "t3-acp-adapter"), { recursive: true });
  writeFileSync(
    path.join(configDir, "t3-acp-adapter", "devin-health.json"),
    JSON.stringify({ version: 1, shown: ["flag:old@3.16.16"] }),
  );
  const board = new NoticeBoard({ configDir });
  board.offer({ id: "flag:old@3.16.16", level: "warning", message: "already shown" });

  assert.deepEqual(board.pending(), []);
  assert.ok(board.knownIds().includes("flag:old@3.16.16"));
});
