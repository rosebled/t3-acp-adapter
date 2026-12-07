import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NoticeBoard } from "../src/notices.js";
import { UpdateChecker, type GitRunner, type UpdateCheckOptions, type UpdateFetch } from "../src/update.js";

const HEAD = "1111111111111111111111111111111111111111";
const LATEST = "2222222222222222222222222222222222222222";
const ORIGIN = "https://github.com/rosebled/t3-acp-adapter.git";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A checkout with a `.git` marker, enough for the update check to look. */
function repo(): string {
  const dir = tempDir("t3-acp-repo-");
  mkdirSync(path.join(dir, ".git"));
  return dir;
}

interface GitState {
  branch?: string;
  head?: string;
  status?: string;
  origin?: string;
  /** Whether main's tip is already in HEAD's history (`git merge-base --is-ancestor`). */
  ancestor?: boolean;
}

function fakeGit(state: GitState = {}): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const git: GitRunner = async (args) => {
    calls.push([...args]);
    switch (args.join(" ")) {
      case "rev-parse --abbrev-ref HEAD":
        return { code: 0, stdout: `${state.branch ?? "main"}\n`, stderr: "" };
      case "rev-parse HEAD":
        return { code: 0, stdout: `${state.head ?? HEAD}\n`, stderr: "" };
      case "status --porcelain":
        return { code: 0, stdout: state.status ?? "", stderr: "" };
      case "remote get-url origin":
        return { code: 0, stdout: `${state.origin ?? ORIGIN}\n`, stderr: "" };
      case `merge-base --is-ancestor ${LATEST} HEAD`:
        return { code: state.ancestor === true ? 0 : 1, stdout: "", stderr: "" };
      default:
        return { code: 1, stdout: "", stderr: "unexpected command" };
    }
  };
  return { git, calls };
}

type Reply = { status: number; body?: unknown };

function fakeFetch(handler: (url: string) => Reply | Error): { fetch: UpdateFetch; urls: string[] } {
  const urls: string[] = [];
  const fetch: UpdateFetch = async (url) => {
    urls.push(url);
    const reply = handler(url);
    if (reply instanceof Error) throw reply;
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
  };
  return { fetch, urls };
}

function newer(aheadBy = 2, behindBy = 0, files: Array<{ filename: string }> = []): Reply {
  return {
    status: 200,
    body: { ahead_by: aheadBy, behind_by: behindBy, commits: [{ sha: "aaaa" }, { sha: LATEST }], files },
  };
}

test("newer commits on main are one notice that the extension can apply", async () => {
  const configDir = tempDir("t3-acp-update-");
  const repoDir = repo();
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch, urls } = fakeFetch(() => newer());
  const nodePath = "/opt/node/bin/node";

  await new UpdateChecker({ configDir, repoDir, git, fetch, nodePath }, board).check();

  const notices = board.take();
  assert.equal(notices.length, 1);
  const notice = notices[0]!;
  assert.equal(notice.id, `update@${LATEST}`);
  assert.equal(notice.level, "info");
  assert.equal(notice.message, "T3 adapter: an update is available (2 new changes on GitHub).");
  assert.match(notice.chatMessage ?? "", /^T3 adapter: an update is available \(2 new changes\)\. To install it, run `git pull && npm run build` in .+, then restart the agent\.$/);
  assert.match(notice.chatMessage ?? "", new RegExp(`in ${repoDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, then restart`));
  assert.deepEqual(notice.action, { kind: "update", repo: repoDir, nodePath, extensionChanged: false, canApply: true });
  assert.match(urls[0]!, new RegExp(`/compare/${HEAD}\\.\\.\\.main$`));
  assert.equal(urls.length, 1);
});

