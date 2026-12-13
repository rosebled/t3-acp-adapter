import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NoticeBoard } from "../src/notices.js";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("a notice waits for the chat until it is sent, and is offered once", async () => {
  const configDir = tempDir("t3-acp-notices-");
  const board = new NoticeBoard({ configDir });
  board.offer({ id: "n1", level: "info", message: "the chat text" });
  board.offer({ id: "n1", level: "info", message: "the chat text" });

  const notices = board.take();
  assert.deepEqual(notices.map((notice) => notice.message), ["the chat text"]);
  await board.markSent(notices);

  const later = new NoticeBoard({ configDir });
  later.offer({ id: "n1", level: "info", message: "the chat text" });
  assert.deepEqual(later.pending(), [], "another adapter process doesn't show it again");
  assert.ok(later.knownIds().includes("n1"));
});

test("notices taken but not sent go back to the front of the queue", () => {
  const board = new NoticeBoard({ configDir: tempDir("t3-acp-notices-") });
  board.offer({ id: "a", level: "info", message: "first" });
  const taken = board.take();
  board.offer({ id: "b", level: "warning", message: "second" });
  board.putBack(taken);
  assert.deepEqual(board.pending().map((notice) => notice.id), ["a", "b"]);
});
