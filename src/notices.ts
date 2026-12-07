/**
 * One-off notices the adapter shows the user: a pop-up through the companion extension when it is
 * installed, or a short notice at the start of the next prompt in the chat.
 *
 * The companion extension watches the notices folder; the adapter only writes there once the
 * extension has created it. Without it, notices wait in the chat queue. Each notice id is offered
 * once, across adapter processes, with the shown ids kept in `<config>/t3-acp-adapter/notices.json`.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";

import { debug, info, warn } from "./log.js";
import { configFolder } from "./t3/review.js";

/** Bumped when a notice's shape changes in a way older extensions can't read. */
export const NOTICE_FORMAT = 1;

/** What the companion extension can offer to do about a notice. */
export interface NoticeAction {
  readonly kind: "update";
  /** The adapter's checkout, absolute. */
  readonly repo: string;
  /** `process.execPath`, so the extension can put the same Node install on `PATH`. */
  readonly nodePath: string;
  /** Whether the update touches the companion extension itself. */
  readonly extensionChanged: boolean;
  /** Whether the extension can apply it here (clean tree, no local commits). */
  readonly canApply: boolean;
}

export interface Notice {
  readonly id: string;
  readonly level: "warning" | "info";
  /** Shown as the pop-up, and in the chat when `chatMessage` is absent. */
  readonly message: string;
  /** What the chat says instead of `message`, when the chat needs more than the pop-up. */
  readonly chatMessage?: string;
  readonly action?: NoticeAction;
}

/** What the companion extension shows: one file per notice, in the notices folder. */
export interface NoticeEntry {
  readonly format: typeof NOTICE_FORMAT;
  readonly id: string;
  readonly level: Notice["level"];
  readonly message: string;
  /** When the notice was made, ISO 8601. */
  readonly at: string;
  /** Present when the extension can act on the notice; older extensions ignore it. */
  readonly action?: NoticeAction;
}

/** The folder the companion extension watches; the adapter only writes there once it exists. */
export function noticesFolder(): string {
  return path.join(configFolder(), "notices");
}

export interface NoticeBoardOptions {
  /** The base config folder (like `XDG_CONFIG_HOME`); defaults to the real one. */
  readonly configDir?: string;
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
 * One adapter process's notices. The adapter makes one board per process and shares it, so every
 * notice's shown state is kept in one place.
 */
export class NoticeBoard {
  /** The adapter's config folder (`<config>/t3-acp-adapter`). */
  readonly configFolder: string;
  private readonly stateFile: string;
  /** Where older adapters kept the shown ids; read too, so an upgrade repeats nothing. */
  private readonly legacyStateFile: string;
  private readonly folder: string;
  /** Notice ids already shown (or written for the extension), persisted in the state file. */
  private delivered = new Set<string>();
  /** Notice ids handled in this process, so one problem is offered once even before it is saved. */
  private seen = new Set<string>();
  private pendingNotices: Notice[] = [];
  private tasks: Array<Promise<void>> = [];
  private saving: Promise<void> = Promise.resolve();

  constructor(options: NoticeBoardOptions = {}) {
    this.configFolder = configFolder(options.configDir);
    this.stateFile = path.join(this.configFolder, "notices.json");
    this.legacyStateFile = path.join(this.configFolder, "devin-health.json");
    this.folder = path.join(this.configFolder, "notices");
    this.delivered = new Set(this.readShownIds());
  }

  /** The notices waiting for the chat fallback, in the order they were found. */
  pending(): Notice[] {
    // Another window's adapter may have shown some since.
    const shown = new Set(this.readShownIds());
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

  /** Offers a notice: logs it once and hands it to the extension, or keeps it for the chat. */
  offer(notice: Notice): void {
    if (this.delivered.has(notice.id) || this.seen.has(notice.id)) return;
    // Another window's adapter may have shown it since this one started.
    if (this.readShownIds().includes(notice.id)) {
      this.delivered.add(notice.id);
      return;
    }
    this.seen.add(notice.id);
    if (notice.level === "warning") warn(notice.message);
    else info(notice.message);
    if (existsSync(this.folder)) this.tasks.push(this.writeNotice(notice));
    else this.pendingNotices.push(notice);
  }

  /** Waits for the notice files being written, so a caller can read the folder afterwards. */
  async drain(): Promise<void> {
    while (this.tasks.length > 0) await Promise.allSettled(this.tasks.splice(0, this.tasks.length));
  }

  /** Every notice id recorded, for callers that keep their own older state file. */
  knownIds(): string[] {
    return [...new Set([...this.delivered, ...this.readShownIds()])].sort();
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
      ...(notice.action === undefined ? {} : { action: notice.action }),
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
      debug(`can't hand a notice to the extension: ${messageOf(error)}`);
      this.pendingNotices.push(notice);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /** The shown ids in the state file and the one older adapters used. */
  private readShownIds(): string[] {
    const ids = new Set<string>();
    for (const file of [this.stateFile, this.legacyStateFile]) {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") debug(`can't read ${file}: ${messageOf(error)}`);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isObject(parsed) || !Array.isArray(parsed.shown)) continue;
        for (const id of parsed.shown) if (typeof id === "string") ids.add(id);
      } catch (error) {
        debug(`can't read ${file}: ${messageOf(error)}`);
      }
    }
    return [...ids];
  }

  /** Serialized and written under a temporary name, so windows racing each other can't corrupt it. */
  private saveState(): Promise<void> {
    const write = async (): Promise<void> => {
      const temporary = `${this.stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
        // Other windows run their own adapter: keep what they've shown too.
        for (const id of this.readShownIds()) this.delivered.add(id);
        const data = `${JSON.stringify({ version: 1, shown: [...this.delivered].sort() })}\n`;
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
        debug(`can't save the shown notices: ${messageOf(error)}`);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    };
    this.saving = this.saving.then(write);
    return this.saving;
  }
}
