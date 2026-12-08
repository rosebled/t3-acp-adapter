import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NoticeBoard } from "../src/notices.js";
import { T3Health, classifyT3Defect, type DescriptorFetch } from "../src/t3/health.js";
import { exitIncompatibility, type ServerExit } from "../src/t3/rpc.js";

function board(): NoticeBoard {
  return new NoticeBoard({ configDir: mkdtempSync(path.join(os.tmpdir(), "t3-acp-t3-health-")) });
}

function descriptor(body: unknown, calls: string[] = []): DescriptorFetch {
  return async (url) => {
    calls.push(url);
    return { ok: true, json: async () => body };
  };
}

test("T3's refusals are told apart from ordinary failures", () => {
  assert.equal(classifyT3Defect("Unknown request tag: orchestration.noSuchMethod"), "unknown-method");
  assert.equal(classifyT3Defect('Expected string\n  at ["threadId"]'), "bad-shape");
  assert.equal(classifyT3Defect('Expected { readonly "type": "thread.stop", ... } | …'), "bad-shape");
  assert.equal(classifyT3Defect("Missing key\n  at [\"commandId\"]"), "bad-shape");
  assert.equal(classifyT3Defect("Thread not found"), undefined);
  assert.equal(classifyT3Defect("Expected a git repository at /tmp/foo"), undefined);
  assert.equal(classifyT3Defect("Expected number, got \"x\""), "bad-shape");
  assert.equal(classifyT3Defect({ message: "Expected string" }), undefined);

  const die = (defect: unknown): ServerExit => ({ _tag: "Failure", cause: [{ _tag: "Die", defect }] });
  assert.equal(exitIncompatibility(die("Unknown request tag: x")), "unknown-method");
  assert.equal(exitIncompatibility(die({ message: "Expected string\n  at [\"a\"]" })), "bad-shape");
  assert.equal(exitIncompatibility({ _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Expected string" } }] }), undefined);
  assert.equal(exitIncompatibility({ _tag: "Success", value: 1 }), undefined);
});

test("only names T3 didn't send when the adapter was checked raise a notice, once each", async () => {
  const notices = board();
  const health = new T3Health({ board: notices, serverUrl: "http://127.0.0.1:3773", fetch: descriptor({ serverVersion: "9.9.9", orchestrationProtocolVersion: 2 }) });
  await health.begin();
  assert.equal(health.serverVersion, "9.9.9");

  health.eventType("turn-item.updated");
  health.itemType("file_change");
  health.itemType("handoff_request");
  health.runStatus("rolled_back");
  assert.deepEqual(notices.pending(), []);

  health.itemType("hologram_call");
  health.itemType("hologram_call");
  health.itemType(undefined);
  health.eventType("run.teleported");
  health.runStatus("levitating");
  const pending = notices.pending();
  assert.deepEqual(
    pending.map((notice) => [notice.id, notice.level]),
    [
      ["t3:item:hologram_call", "warning"],
      ["t3:item:(no type)", "warning"],
      ["t3:event:run.teleported", "info"],
      ["t3:run-status:levitating", "warning"],
    ],
  );
  assert.match(pending[0]!.message, /^T3 adapter: T3 9\.9\.9 sent a `hologram_call` item the adapter doesn't know/);
});

test("a refused request names the method, and the command for dispatchCommand", () => {
  const notices = board();
  const health = new T3Health({ board: notices });
  health.rejected("orchestration.getTurnItem", "unknown-method");
  health.rejected("orchestration.dispatchCommand", "bad-shape", "message.dispatch");
  const [missing, malformed] = notices.pending();
  assert.equal(missing?.id, "t3:rejected:unknown-method:orchestration.getTurnItem");
  assert.match(missing!.message, /^T3 adapter: T3 no longer has the adapter's `orchestration\.getTurnItem` request/);
  assert.match(malformed!.message, /refused the adapter's `orchestration\.dispatchCommand message\.dispatch` request as malformed/);
});

test("a T3 on another orchestration protocol is reported at launch and explains a failed connection", async () => {
  const notices = board();
  const calls: string[] = [];
  const health = new T3Health({
    board: notices,
    serverUrl: "http://127.0.0.1:3773/",
    fetch: descriptor({ serverVersion: "1.0.0", orchestrationProtocolVersion: 3 }, calls),
  });
  await health.begin();
  assert.deepEqual(calls, ["http://127.0.0.1:3773/.well-known/t3/environment"]);
  assert.equal(notices.pending()[0]?.id, "t3:protocol:3");
  const reason = await health.explainConnectFailure();
  assert.match(reason ?? "", /T3 1\.0\.0 now speaks orchestration protocol 3, but the adapter speaks 2, so it can't connect/);
  assert.equal(calls.length, 2, "a failed connection reads the descriptor afresh");
  assert.equal(notices.pending().length, 1, "the same protocol isn't offered twice");
});

test("an unreachable or odd descriptor, or no server url, is ignored", async () => {
  const quiet = new T3Health({ board: board() });
  await quiet.begin();
  assert.equal(await quiet.explainConnectFailure(), undefined);

  const failing = new T3Health({ board: board(), serverUrl: "http://127.0.0.1:1", fetch: async () => Promise.reject(new Error("refused")) });
  await failing.begin();
  assert.equal(failing.serverVersion, undefined);

  const odd = new T3Health({ board: board(), serverUrl: "http://127.0.0.1:1", fetch: descriptor(["not", "an", "object"]) });
  await odd.begin();
  assert.equal(await odd.explainConnectFailure(), undefined);
});
