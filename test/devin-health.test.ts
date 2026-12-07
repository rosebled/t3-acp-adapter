import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  BUNDLE_NAMES,
  DEVIN_VERIFIED_VERSION,
  DevinHealth,
  EXPECTED_CLIENT_FLAGS,
  inspectDevinBundle,
} from "../src/devin/health.js";
import { DEVIN_REVERT_FLAG } from "../src/devin/flags.js";
import { NOTICE_FORMAT } from "../src/notices.js";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A fake Devin install whose bundled client holds `names` (all of them by default). */
function fakeApp(names: ReadonlyArray<string> = BUNDLE_NAMES.map((entry) => entry.name)): string {
  const app = tempDir("devin-app-");
  const dist = path.join(app, "extensions", "windsurf", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "extension.js"), names.join("\n"));
  return app;
}

function allFlags(): Record<string, unknown> {
  return Object.fromEntries(EXPECTED_CLIENT_FLAGS.map(({ flag }) => [flag, true]));
}

function flagNoticeId(flag: string, version = DEVIN_VERIFIED_VERSION): string {
  return `flag:${flag}@${version}`;
}

test("a client flag Devin no longer sends is a warning naming the feature it turns off", async () => {
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: null });
  await health.begin({ clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } });

  const notices = health.pending();
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.id, flagNoticeId("cognition.ai/subagentSupport"));
  assert.equal(notices[0]!.level, "warning");
  assert.match(notices[0]!.message, /^T3 adapter: inline subagent blocks and their Stop button is off/);
  assert.match(notices[0]!.message, /cognition\.ai\/subagentSupport/);
});

test("a client sending every expected flag gets no notice", async () => {
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: null });
  await health.begin({ clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: allFlags() });
  assert.deepEqual(health.pending(), []);
});

test("names gone from Devin's bundled client give one warning listing the affected features", async () => {
  const rename = "_cognition.ai/session/rename";
  const app = fakeApp(BUNDLE_NAMES.map((entry) => entry.name).filter((name) => name !== rename));
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: app });
  await health.begin({ clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: allFlags() });

  const notices = health.pending();
  assert.equal(notices.length, 1, "one warning for all of the missing names");
  assert.equal(notices[0]!.level, "warning");
  assert.match(notices[0]!.id, /^bundle@3\.16\.16@[0-9a-f]{16}$/);
  assert.match(notices[0]!.message, /^T3 adapter: Devin's files no longer have everything the adapter uses/);
  assert.match(notices[0]!.message, /Renaming a session from Devin's session list/);
  assert.equal(notices[0]!.message.match(/Renaming a session/g)?.length, 1, "a feature is named once however many of its names are gone");
});

test("a new Devin version is an info notice that says its files are still complete", async () => {
  const app = fakeApp();
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: app });
  await health.begin({ clientVersion: "3.17.0", clientMeta: allFlags() });

  const notices = health.pending();
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.id, "version@3.17.0");
  assert.equal(notices[0]!.level, "info");
  assert.match(notices[0]!.message, /^T3 adapter: Devin updated to 3\.17\.0\./);
  assert.match(notices[0]!.message, new RegExp(`last checked on ${DEVIN_VERIFIED_VERSION.replaceAll(".", "\\.")}`));
  assert.match(notices[0]!.message, /Its files still have everything the adapter uses\./);
});

test("a new Devin version points at the bundle warning when files are gone", async () => {
  const app = fakeApp(BUNDLE_NAMES.map((entry) => entry.name).filter((name) => name !== "cognition.ai/timestamp"));
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: app });
  await health.begin({ clientVersion: "3.17.0", clientMeta: allFlags() });

  const notices = health.pending();
  assert.equal(notices.length, 2);
  assert.equal(notices[0]!.level, "warning");
  assert.equal(notices[1]!.level, "info");
  assert.match(notices[1]!.message, /no longer have everything the adapter uses/);
});

test("a shown notice isn't offered again by a later adapter process", async () => {
  const configDir = tempDir("devin-config-");
  const input = { clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } };

  const first = new DevinHealth({ configDir, appDir: null });
  await first.begin(input);
  assert.equal(first.pending().length, 1);
  await first.markSent(first.pending());

  const second = new DevinHealth({ configDir, appDir: null });
  await second.begin(input);
  assert.deepEqual(second.pending(), []);

  // A different version is a new problem, so the flag one is offered again (with the version notice).
  const third = new DevinHealth({ configDir, appDir: null });
  await third.begin({ ...input, clientVersion: "3.17.0" });
  assert.deepEqual(third.pending().map((notice) => notice.id).sort(), [
    flagNoticeId("cognition.ai/subagentSupport", "3.17.0"),
    "version@3.17.0",
  ]);
});