test("a dirty checkout offers the notice without an Update button", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit({ status: " M src/agent.ts\n" });
  const { fetch } = fakeFetch(() => newer(1));

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();

  const [notice] = board.take();
  assert.equal(notice?.action?.canApply, false);
  assert.equal(
    notice?.message,
    "T3 adapter: an update is available on GitHub, but this copy has local changes, so update it yourself (git pull, then npm run build).",
  );
  assert.equal(notice?.chatMessage, undefined, "the chat repeats the pop-up when there is nothing to install");
});

test("local commits main doesn't have also block the Update button", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch } = fakeFetch(() => newer(1, 2));

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();

  const [notice] = board.take();
  assert.equal(notice?.action?.canApply, false);
  assert.match(notice?.message ?? "", /this copy has local changes, so update it yourself/);
});

test("a local sha GitHub doesn't know falls back to the latest main sha, without an Update button", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch, urls } = fakeFetch((url) => (url.includes("/compare/") ? { status: 404 } : { status: 200, body: { sha: LATEST } }));

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();

  assert.equal(urls.length, 2);
  assert.match(urls[1]!, /\/commits\/main$/);
  const [notice] = board.take();
  assert.equal(notice?.id, `update@${LATEST}`);
  assert.equal(notice?.action?.canApply, false);
  assert.match(notice?.message ?? "", /this copy has local changes/);
});

test("an unreachable GitHub offers nothing and isn't asked again for an hour", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch, urls } = fakeFetch(() => new Error("offline"));

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();
  assert.deepEqual(board.take(), []);

  const state = JSON.parse(readFileSync(path.join(configDir, "t3-acp-adapter", "update.json"), "utf8")) as { failedAt?: unknown };
  assert.equal(typeof state.failedAt, "number");

  // The next launch, an hour later at the earliest: nothing asks GitHub again yet.
  const now = Date.now;
  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch, now: () => now() + 10 * 60_000 }, board).check();
  assert.equal(urls.length, 1);
});

test("a fresh check is reused from the cache, so the notice still shows", async () => {
  const configDir = tempDir("t3-acp-update-");
  const firstBoard = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch, urls } = fakeFetch(() => newer());
  const options = { configDir, repoDir: repo(), git, fetch };

  await new UpdateChecker(options, firstBoard).check();
  assert.equal(firstBoard.take().length, 1);

  // A later adapter process with the same checkout: no request, the same notice from the cache.
  const secondBoard = new NoticeBoard({ configDir });
  await new UpdateChecker(options, secondBoard).check();
  assert.equal(urls.length, 1, "the cached check is within a day");
  const cached = secondBoard.take();
  assert.equal(cached.length, 1);
  assert.equal(cached[0]?.id, `update@${LATEST}`);
  await secondBoard.markSent(cached);

  const thirdBoard = new NoticeBoard({ configDir });
  await new UpdateChecker(options, thirdBoard).check();
  assert.deepEqual(thirdBoard.take(), [], "an id shown once isn't offered again");
});

test("a version already shown isn't offered again", async () => {
  const configDir = tempDir("t3-acp-update-");
  mkdirSync(path.join(configDir, "t3-acp-adapter"), { recursive: true });
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch } = fakeFetch(() => newer());
  const options = { configDir, repoDir: repo(), git, fetch };

  await new UpdateChecker(options, board).check();
  await board.markSent(board.take());
  await new UpdateChecker(options, board).check();
  assert.deepEqual(board.take(), []);
});

test("a changed extension file marks the notice as touching the extension", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const { fetch } = fakeFetch(() => newer(2, 0, [{ filename: "src/agent.ts" }, { filename: "extension/src/extension.ts" }]));

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();

  assert.equal(board.take()[0]?.action?.extensionChanged, true);
});

