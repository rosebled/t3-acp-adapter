/**
 * Watches the private, undocumented Devin Desktop ACP extensions the adapter relies on
 * (`cognition.ai/*`, read from Devin's bundled client). When a Devin update renames or drops
 * something, the matching feature would otherwise turn off silently: this reports each problem
 * once, as a pop-up through the companion extension when it is installed, or else as a short
 * notice in the chat.
 *
 * Everything here is best effort. It only runs for a Devin client, and no filesystem or parse
 * error may ever reach the adapter.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";

import { debug, info, warn } from "./log.js";
import { configFolder } from "./t3/review.js";

/** The Devin Desktop release the adapter's `cognition.ai/*` use was last checked against. */
export const DEVIN_VERIFIED_VERSION = "3.16.16";

/**
 * Devin Desktop's private ACP extension for "Revert to message" and "Fork from message"
 * (read from its bundled client, undocumented). Used only when Devin's initialize opts in.
 */
export const DEVIN_REVERT = {
  listSteps: "_cognition.ai/revert/listSteps",
  preview: "_cognition.ai/revert/preview",
  execute: "_cognition.ai/revert/execute",
  forkFromStep: "_cognition.ai/revert/forkFromStep",
  stepsUpdated: "_cognition.ai/revert/stepsUpdated",
  historyRewound: "_cognition.ai/revert/historyRewound",
} as const;
/** The id Devin gives each prompt; its revert requests name the message by it. */
export const DEVIN_MESSAGE_ID = "cognition.ai/clientMessageId";
/** When an update happened; Devin shows it on the entry, which matters for replayed history. */
export const DEVIN_TIMESTAMP = "cognition.ai/timestamp";
/**
 * Devin Desktop's inline subagents (read from its bundled client, undocumented): a tool call carrying
 * `subagent_started` opens a block, updates tagged with `subagent_context` go inside it, and
 * `subagent_completed` ends it. Its Stop button sends `DEVIN_SUBAGENT_CANCEL`.
 */
export const DEVIN_SUBAGENT_STARTED = "cognition.ai/subagent_started";
export const DEVIN_SUBAGENT_COMPLETED = "cognition.ai/subagent_completed";
export const DEVIN_SUBAGENT_CONTEXT = "cognition.ai/subagent_context";
export const DEVIN_SUBAGENT_CANCEL = "_cognition.ai/subagent/cancel";
/** Devin's own rename request (same params as session/set_title), sent once the agent advertises `DEVIN_SESSION_RENAME`. */
export const DEVIN_RENAME = "_cognition.ai/session/rename";
/** Flags Devin sends in `clientCapabilities._meta` and capabilities the adapter answers with. */
export const DEVIN_REVERT_FLAG = "cognition.ai/revert";
export const DEVIN_SUBAGENT_SUPPORT_FLAG = "cognition.ai/subagentSupport";
export const DEVIN_REVERT_BY_USER_MESSAGE_ID = "cognition.ai/revertByUserMessageId";
export const DEVIN_REVERT_HISTORY_REWOUND = "cognition.ai/revertHistoryRewound";
export const DEVIN_SUBAGENT_CONTROL = "cognition.ai/subagentControl";
export const DEVIN_SESSION_RENAME = "cognition.ai/sessionRename";

const REVERT_FEATURE = "Revert and Fork from a message";
const SUBAGENT_FEATURE = "inline subagent blocks and their Stop button";
const RENAME_FEATURE = "Renaming a session from Devin's session list";
const TIMESTAMP_FEATURE = "message times in reopened chats";

/** Client flags Devin sent when the adapter's features were last verified. */
export const EXPECTED_CLIENT_FLAGS: ReadonlyArray<{ flag: string; feature: string }> = [
  { flag: DEVIN_REVERT_FLAG, feature: REVERT_FEATURE },
  { flag: DEVIN_SUBAGENT_SUPPORT_FLAG, feature: SUBAGENT_FEATURE },
];

/** Every private name in Devin's bundled client that the adapter depends on, with what it powers. */
export const BUNDLE_NAMES: ReadonlyArray<{ name: string; feature: string }> = [
  { name: DEVIN_REVERT.listSteps, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT.preview, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT.execute, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT.forkFromStep, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT.stepsUpdated, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT.historyRewound, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT_BY_USER_MESSAGE_ID, feature: REVERT_FEATURE },
  { name: DEVIN_REVERT_HISTORY_REWOUND, feature: REVERT_FEATURE },
  { name: DEVIN_MESSAGE_ID, feature: REVERT_FEATURE },
  { name: DEVIN_TIMESTAMP, feature: TIMESTAMP_FEATURE },
  { name: DEVIN_SUBAGENT_STARTED, feature: SUBAGENT_FEATURE },
  { name: DEVIN_SUBAGENT_COMPLETED, feature: SUBAGENT_FEATURE },
  { name: DEVIN_SUBAGENT_CONTEXT, feature: SUBAGENT_FEATURE },
  { name: DEVIN_SUBAGENT_CANCEL, feature: SUBAGENT_FEATURE },
  { name: DEVIN_SUBAGENT_CONTROL, feature: SUBAGENT_FEATURE },
  { name: DEVIN_SESSION_RENAME, feature: RENAME_FEATURE },
  { name: DEVIN_RENAME, feature: RENAME_FEATURE },
];

