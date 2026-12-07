import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { claimRejected, recordRejected, rejectedContext, rejectedDiff } from "../src/t3/rejected.js";

const note = (threadId: string, file: string) =>
  ({ threadId, path: file, oldText: "two", newText: "TWO", source: "reject", line: 1 }) as const;

test("rejected edits are kept per thread until they've been sent", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "rejected-"));
  await recordRejected([note("t-1", "/p/a.txt")], { folder });
  await recordRejected([{ threadId: "t-2", path: "/p/b.txt", oldText: null, newText: "hi", source: "undo-edits" }], { folder });
  const first = await claimRejected("t-1", { folder });
  assert.deepEqual(first.notes.map((value) => [value.path, value.line]), [["/p/a.txt", 1]]);
  await first.commit();
  assert.deepEqual((await claimRejected("t-1", { folder })).notes, []);
  assert.equal((await claimRejected("t-2", { folder })).notes.length, 1, "another thread's notes stay");
  assert.ok(readdirSync(folder).every((name) => !name.endsWith(".tmp")));
});

test("notes that didn't reach T3 go back for the next message, and only one sender gets them", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "rejected-"));
  await recordRejected([note("t-1", "/p/a.txt")], { folder });
  const first = await claimRejected("t-1", { folder });
  assert.equal(first.notes.length, 1);
  assert.deepEqual((await claimRejected("t-1", { folder })).notes, [], "a second window sending meanwhile gets none");
  await first.release();
  const again = await claimRejected("t-1", { folder });
  assert.equal(again.notes.length, 1);
  await again.commit();
  assert.deepEqual(readdirSync(folder), []);
});

test("a claim left by an adapter that stopped mid-send is sent again after an hour", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "rejected-"));
  await recordRejected([note("t-1", "/p/a.txt")], { folder });
  await claimRejected("t-1", { folder }); // never settled
  const [left] = readdirSync(folder);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(path.join(folder, left!), old, old);
  assert.equal((await claimRejected("t-1", { folder })).notes.length, 1);
});

test("junk is dropped, but a note in a newer format is left for a newer adapter", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "rejected-"));
  await recordRejected([note("t-1", "/p/a.txt")], { folder });
  const [name] = readdirSync(folder);
  const prefix = name!.slice(0, name!.indexOf("-"));
  writeFileSync(path.join(folder, `${prefix}-junk.json`), "{");
  writeFileSync(path.join(folder, `${prefix}-future.json`), JSON.stringify({ format: 2, threadId: "t-1" }));
  writeFileSync(path.join(folder, `${prefix}-empty.json`), JSON.stringify({ ...note("t-1", ""), format: 1, at: "x" }));
  const claimed = await claimRejected("t-1", { folder });
  assert.equal(claimed.notes.length, 1);
  await claimed.commit();
  assert.deepEqual(readdirSync(folder), [`${prefix}-future.json`]);
});

test("a missing folder means nothing to tell", async () => {
  assert.deepEqual((await claimRejected("t-1", { folder: path.join(os.tmpdir(), "no-such-rejected-folder") })).notes, []);
});

test("the diff shows only the changed lines", () => {
  assert.equal(rejectedDiff("one\ntwo\nthree", "one\nTWO\nthree"), "-two\n+TWO");
  assert.equal(rejectedDiff(null, "hi\n"), "+hi");
  assert.equal(rejectedDiff("a\nb", "a\nb\nc"), "+c");
});

test("rejected edits become review-comment records T3 accepts", () => {
  const at = "2026-12-07T00:00:00.000Z";
  const context = rejectedContext(
    [
      { format: 1, threadId: "t", path: "/p/a.txt", oldText: "two", newText: "TWO", source: "reject", line: 1, at },
      { format: 1, threadId: "t", path: "/p/new.txt", oldText: null, newText: "hi", source: "reject", at },
      { format: 1, threadId: "t", path: `/p/${"d/".repeat(150)}x.txt`, oldText: "a", newText: "b", source: "reject", at },
    ],
    (filePath) => path.relative("/p", filePath),
  );
  assert.equal(context?.version, 1);
  const [edited, created, long] = context!.records;
  assert.equal(edited?.kind, "review-comment");
  assert.equal(edited?.label, "Rejected: a.txt");
  assert.equal(edited?.rangeLabel, "line 2");
  assert.equal(edited?.startIndex, 1);
  assert.equal(edited?.diff, "-two\n+TWO");
  assert.match(String(edited?.contextId), /^[a-z0-9_-]+$/i);
  assert.equal(created?.label, "Deleted: new.txt");
  assert.match(String(created?.text), /rejected this file you created/);
  assert.notEqual(edited?.contextId, created?.contextId);
  assert.ok(String(long?.label).length <= 200 && !String(long?.label).includes("\n") && String(long?.label).startsWith("Rejected: …"));
  assert.equal(rejectedContext([], (filePath) => filePath), undefined);
});