test("the bundle is only re-read once Devin's version, mtime or size changed", async () => {
  const app = fakeApp();
  const file = path.join(app, "extensions", "windsurf", "dist", "extension.js");
  const configDir = tempDir("devin-config-");
  const input = { clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: allFlags() };

  const first = new DevinHealth({ configDir, appDir: app });
  await first.begin(input);
  assert.deepEqual(first.pending(), []);
  const before = statSync(file);

  // Same size and mtime, but one name gone: a re-read would notice, the cache must not.
  const name = "cognition.ai/timestamp";
  const modified = readFileSync(file, "utf8").replace(name, " ".repeat(name.length));
  writeFileSync(file, modified);
  utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
  const reapplied = statSync(file);
  assert.equal(reapplied.size, before.size);
  assert.equal(reapplied.mtimeMs, before.mtimeMs);

  const second = new DevinHealth({ configDir, appDir: app });
  await second.begin(input);
  assert.deepEqual(second.pending(), [], "the cached result is reused");

  // A genuine change (fresh mtime) is read again.
  writeFileSync(file, modified);
  const third = new DevinHealth({ configDir, appDir: app });
  await third.begin(input);
  assert.equal(third.pending().length, 1);
  assert.match(third.pending()[0]!.message, /message times in reopened chats/);
});

test("a corrupt health state file is treated as empty", async () => {
  const configDir = tempDir("devin-config-");
  mkdirSync(path.join(configDir, "t3-acp-adapter"), { recursive: true });
  writeFileSync(path.join(configDir, "t3-acp-adapter", "devin-health.json"), "{ not json");

  const health = new DevinHealth({ configDir, appDir: null });
  await health.begin({ clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } });
  assert.equal(health.pending().length, 1);
  const saved: unknown = JSON.parse(readFileSync(path.join(configDir, "t3-acp-adapter", "devin-health.json"), "utf8"));
  assert.equal((saved as { version?: number }).version, 1);
});

test("with the companion extension's folder a notice is written once, in its format", async () => {
  const configDir = tempDir("devin-config-");
  const folder = path.join(configDir, "t3-acp-adapter", "notices");
  mkdirSync(folder, { recursive: true });
  const input = { clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } };

  const health = new DevinHealth({ configDir, appDir: null });
  await health.begin(input);
  assert.deepEqual(health.pending(), [], "nothing is left for the chat");

  const names = readdirSync(folder);
  assert.equal(names.length, 1);
  const id = flagNoticeId("cognition.ai/subagentSupport");
  assert.equal(names[0], `${createHash("sha256").update(id).digest("hex").slice(0, 24)}.json`);
  const entry = JSON.parse(readFileSync(path.join(folder, names[0]!), "utf8"));
  assert.deepEqual(Object.keys(entry).sort(), ["at", "format", "id", "level", "message"]);
  assert.equal(entry.format, NOTICE_FORMAT);
  assert.equal(entry.id, id);
  assert.equal(entry.level, "warning");
  assert.match(entry.message, /^T3 adapter: /);
  assert.equal(Number.isNaN(Date.parse(entry.at)), false);

  // A second window reading the same state doesn't write it again.
  const again = new DevinHealth({ configDir, appDir: null });
  await again.begin(input);
  assert.equal(readdirSync(folder).length, 1);
});

test("inspectDevinBundle reports what a real file no longer holds", async () => {
  const app = fakeApp(["nothing here"]);
  const inspection = await inspectDevinBundle(app);
  assert.equal(inspection.missing.length, BUNDLE_NAMES.length);
  const complete = fakeApp();
  assert.deepEqual((await inspectDevinBundle(complete)).missing, []);
});

test("a notice taken for the chat isn't offered twice, and comes back if it couldn't be sent", async () => {
  const health = new DevinHealth({ configDir: tempDir("devin-config-"), appDir: null });
  await health.begin({ clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } });

  const taken = health.take();
  assert.equal(taken.length, 1);
  assert.deepEqual(health.take(), [], "a second prompt meanwhile gets nothing");
  health.putBack(taken);
  assert.deepEqual(health.pending().map((notice) => notice.id), taken.map((notice) => notice.id));
});

test("a notice another adapter process already showed is dropped from this one's chat queue", async () => {
  const configDir = tempDir("devin-config-");
  const input = { clientVersion: DEVIN_VERIFIED_VERSION, clientMeta: { [DEVIN_REVERT_FLAG]: true } };
  const first = new DevinHealth({ configDir, appDir: null });
  const second = new DevinHealth({ configDir, appDir: null });
  await first.begin(input);
  await second.begin(input);
  assert.equal(second.pending().length, 1);

  await first.markSent(first.take());
  assert.deepEqual(second.pending(), [], "the other window already showed it");
});
