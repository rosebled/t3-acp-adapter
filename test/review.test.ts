import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { offerEdits, withdrawEdits } from "../src/devin/review.js";

const edit = { path: "/ws/a.txt", oldText: "one", newText: "ONE", wholeLines: true };

test("edits are offered for review only once the extension made the folder", async () => {
  const folder = path.join(mkdtempSync(path.join(os.tmpdir(), "review-")), "edit-review");
  await offerEdits("t-1", "item-1", [edit], { folder });
  assert.throws(() => readdirSync(folder), "nothing is written without the extension");

  mkdirSync(folder);
  await offerEdits("t-1", "item-1", [edit, { ...edit, path: "/ws/b.txt", oldText: null }], { folder, turn: "fix it", now: new Date(0) });
  const names = readdirSync(folder).sort();
  assert.equal(names.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(path.join(folder, names[0]!), "utf8")), {
    format: 1,
    threadId: "t-1",
    itemId: "item-1",
    index: 0,
    path: "/ws/a.txt",
    oldText: "one",
    newText: "ONE",
    wholeLines: true,
    turn: "fix it",
    at: "1970-01-01T00:00:00.000Z",
  });

  // Offering again (a second window on the thread) keeps what is there; nothing temporary is left.
  await offerEdits("t-1", "item-1", [{ ...edit, newText: "changed" }], { folder });
  assert.deepEqual(readdirSync(folder).sort(), names);
  assert.equal(JSON.parse(readFileSync(path.join(folder, names[0]!), "utf8")).newText, "ONE");

  await offerEdits("t-1", "item-2", [edit], { folder });
  await withdrawEdits("t-1", ["item-1"], { folder });
  const left = readdirSync(folder);
  assert.equal(left.length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(folder, left[0]!), "utf8")).itemId, "item-2");
});

test("offering the same edit twice at once leaves one entry, with T3's time and order", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "review-"));
  const at = "2026-05-01T10:00:00.000Z";
  await Promise.all([offerEdits("t-1", "i-1", [edit], { folder, at, ordinal: 7 }), offerEdits("t-1", "i-1", [edit], { folder, at, ordinal: 7 })]);
  const names = readdirSync(folder);
  assert.equal(names.length, 1);
  const saved = JSON.parse(readFileSync(path.join(folder, names[0]!), "utf8"));
  assert.equal(saved.at, at);
  assert.equal(saved.ordinal, 7);
});
