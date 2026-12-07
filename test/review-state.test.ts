import assert from "node:assert/strict";
import { test } from "node:test";

import { changedLines, entryState, isExpired, parseEntry, pendingLines, replacedText, sortNewestFirst, type ReviewItem } from "../extension/src/state.js";
import type { ReviewEntry } from "../src/devin/review.js";

function entry(overrides: Partial<ReviewEntry> = {}): ReviewEntry {
  return {
    format: 1,
    threadId: "thread",
    itemId: "item",
    index: 0,
    path: "/repo/a.txt",
    oldText: "old",
    newText: "new",
    wholeLines: true,
    at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function item(overrides: Partial<ReviewEntry> = {}): ReviewItem {
  return { file: "/entries/one.json", entry: entry(overrides) };
}

test("a pending edit is placed where its new text sits, with the old text to put back", () => {
  const state = entryState(entry({ oldText: "beta", newText: "BETA" }), "alpha\nBETA\ngamma\n");
  assert.deepEqual(state, { kind: "pending", start: 6, end: 10, replacement: "beta" });
});

test("a pure addition is pending and covers its whole line", () => {
  const text = "alpha\ninserted\nbeta\n";
  const state = entryState(entry({ oldText: "", newText: "inserted" }), text);
  assert.deepEqual(state, { kind: "pending", start: 6, end: 15, replacement: "" });
  assert.deepEqual(pendingLines(text, 6, 15), { startLine: 1, endLine: 1 });
});

test("line ranges leave out the trailing line ending so they don't spill onto the next line", () => {
  const text = "one\ntwo\nthree\n";
  assert.deepEqual(pendingLines(text, 4, 8), { startLine: 1, endLine: 1 });
  assert.deepEqual(pendingLines(text, 4, 10), { startLine: 1, endLine: 2 });
  assert.deepEqual(pendingLines(text, 4, 4), { startLine: 1, endLine: 1 });
});

test("a created file is recognised while it still holds what T3 wrote", () => {
  assert.deepEqual(entryState(entry({ oldText: null, newText: "hello\n" }), "hello\n"), { kind: "created" });
  assert.deepEqual(entryState(entry({ oldText: null, newText: "hello\n" }), "hello\r\n"), { kind: "created" });
});

test("a created file changed since, or deleted, is stale", () => {
  assert.deepEqual(entryState(entry({ oldText: null, newText: "hello\n" }), "hello\nworld\n"), {
    kind: "stale",
    reason: "the file the agent created was changed since",
  });
  assert.deepEqual(entryState(entry({ oldText: null, newText: "hello\n" }), null), {
    kind: "stale",
    reason: "the file was deleted",
  });
});

test("an edit whose file is missing or whose text changed since is stale", () => {
  assert.deepEqual(entryState(entry({ oldText: "old", newText: "new" }), null), {
    kind: "stale",
    reason: "the file no longer exists",
  });
  assert.deepEqual(entryState(entry({ oldText: "old", newText: "new" }), "something else entirely\n"), {
    kind: "stale",
    reason: "the agent's change was edited since",
  });
});

test("an edit already taken back is a noop", () => {
  assert.deepEqual(entryState(entry({ oldText: "same", newText: "same" }), "a\nsame\nb\n"), { kind: "noop" });
});

test("bad JSON and unknown formats are ignored, and a good entry is read back", () => {
  assert.equal(parseEntry("/entries/x.json", "{not json"), null);
  assert.equal(parseEntry("/entries/x.json", JSON.stringify({ format: 2 })), null);
  assert.equal(parseEntry("/entries/x.json", JSON.stringify({ ...entry(), format: 1, path: "relative.txt" })), null);
  assert.equal(parseEntry("/entries/x.json", JSON.stringify({ ...entry(), index: "0" })), null);
  assert.equal(parseEntry("/entries/x.json", JSON.stringify({ ...entry(), at: "not a date" })), null);
  assert.equal(parseEntry("/entries/x.json", JSON.stringify([])), null);
  const parsed = parseEntry("/entries/x.json", `${JSON.stringify(entry({ index: 2, turn: "Fix the build" }))}\n`);
  assert.deepEqual(parsed, { file: "/entries/x.json", entry: entry({ index: 2, turn: "Fix the build" }) });
  assert.deepEqual(parseEntry("/entries/y.json", JSON.stringify(entry({ oldText: null, newText: "" })))?.entry.oldText, null);
});

test("entries older than two weeks are expired", () => {
  const now = new Date("2026-01-15T00:00:00.000Z");
  assert.equal(isExpired(item({ at: "2026-01-01T00:00:00.000Z" }), now), false);
  assert.equal(isExpired(item({ at: "2025-12-31T23:00:00.000Z" }), now), true);
});

test("reject all goes newest first, then by the edit's index", () => {
  const old = entry({ at: "2026-01-01T00:00:00.000Z", index: 5 });
  const first = entry({ at: "2026-01-02T00:00:00.000Z", index: 0 });
  const second = entry({ at: "2026-01-02T00:00:00.000Z", index: 3 });
  const ordered = sortNewestFirst([first, old, second]);
  assert.deepEqual(ordered, [second, first, old]);
  const older = item({ at: "2026-01-01T00:00:00.000Z", index: 5 });
  const newer = item({ at: "2026-01-02T00:00:00.000Z", index: 0 });
  const orderedPairs = sortNewestFirst([older, newer]);
  assert.deepEqual(orderedPairs, [newer, older]);
});

test("only the lines an edit changed are highlighted, not a diff's unchanged lines around them", () => {
  const text = "one\nTWO\nthree\nfour\n";
  const replaced: ReviewEntry = entry({ oldText: "one\ntwo\nthree", newText: "one\nTWO\nthree", wholeLines: true });
  const state = entryState(replaced, text);
  assert.equal(state.kind, "pending");
  if (state.kind !== "pending") return;
  assert.deepEqual(changedLines(replaced, text, state.start, state.end), { startLine: 1, endLine: 1 });
  assert.equal(replacedText(replaced), "two");

  const removed: ReviewEntry = entry({ oldText: "one\ngone\nTWO", newText: "one\nTWO", wholeLines: true });
  const removedState = entryState(removed, text);
  if (removedState.kind !== "pending") return assert.fail("pending");
  assert.deepEqual(changedLines(removed, text, removedState.start, removedState.end), { removedAt: 1 });

  const appended: ReviewEntry = entry({ oldText: "", newText: "five", wholeLines: true });
  const tail = "one\nfive";
  const appendedState = entryState(appended, tail);
  if (appendedState.kind !== "pending") return assert.fail("pending");
  assert.deepEqual(changedLines(appended, tail, appendedState.start, appendedState.end), { startLine: 1, endLine: 1 });
  assert.equal(replacedText(appended), "");
});

test("a thread's edits are rejected in T3's order, whenever the adapter happened to write them", () => {
  const first = entry({ itemId: "a", ordinal: 1, at: "2026-01-01T00:00:05.000Z" });
  const second = entry({ itemId: "b", ordinal: 2, at: "2026-01-01T00:00:01.000Z" });
  assert.deepEqual(sortNewestFirst([first, second]).map((value) => value.itemId), ["b", "a"]);
});

test("a thread's order holds even when another thread's edit falls between its times", () => {
  const a = entry({ threadId: "t1", itemId: "a", ordinal: 1, at: "2026-01-01T00:00:10.000Z" });
  const c = entry({ threadId: "t2", itemId: "c", ordinal: 1, at: "2026-01-01T00:00:05.000Z" });
  const b = entry({ threadId: "t1", itemId: "b", ordinal: 2, at: "2026-01-01T00:00:01.000Z" });
  for (const input of [[a, c, b], [b, c, a], [c, a, b], [c, b, a]]) {
    const ids = sortNewestFirst(input).map((value) => value.itemId);
    assert.ok(ids.indexOf("b") < ids.indexOf("a"), `b before a in ${ids.join(",")}`);
  }
});

test("edits from two threads to one file are taken back in the order they were made", () => {
  const a = entry({ threadId: "t1", itemId: "a", ordinal: 1, at: "2026-01-01T00:00:01.000Z" });
  const b = entry({ threadId: "t2", itemId: "b", ordinal: 1, at: "2026-01-01T00:00:02.000Z" });
  const c = entry({ threadId: "t1", itemId: "c", ordinal: 2, at: "2026-01-01T00:00:03.000Z" });
  for (const input of [[a, b, c], [c, b, a], [b, a, c]]) {
    assert.deepEqual(sortNewestFirst(input).map((value) => value.itemId), ["c", "b", "a"]);
  }
});

test("edits without T3's order interleave across threads by time", () => {
  const a = entry({ threadId: "t1", itemId: "a", at: "2026-01-01T00:00:01.000Z" });
  const b = entry({ threadId: "t2", itemId: "b", at: "2026-01-01T00:00:02.000Z" });
  const c = entry({ threadId: "t1", itemId: "c", at: "2026-01-01T00:00:03.000Z" });
  assert.deepEqual(sortNewestFirst([a, b, c]).map((value) => value.itemId), ["c", "b", "a"]);
});

test("lines added at the end of a file after a blank line are highlighted where they are", () => {
  const text = "one\n\ntwo";
  const added = entry({ oldText: "", newText: "\ntwo", wholeLines: true });
  const state = entryState(added, text);
  if (state.kind !== "pending") return assert.fail("pending");
  assert.deepEqual(changedLines(added, text, state.start, state.end), { startLine: 1, endLine: 2 });
  const middle = "one\nfive\nsix\n";
  const inserted = entry({ oldText: "", newText: "five", wholeLines: true });
  const insertedState = entryState(inserted, middle);
  if (insertedState.kind !== "pending") return assert.fail("pending");
  assert.deepEqual(changedLines(inserted, middle, insertedState.start, insertedState.end), { startLine: 1, endLine: 1 });
});
