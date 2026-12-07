import assert from "node:assert/strict";
import { test } from "node:test";

import type { FileEdit } from "../src/t3/map.js";
import { undoEdits, type UndoFiles } from "../src/t3/undo.js";

function memoryFiles(initial: Record<string, string>): UndoFiles & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: async (path) => files.get(path) ?? null,
    write: async (path, text) => void files.set(path, text),
    remove: async (path) => void files.delete(path),
  };
}

const lines = (path: string, oldText: string | null, newText: string): FileEdit => ({ path, oldText, newText, wholeLines: true });
const snippet = (path: string, oldText: string, newText: string): FileEdit => ({ path, oldText, newText, wholeLines: false });

test("undoing edits puts back each change, newest first, and deletes files the agent created", async () => {
  const disk = memoryFiles({ "/a.txt": "alpha\nbeta\ngamma\n", "/new.txt": "hello\nworld\n" });
  const outcomes = await undoEdits(
    [
      lines("/a.txt", "alpha", "alpha\nbeta"),
      lines("/new.txt", null, "hello\n"),
      lines("/a.txt", "alpha\nbeta", "alpha\nbeta\ngamma"),
      snippet("/new.txt", "hello\n", "hello\nworld\n"),
    ],
    { files: disk },
  );
  assert.deepEqual(outcomes, [
    { path: "/a.txt", status: "success", changed: true },
    { path: "/new.txt", status: "success", changed: true },
  ]);
  assert.equal(disk.files.get("/a.txt"), "alpha\n");
  assert.equal(disk.files.has("/new.txt"), false);
});

test("a file whose change was edited since is left whole, while other files are undone", async () => {
  const disk = memoryFiles({ "/a.txt": "one\nTWO by hand\nthree\n", "/b.txt": "x = 2\n" });
  const outcomes = await undoEdits(
    [lines("/a.txt", "one", "one\ntwo"), lines("/a.txt", "three", "three"), snippet("/b.txt", "x = 1", "x = 2")],
    { files: disk },
  );
  assert.equal(outcomes[0]?.status, "skipped");
  assert.match((outcomes[0] as { reason: string }).reason, /edited since/);
  assert.deepEqual(outcomes[1], { path: "/b.txt", status: "success", changed: true });
  assert.equal(disk.files.get("/a.txt"), "one\nTWO by hand\nthree\n");
  assert.equal(disk.files.get("/b.txt"), "x = 1\n");
});

test("undo skips changes it can't place: repeated, partial lines, removals, missing or changed files", async () => {
  const disk = memoryFiles({
    "/twice.txt": "same\nsame\n",
    "/partial.txt": "xalpha\n",
    "/created.txt": "made by agent, then edited\n",
  });
  const outcomes = await undoEdits(
    [
      lines("/twice.txt", "old", "same"),
      lines("/partial.txt", "beta", "alpha"),
      snippet("/removed.txt", "gone text", ""),
      lines("/missing.txt", "a", "b"),
      lines("/created.txt", null, "made by agent\n"),
    ],
    { files: disk },
  );
  assert.deepEqual(
    outcomes.map((outcome) => [outcome.path, outcome.status]),
    [
      ["/twice.txt", "skipped"],
      ["/partial.txt", "skipped"],
      ["/removed.txt", "skipped"],
      ["/missing.txt", "skipped"],
      ["/created.txt", "skipped"],
    ],
  );
  assert.equal(disk.files.get("/twice.txt"), "same\nsame\n");
  assert.equal(disk.files.get("/created.txt"), "made by agent, then edited\n");
});

test("undo keeps Windows line endings and a snippet may sit mid-line", async () => {
  const disk = memoryFiles({ "/win.txt": "a\r\nb\r\nc\r\n", "/code.ts": "const x = compute(2);\n" });
  const outcomes = await undoEdits([lines("/win.txt", "a\nc", "a\nb\nc"), snippet("/code.ts", "compute(1)", "compute(2)")], { files: disk });
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["success", "success"]);
  assert.equal(disk.files.get("/win.txt"), "a\r\nc\r\n");
  assert.equal(disk.files.get("/code.ts"), "const x = compute(1);\n");
});

test("a dry run reports what undo would do without writing", async () => {
  const disk = memoryFiles({ "/a.txt": "alpha\nbeta\n" });
  const outcomes = await undoEdits([lines("/a.txt", "alpha", "alpha\nbeta")], { files: disk, dryRun: true });
  assert.deepEqual(outcomes, [{ path: "/a.txt", status: "success", changed: true }]);
  assert.equal(disk.files.get("/a.txt"), "alpha\nbeta\n");
});

test("undoing lines the agent only added takes their line endings with them", async () => {
  const disk = memoryFiles({ "/a.txt": "alpha\ninserted\nbeta\n", "/empty.txt": "a\nb\n", "/tail.txt": "x\r\nadded" });
  const outcomes = await undoEdits(
    [lines("/a.txt", "", "inserted"), lines("/empty.txt", "", "a\nb"), lines("/tail.txt", "", "added")],
    { files: disk },
  );
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["success", "success", "success"]);
  assert.equal(disk.files.get("/a.txt"), "alpha\nbeta\n");
  assert.equal(disk.files.get("/empty.txt"), "");
  assert.equal(disk.files.get("/tail.txt"), "x");
});

test("a file that already has the earlier text counts as undone, but unchanged", async () => {
  const disk = memoryFiles({});
  // The agent created gone.txt, and it was deleted before the undo (say, rejected in the editor).
  assert.deepEqual(await undoEdits([lines("/gone.txt", null, "hi")], { files: disk }), [{ path: "/gone.txt", status: "success", changed: false }]);
});