/** Bumped when a notice's shape changes in a way older extensions can't read. */
export const NOTICE_FORMAT = 1;

export interface Notice {
  readonly id: string;
  readonly level: "warning" | "info";
  readonly message: string;
}

/** What the companion extension shows: one file per notice, in the notices folder. */
export interface NoticeEntry {
  readonly format: typeof NOTICE_FORMAT;
  readonly id: string;
  readonly level: Notice["level"];
  readonly message: string;
  /** When the notice was made, ISO 8601. */
  readonly at: string;
}

/** The folder the companion extension watches; the adapter only writes there once it exists. */
export function noticesFolder(): string {
  return path.join(configFolder(), "notices");
}

function healthStateFile(baseConfigDir?: string): string {
  return path.join(configFolder(baseConfigDir), "devin-health.json");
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

/**
 * Devin's app folder: the one holding `extensions/windsurf/dist/extension.js`. The editor tells its
 * extensions where its messages are through `VSCODE_NLS_CONFIG`; otherwise the usual install paths.
 */
export function findDevinAppFolder(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const nls = env.VSCODE_NLS_CONFIG;
  if (nls !== undefined && nls.length > 0) {
    try {
      const parsed: unknown = JSON.parse(nls);
      const messages = isObject(parsed) ? parsed.defaultMessagesFile : undefined;
      if (typeof messages === "string" && messages.length > 0) {
        // <app>/out/nls.messages.json
        const app = path.dirname(path.dirname(messages));
        if (existsSync(app)) return app;
      }
    } catch (error) {
      debug(`can't read VSCODE_NLS_CONFIG: ${messageOf(error)}`);
    }
  }
  const candidates = [
    "/Applications/Devin.app/Contents/Resources/app",
    env.LOCALAPPDATA === undefined || env.LOCALAPPDATA.length === 0
      ? undefined
      : path.join(env.LOCALAPPDATA, "Programs", "Devin", "resources", "app"),
  ];
  return candidates.find((candidate): candidate is string => candidate !== undefined && existsSync(candidate));
}

/** The private names absent from a copy of Devin's bundled client, in BUNDLE_NAMES order. */
export function missingBundleNames(text: string): string[] {
  return BUNDLE_NAMES.filter((entry) => !text.includes(entry.name)).map((entry) => entry.name);
}

export interface BundleInspection {
  readonly mtimeMs: number;
  readonly size: number;
  readonly missing: ReadonlyArray<string>;
}

/** Reads one Devin install's bundled client and reports what the adapter would no longer find. */
export async function inspectDevinBundle(appDir: string): Promise<BundleInspection> {
  const file = path.join(appDir, "extensions", "windsurf", "dist", "extension.js");
  const stat = await fs.stat(file);
  const text = await fs.readFile(file, "utf8");
  return { mtimeMs: stat.mtimeMs, size: stat.size, missing: missingBundleNames(text) };
}

export interface DevinHealthOptions {
  /** The base config folder (like `XDG_CONFIG_HOME`); defaults to the real one. */
  readonly configDir?: string;
  /** Devin's app folder; undefined finds it, null skips the bundle check. */
  readonly appDir?: string | null;
}

export interface DevinHealthInput {
  /** Devin's own version, from its `clientInfo`. */
  readonly clientVersion?: string;
  /** Devin's `clientCapabilities._meta`. */
  readonly clientMeta?: unknown;
}

interface CachedBundle {
  readonly key: string;
  readonly missing: string[];
}

/**
 * One adapter process's health check for a Devin client. Built from the client's initialize, so a
 * non-Devin client never touches the filesystem.
 */
export class DevinHealth {
  private readonly stateFile: string;
  private readonly folder: string;
  private readonly appDir: string | null | undefined;
  private version = "unknown";
  private started = false;
  /** Notice ids already shown (or written for the extension), persisted in the state file. */
  private delivered = new Set<string>();
  /** Notice ids handled in this process, so one problem is offered once even before it is saved. */
  private seen = new Set<string>();
  private bundle: CachedBundle | undefined;
  private pendingNotices: Notice[] = [];
  private tasks: Array<Promise<void>> = [];
  private saving: Promise<void> = Promise.resolve();
  private done: Promise<void> = Promise.resolve();

  constructor(options: DevinHealthOptions = {}) {
    this.stateFile = healthStateFile(options.configDir);
    this.folder = options.configDir === undefined ? noticesFolder() : path.join(configFolder(options.configDir), "notices");
    this.appDir = options.appDir;
  }

  /**
   * Starts the check. The flags and version can be judged at once; the bundle is read off this
   * path, so initialize never waits for it. The returned promise is for tests and tools.
   */
  begin(input: DevinHealthInput = {}): Promise<void> {
    if (this.started) return this.done;
    this.started = true;
    const version = typeof input.clientVersion === "string" ? input.clientVersion.trim() : "";
    this.version = version.length > 0 ? version : "unknown";
    const state = this.readState();
    this.delivered = new Set(state.shown);
    this.bundle = state.bundle;
    for (const { flag, feature } of EXPECTED_CLIENT_FLAGS) {
      if (isObject(input.clientMeta) && input.clientMeta[flag] === true) continue;
      this.offer({
        id: `flag:${flag}@${this.version}`,
        level: "warning",
        message: `T3 adapter: ${feature} is off because Devin stopped sending \`${flag}\`. Devin may have changed how it works.`,
      });
    }
    this.done = this.finish();
    return this.done;
  }

  /** A Devin request arrived in a shape the adapter can't read. */
  reportUnreadable(kind: "Revert" | "Stop subagent" | "Rename", method: string): void {
    if (!this.started) return;
    this.offer({
      id: `request:${method}@${this.version}`,
      level: "warning",
      message: `T3 adapter: Devin sent a ${kind} request the adapter couldn't read; Devin may have changed it.`,
    });
    void this.drain().then(() => this.saveState());
  }

  /** The notices waiting for the chat fallback, in the order they were found. */
  pending(): Notice[] {
    // Another Devin window's adapter may have shown some since.
    const shown = new Set(this.readState().shown);
    this.pendingNotices = this.pendingNotices.filter((notice) => !shown.has(notice.id));
    return [...this.pendingNotices];
  }

  /**
   * Takes the pending notices for one chat message, so a second prompt arriving meanwhile doesn't
   * send them too. Hand them to `markSent` once sent, or back to `putBack` if they weren't.
   */
  take(): Notice[] {
    const notices = this.pending();
    this.pendingNotices = [];
    return notices;
  }

  putBack(notices: ReadonlyArray<Notice>): void {
    this.pendingNotices = [...notices, ...this.pendingNotices.filter((pending) => !notices.some((notice) => notice.id === pending.id))];
  }

  /** The chat sent these notices; don't send them again. */
  async markSent(notices: ReadonlyArray<Notice>): Promise<void> {
    for (const notice of notices) {
      this.pendingNotices = this.pendingNotices.filter((pending) => pending.id !== notice.id);
      this.delivered.add(notice.id);
    }
    await this.saveState();
  }

  private async finish(): Promise<void> {
    let missing: string[] | undefined;
    try {
      missing = await this.checkBundle();
    } catch (error) {
      debug(`the Devin bundle check failed: ${messageOf(error)}`);
    }
    if (this.version !== "unknown" && this.version !== DEVIN_VERIFIED_VERSION) {
      const newer = compareVersions(this.version, DEVIN_VERIFIED_VERSION) > 0;
      const tail =
        missing === undefined
          ? ""
          : missing.length === 0
            ? " Its files still have everything the adapter uses."
            : " Some of its files no longer have everything the adapter uses (see the other warning).";
      this.offer({
        id: `version@${this.version}`,
        level: "info",
        message: `T3 adapter: Devin ${newer ? "updated to" : "is running"} ${this.version}. Its Devin features were last checked on ${DEVIN_VERIFIED_VERSION}; if any looks wrong, the adapter may need an update.${tail}`,
      });
    }
    await this.drain();
    await this.saveState();
  }

  /** Reads Devin's bundled client once per version, mtime and size, and warns about what's gone. */
  private async checkBundle(): Promise<string[] | undefined> {
    const appDir = this.appDir === undefined ? findDevinAppFolder() : this.appDir;
    if (appDir === undefined || appDir === null) {
      debug("no Devin app folder found; skipped the bundle check");
      return undefined;
    }
    const file = path.join(appDir, "extensions", "windsurf", "dist", "extension.js");
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      debug(`can't read Devin's bundled client at ${file}: ${messageOf(error)}`);
      return undefined;
    }
    const key = `${this.version}:${stat.mtimeMs}:${stat.size}`;
    let missing: string[];
    if (this.bundle !== undefined && this.bundle.key === key) {
      missing = this.bundle.missing;
    } else {
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        debug(`can't read Devin's bundled client at ${file}: ${messageOf(error)}`);
        return undefined;
      }
      missing = missingBundleNames(text);
      this.bundle = { key, missing };
    }
    if (missing.length > 0) {
      const hash = createHash("sha256").update([...missing].sort().join("\n")).digest("hex").slice(0, 16);
      const features = [...new Set(BUNDLE_NAMES.filter((entry) => missing.includes(entry.name)).map((entry) => entry.feature))];
      this.offer({
        id: `bundle@${this.version}@${hash}`,
        level: "warning",
        message: `T3 adapter: Devin's files no longer have everything the adapter uses, so these may not work: ${features.join("; ")}. Devin may have changed how it works.`,
      });
    }
    return missing;
  }

  /** Logs a notice once and hands it to the extension, or keeps it for the chat. */
  private offer(notice: Notice): void {
    if (this.delivered.has(notice.id) || this.seen.has(notice.id)) return;
    // Another Devin window's adapter may have shown it since this one started.
    if (this.readState().shown.includes(notice.id)) {
      this.delivered.add(notice.id);
      return;
    }
    this.seen.add(notice.id);
    if (notice.level === "warning") warn(notice.message);
    else info(notice.message);
    if (existsSync(this.folder)) this.tasks.push(this.writeNotice(notice));
    else this.pendingNotices.push(notice);
  }

  /** One JSON file per notice, written under a temporary name and linked, as for edit review. */
  private async writeNotice(notice: Notice): Promise<void> {
    const file = path.join(this.folder, `${createHash("sha256").update(notice.id).digest("hex").slice(0, 24)}.json`);
    const entry: NoticeEntry = {
      format: NOTICE_FORMAT,
      id: notice.id,
      level: notice.level,
      message: notice.message,
      at: new Date().toISOString(),
    };
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(entry)}\n`, { flag: "wx" });
      await fs.link(temporary, file).catch((error: NodeJS.ErrnoException) => {
        // Another window writing the same notice is fine: the extension shows the one file.
        if (error.code !== "EEXIST") throw error;
      });
      this.delivered.add(notice.id);
      await this.saveState();
    } catch (error) {
      debug(`can't hand a Devin health notice to the extension: ${messageOf(error)}`);
      this.pendingNotices.push(notice);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async drain(): Promise<void> {
    while (this.tasks.length > 0) await Promise.allSettled(this.tasks.splice(0, this.tasks.length));
  }

  private readState(): { shown: string[]; bundle: CachedBundle | undefined } {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") debug(`can't read ${this.stateFile}: ${messageOf(error)}`);
      return { shown: [], bundle: undefined };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isObject(parsed)) return { shown: [], bundle: undefined };
      const shown = Array.isArray(parsed.shown) ? parsed.shown.filter((id): id is string => typeof id === "string") : [];
      const cached = parsed.bundle;
      const bundle =
        isObject(cached) && typeof cached.key === "string" && Array.isArray(cached.missing) && cached.missing.every((name) => typeof name === "string")
          ? { key: cached.key, missing: cached.missing as string[] }
          : undefined;
      return { shown, bundle };
    } catch (error) {
      debug(`can't read ${this.stateFile}: ${messageOf(error)}`);
      return { shown: [], bundle: undefined };
    }
  }

  /** Serialized and written under a temporary name, so windows racing each other can't corrupt it. */
  private saveState(): Promise<void> {
    const write = async (): Promise<void> => {
      const temporary = `${this.stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
        // Other Devin windows run their own adapter: keep what they've shown and cached too.
        const onDisk = this.readState();
        for (const id of onDisk.shown) this.delivered.add(id);
        const bundle = this.bundle ?? onDisk.bundle;
        const data = `${JSON.stringify({
          version: 1,
          shown: [...this.delivered].sort(),
          ...(bundle === undefined ? {} : { bundle: { key: bundle.key, missing: bundle.missing } }),
        })}\n`;
        await fs.writeFile(temporary, data, { flag: "wx" });
        // rename replaces the file in one step on every platform; on Windows it can fail for a
        // moment while another window reads it, so it is retried rather than deleting the file first.
        for (let attempt = 0; ; attempt += 1) {
          try {
            await fs.rename(temporary, this.stateFile);
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (attempt >= 4 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
            await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          }
        }
      } catch (error) {
        debug(`can't save the Devin health state: ${messageOf(error)}`);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    };
    this.saving = this.saving.then(write);
    return this.saving;
  }
}

/** "3.17.0" against "3.16.16": a plain numeric comparison, good enough for Devin's versions. */
function compareVersions(left: string, right: string): number {
  const parts = (value: string): number[] => value.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