test("a checkout on another branch, without .git or with a non-GitHub origin never asks GitHub", async () => {
  const notMainDir = tempDir("t3-acp-update-");
  const notMain = new NoticeBoard({ configDir: notMainDir });
  const notMainFetch = fakeFetch(() => newer());
  await new UpdateChecker({ configDir: notMainDir, repoDir: repo(), git: fakeGit({ branch: "feature" }).git, fetch: notMainFetch.fetch }, notMain).check();
  assert.equal(notMainFetch.urls.length, 0);
  assert.deepEqual(notMain.take(), []);

  const noGitDir = tempDir("t3-acp-update-");
  const noGit = new NoticeBoard({ configDir: noGitDir });
  const noGitFetch = fakeFetch(() => newer());
  await new UpdateChecker({ configDir: noGitDir, repoDir: tempDir("t3-acp-no-git-"), git: fakeGit().git, fetch: noGitFetch.fetch }, noGit).check();
  assert.equal(noGitFetch.urls.length, 0);

  const otherDir = tempDir("t3-acp-update-");
  const other = new NoticeBoard({ configDir: otherDir });
  const otherFetch = fakeFetch(() => newer());
  const otherGit = fakeGit({ origin: "https://gitlab.com/someone/t3-acp-adapter.git" });
  await new UpdateChecker({ configDir: otherDir, repoDir: repo(), git: otherGit.git, fetch: otherFetch.fetch }, other).check();
  assert.equal(otherFetch.urls.length, 0);
  assert.deepEqual(other.take(), []);
});

test("the check can be turned off entirely", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const git = fakeGit();
  const fetch = fakeFetch(() => newer());
  const options: UpdateCheckOptions = { configDir, repoDir: repo(), git: git.git, fetch: fetch.fetch, disabled: true };

  await new UpdateChecker(options, board).check();

  assert.equal(git.calls.length, 0);
  assert.equal(existsSync(path.join(configDir, "t3-acp-adapter", "update.json")), false);
  assert.deepEqual(board.take(), []);
});

test("local commits on top of main's tip are not an update", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit({ ancestor: true });
  const { fetch } = fakeFetch((url) => (url.includes("/compare/") ? { status: 404 } : { status: 200, body: { sha: LATEST } }));

  const checker = new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board);
  await checker.check();
  assert.deepEqual(board.take(), []);
  // The cached result says the same on the next launch.
  await checker.check();
  assert.deepEqual(board.take(), []);
});

test("a compare GitHub cut short asks for main's tip, so the notice names the real latest commit", async () => {
  const configDir = tempDir("t3-acp-update-");
  const board = new NoticeBoard({ configDir });
  const { git } = fakeGit();
  const tip = "3333333333333333333333333333333333333333";
  const { fetch, urls } = fakeFetch((url) =>
    url.includes("/compare/")
      ? { status: 200, body: { ahead_by: 300, behind_by: 0, commits: [{ sha: LATEST }], files: [] } }
      : { status: 200, body: { sha: tip } },
  );

  await new UpdateChecker({ configDir, repoDir: repo(), git, fetch }, board).check();

  const [notice] = board.take();
  assert.equal(notice?.id, `update@${tip}`);
  assert.equal(notice?.action?.extensionChanged, true, "with the file list cut short, assume the extension changed");
  assert.ok(urls.some((url) => url.endsWith("/commits/main")));
});

test("a clock set back doesn't keep the cache or the failure backoff alive", async () => {
  const configDir = tempDir("t3-acp-update-");
  const repoDir = repo();
  const { git } = fakeGit();
  let now = 2_000_000_000_000;
  const offline = fakeFetch(() => new Error("offline"));
  await new UpdateChecker({ configDir, repoDir, git, fetch: offline.fetch, now: () => now }, new NoticeBoard({ configDir })).check();

  now -= 10 * 24 * 60 * 60 * 1000;
  const online = fakeFetch(() => newer());
  const board = new NoticeBoard({ configDir });
  await new UpdateChecker({ configDir, repoDir, git, fetch: online.fetch, now: () => now }, board).check();
  assert.equal(online.urls.length, 1, "a failure stamped in the future doesn't block the check");
  assert.equal(board.take().length, 1);
});
