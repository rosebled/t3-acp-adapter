/**
 * The launch update check: tells the user once per new version that the adapter's checkout has new
 * commits on GitHub, and hands the companion extension enough to update it (git pull and build) when
 * the copy has no local changes.
 *
 * One public GitHub API request at most once a day. Everything is best effort: no error and no wait
 * may reach the adapter's protocol.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { debug } from "./log.js";
import type { NoticeBoard } from "./notices.js";
import { configFolder } from "./t3/review.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const FAILURE_RETRY_MS = 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 5_000;
const FETCH_TIMEOUT_MS = 8_000;
const USER_AGENT = "t3-acp-adapter";

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one git command in `cwd`; tests substitute a fake. */
export type GitRunner = (args: ReadonlyArray<string>, cwd: string) => Promise<GitResult>;

export interface UpdateFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** The only network the update check makes; tests substitute a fake. */
export type UpdateFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<UpdateFetchResponse>;

export interface UpdateCheckOptions {
  /** The base config folder (like `XDG_CONFIG_HOME`); defaults to the notice board's. */
  readonly configDir?: string;
  /** The adapter's checkout; defaults to two levels above the compiled module. */
  readonly repoDir?: string;
  readonly fetch?: UpdateFetch;
  readonly git?: GitRunner;
  readonly now?: () => number;
  /** `process.execPath`, so the extension can find the same Node install's npm. */
  readonly nodePath?: string;
  /** `--no-update-check` or `T3_ACP_ADAPTER_NO_UPDATE_CHECK=1`. */
  readonly disabled?: boolean;
}

/** What the last check found, cached in `<config>/t3-acp-adapter/update.json`. */
interface UpdateState {
  readonly checkedAt?: number;
  /** Set when a check couldn't complete; no retry for an hour. */
  readonly failedAt?: number;
  readonly localSha?: string;
  readonly latestSha?: string;
  /** New commits on main this copy doesn't have. */
  readonly aheadBy?: number;
  /** Local commits main doesn't have. */
  readonly behindBy?: number;
  readonly extensionChanged?: boolean;
  /** False when GitHub doesn't know the local sha (unpushed local commits). */
  readonly shaKnown?: boolean;
}

interface Found {
  readonly latestSha: string;
  readonly aheadBy: number;
  readonly behindBy: number;
  readonly extensionChanged: boolean;
  readonly shaKnown: boolean;
}

const defaultGit: GitRunner = (args, cwd) =>
  new Promise<GitResult>((resolve) => {
    execFile("git", [...args], { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
      resolve({ code, stdout, stderr });
    });
  });

export const runGit: GitRunner = defaultGit;

const defaultFetch: UpdateFetch = (url, init) => globalThis.fetch(url, init);

