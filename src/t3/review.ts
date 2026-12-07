/**
 * Hands T3's file edits to the T3 Code Edit Review extension, which shows Keep / Reject on each one
 * in Devin Desktop (or any VS Code-based editor). Each edit is a small JSON file in a shared folder:
 * the adapter only adds and withdraws files, the extension deletes one when the user keeps or
 * rejects that edit. Nothing is written unless the extension created the folder, so editors without
 * it never collect files.
 */

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEdit } from "./map.js";

/** Bumped when an entry's shape changes in a way older extensions can't read. */
export const REVIEW_FORMAT = 1;

export interface ReviewEntry {
  readonly format: typeof REVIEW_FORMAT;
  readonly threadId: string;
  readonly itemId: string;
  /** The edit's place among its item's edits (an item's diff can have several hunks or files). */
  readonly index: number;
  readonly path: string;
  /** null when the edit created the file. */
  readonly oldText: string | null;
  readonly newText: string;
  readonly wholeLines: boolean;
  /** The user's message the turn answered, shortened, to label the edit. */
  readonly turn?: string;
  /** When the edit was made (T3's time, else when the adapter saw it), ISO 8601. */
  readonly at: string;
  /** T3's order of the item within its thread; orders a thread's edits more surely than `at`. */
  readonly ordinal?: number;
}

/** The adapter's config folder: `$XDG_CONFIG_HOME/t3-acp-adapter` or `~/.config/t3-acp-adapter`. */
export function configFolder(base?: string): string {
  const configHome = base ?? (process.env.XDG_CONFIG_HOME !== undefined && process.env.XDG_CONFIG_HOME.length > 0 ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config"));
  return path.join(configHome, "t3-acp-adapter");
}

export function reviewFolder(): string {
  return path.join(configFolder(), "edit-review");
}

/** One item's entries share this prefix, so they can be withdrawn together. */
function itemPrefix(threadId: string, itemId: string): string {
  return createHash("sha256").update(`${threadId}\n${itemId}`).digest("hex").slice(0, 24);
}

function entryFile(folder: string, threadId: string, itemId: string, index: number): string {
  return path.join(folder, `${itemPrefix(threadId, itemId)}-${index}.json`);
}

async function folderExists(folder: string): Promise<boolean> {
  try {
    return (await fs.stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Offers one finished T3 edit item for review. Does nothing when the extension isn't installed. An
 * entry already there (another window showing the same thread) is left as it is.
 */
export async function offerEdits(
  threadId: string,
  itemId: string,
  edits: ReadonlyArray<FileEdit>,
  options: { turn?: string; folder?: string; now?: Date; at?: string; ordinal?: number } = {},
): Promise<void> {
  const folder = options.folder ?? reviewFolder();
  if (edits.length === 0 || !(await folderExists(folder))) return;
  const at = options.at ?? (options.now ?? new Date()).toISOString();
  for (const [index, edit] of edits.entries()) {
    const entry: ReviewEntry = {
      format: REVIEW_FORMAT,
      threadId,
      itemId,
      index,
      path: edit.path,
      oldText: edit.oldText,
      newText: edit.newText,
      wholeLines: edit.wholeLines,
      ...(options.turn === undefined ? {} : { turn: options.turn }),
      at,
      ...(options.ordinal === undefined ? {} : { ordinal: options.ordinal }),
    };
    const file = entryFile(folder, threadId, itemId, index);
    // Written under a temporary name and renamed, so the extension never reads half a file.
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(entry)}\n`, { flag: "wx" });
      await fs.link(temporary, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}

/** Withdraws the entries of items whose edits were taken back another way (Revert, /undo-edits). */
export async function withdrawEdits(threadId: string, itemIds: Iterable<string>, options: { folder?: string } = {}): Promise<void> {
  const folder = options.folder ?? reviewFolder();
  if (!(await folderExists(folder))) return;
  const prefixes = new Set([...itemIds].map((itemId) => `${itemPrefix(threadId, itemId)}-`));
  if (prefixes.size === 0) return;
  for (const name of await fs.readdir(folder)) {
    if (!name.endsWith(".json")) continue;
    if ([...prefixes].some((prefix) => name.startsWith(prefix))) await fs.rm(path.join(folder, name), { force: true });
  }
}