/** The adapter's checkout: `dist/src/update.js` sits two levels below it. */
export function defaultRepoFolder(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** `owner/repo` from a github.com remote URL (https or ssh), or undefined for anything else. */
export function githubRepo(remote: string): { owner: string; repo: string } | undefined {
  const url = remote.trim();
  const patterns = [
    /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(url);
    if (match !== null && match[1] !== undefined && match[2] !== undefined) return { owner: match[1], repo: match[2] };
  }
  return undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function changes(count: number): string {
  return `${count} new change${count === 1 ? "" : "s"}`;
}

/**
 * One adapter process's update check. `begin` runs it once, fire-and-forget, and never rejects;
 * the returned promise is for tests and tools.
 */
export class UpdateChecker {
  private readonly board: NoticeBoard;
  private readonly configDir: string;
  private readonly repoDir: string;
  private readonly fetch: UpdateFetch;
  private readonly git: GitRunner;
  private readonly clock: () => number;
  private readonly nodePath: string;
  private readonly disabled: boolean;
  private started = false;
  private done: Promise<void> = Promise.resolve();

  constructor(options: UpdateCheckOptions, board: NoticeBoard) {
    this.board = board;
    this.configDir = options.configDir === undefined ? board.configFolder : configFolder(options.configDir);
    this.repoDir = options.repoDir ?? defaultRepoFolder();
    this.fetch = options.fetch ?? defaultFetch;
    this.git = options.git ?? defaultGit;
    this.clock = options.now ?? Date.now;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disabled = options.disabled === true;
  }

  /** Runs the check once per process, after initialize's response. Never throws. */
  begin(): Promise<void> {
    if (this.started) return this.done;
    this.started = true;
    this.done = this.check().catch((error: unknown) => debug(`the update check failed: ${messageOf(error)}`));
    return this.done;
  }

  /** Runs the check now; tests call it more than once to exercise the throttle. Never throws. */
  check(): Promise<void> {
    return this.run().catch((error: unknown) => {
      debug(`the update check failed: ${messageOf(error)}`);
    });
  }

  private stateFile(): string {
    return path.join(this.configDir, "update.json");
  }

  private readState(): UpdateState {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") debug(`can't read ${this.stateFile()}: ${messageOf(error)}`);
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isObject(parsed)) return {};
      return {
        ...(typeof parsed.checkedAt === "number" ? { checkedAt: parsed.checkedAt } : {}),
        ...(typeof parsed.failedAt === "number" ? { failedAt: parsed.failedAt } : {}),
        ...(typeof parsed.localSha === "string" ? { localSha: parsed.localSha } : {}),
        ...(typeof parsed.latestSha === "string" ? { latestSha: parsed.latestSha } : {}),
        ...(typeof parsed.aheadBy === "number" ? { aheadBy: parsed.aheadBy } : {}),
        ...(typeof parsed.behindBy === "number" ? { behindBy: parsed.behindBy } : {}),
        ...(typeof parsed.extensionChanged === "boolean" ? { extensionChanged: parsed.extensionChanged } : {}),
        ...(typeof parsed.shaKnown === "boolean" ? { shaKnown: parsed.shaKnown } : {}),
      };
    } catch (error) {
      debug(`can't read ${this.stateFile()}: ${messageOf(error)}`);
      return {};
    }
  }

  /** Atomic, like the other adapter state files. */
  private async saveState(state: UpdateState): Promise<void> {
    const file = this.stateFile();
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(temporary, `${JSON.stringify(state)}\n`, { flag: "w" });
      // On Windows the rename can fail for a moment while another window reads the file.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(temporary, file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 4 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
    } catch (error) {
      debug(`can't save ${file}: ${messageOf(error)}`);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async run(): Promise<void> {
    if (this.disabled) return;
    if (!existsSync(path.join(this.repoDir, ".git"))) {
      debug(`no git checkout at ${this.repoDir}; skipped the update check`);
      return;
    }
    const branch = await this.git(["rev-parse", "--abbrev-ref", "HEAD"], this.repoDir);
    if (branch.code !== 0 || branch.stdout.trim() !== "main") {
      debug(`the adapter checkout is not on main; skipped the update check`);
      return;
    }
    const head = await this.git(["rev-parse", "HEAD"], this.repoDir);
    const localSha = head.stdout.trim();
    if (head.code !== 0 || localSha === "") {
      debug("can't read the adapter checkout's HEAD; skipped the update check");
      return;
    }
    const status = await this.git(["status", "--porcelain"], this.repoDir);
    const dirty = status.code !== 0 || status.stdout.trim() !== "";
    const origin = await this.git(["remote", "get-url", "origin"], this.repoDir);
    const github = origin.code === 0 ? githubRepo(origin.stdout) : undefined;
    if (github === undefined) {
      debug("the adapter checkout's origin is not GitHub; skipped the update check");
      return;
    }

    const now = this.clock();
    const state = this.readState();
    if (
      state.checkedAt !== undefined &&
      // A clock set back since then makes the cache stale rather than fresh forever.
      now >= state.checkedAt &&
      now - state.checkedAt < DAY_MS &&
      state.localSha === localSha &&
      typeof state.latestSha === "string" &&
      typeof state.aheadBy === "number" &&
      typeof state.behindBy === "number"
    ) {
      // A recent check, for this exact commit: show what it found without asking GitHub again.
      this.offer(
        {
          latestSha: state.latestSha,
          aheadBy: state.aheadBy,
          behindBy: state.behindBy,
          extensionChanged: state.extensionChanged === true,
          shaKnown: state.shaKnown !== false,
        },
        dirty,
        localSha,
      );
      return;
    }
    if (state.failedAt !== undefined && now >= state.failedAt && now - state.failedAt < FAILURE_RETRY_MS) {
      debug("the last update check failed recently; not asking GitHub again yet");
      return;
    }

    const api = `https://api.github.com/repos/${github.owner}/${github.repo}`;
    try {
      const compare = await this.request(`${api}/compare/${localSha}...main`);
      if (compare.ok) {
        let found = this.compareResult(compare.body, localSha);
        if (found === undefined) {
          await this.fail(now);
          return;
        }
        if (!found.complete) {
          // GitHub lists at most 250 commits (and 300 files): ask for main's tip directly.
          const main = await this.request(`${api}/commits/main`);
          const tip = main.ok && isObject(main.body) && typeof main.body.sha === "string" ? main.body.sha : undefined;
          if (tip === undefined) {
            await this.fail(now);
            return;
          }
          found = { ...found, latestSha: tip, extensionChanged: true };
        }
        await this.saveState({
          checkedAt: now,
          localSha,
          latestSha: found.latestSha,
          aheadBy: found.aheadBy,
          behindBy: found.behindBy,
          extensionChanged: found.extensionChanged,
          shaKnown: true,
        });
        if (found.aheadBy > 0) this.offer(found, dirty, localSha);
        return;
      }
      if (compare.status === 404 || compare.status === 422) {
        // GitHub doesn't know the local sha: the copy has unpushed commits. Only the latest main
        // sha can be learned then, and the update can't be applied here.
        const main = await this.request(`${api}/commits/main`);
        const sha = main.ok && isObject(main.body) && typeof main.body.sha === "string" ? main.body.sha : undefined;
        if (sha === undefined) {
          await this.fail(now);
          return;
        }
        // Local commits on top of main's tip are no update: main is already in this copy.
        const contained = sha === localSha || (await this.git(["merge-base", "--is-ancestor", sha, "HEAD"], this.repoDir)).code === 0;
        if (contained) {
          await this.saveState({ checkedAt: now, localSha, latestSha: localSha, aheadBy: 0, behindBy: 0, extensionChanged: false, shaKnown: false });
          return;
        }
        await this.saveState({ checkedAt: now, localSha, latestSha: sha, aheadBy: 0, behindBy: 0, extensionChanged: false, shaKnown: false });
        if (sha !== localSha) this.offer({ latestSha: sha, aheadBy: 0, behindBy: 0, extensionChanged: false, shaKnown: false }, dirty, localSha);
        return;
      }
      debug(`GitHub answered ${compare.status}; the update check will try again later`);
      await this.fail(now);
    } catch (error) {
      debug(`the update check couldn't reach GitHub: ${messageOf(error)}`);
      await this.fail(now);
    }
  }

  private async fail(now: number): Promise<void> {
    const state = this.readState();
    await this.saveState({ ...state, failedAt: now });
  }

  private compareResult(body: unknown, localSha: string): (Found & { complete: boolean }) | undefined {
    if (!isObject(body) || typeof body.ahead_by !== "number" || typeof body.behind_by !== "number") return undefined;
    const commits = Array.isArray(body.commits) ? body.commits : [];
    const last = commits.at(-1);
    const latestSha = isObject(last) && typeof last.sha === "string" ? last.sha : localSha;
    const files = Array.isArray(body.files) ? body.files : [];
    const extensionChanged = files.some((file) => isObject(file) && typeof file.filename === "string" && file.filename.startsWith("extension/"));
    const complete = body.ahead_by === 0 || (commits.length >= body.ahead_by && isObject(last) && typeof last.sha === "string" && files.length < 300);
    return { latestSha, aheadBy: body.ahead_by, behindBy: body.behind_by, extensionChanged, shaKnown: true, complete };
  }

  private async request(url: string): Promise<{ ok: boolean; status: number; body: unknown }> {
    const response = await this.fetch(url, {
      // Nothing identifying the user: no token, no email, just the adapter's name.
      headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = response.ok ? await response.json() : undefined;
    return { ok: response.ok, status: response.status, body };
  }

  /** Offers the one notice for a newer version, or nothing when main is already in this copy. */
  private offer(found: Found, dirty: boolean, localSha: string): void {
    if (found.shaKnown ? found.aheadBy === 0 : found.latestSha === localSha) return;
    const canApply = !dirty && found.behindBy === 0 && found.shaKnown;
    const short = canApply
      ? `T3 adapter: an update is available (${changes(found.aheadBy)} on GitHub).`
      : "T3 adapter: an update is available on GitHub, but this copy has local changes, so update it yourself (git pull, then npm run build).";
    const chatMessage = canApply
      ? `T3 adapter: an update is available (${changes(found.aheadBy)}). To install it, run \`git pull && npm run build\` in ${this.repoDir}, then restart the agent.`
      : undefined;
    this.board.offer({
      id: `update@${found.latestSha}`,
      level: "info",
      message: short,
      ...(chatMessage === undefined ? {} : { chatMessage }),
      action: { kind: "update", repo: this.repoDir, nodePath: this.nodePath, extensionChanged: found.extensionChanged, canApply },
    });
  }
}
