/**
 * Undoing an agent's file edits by putting back the text each edit replaced, newest first. Unlike
 * T3's checkpoint restore, which rewinds a whole folder, this touches only what the agent changed,
 * so it is safe where other threads or the user also work. A file is changed all or nothing: when
 * any of its edits can't be placed (its text changed since, or appears more than once), the file is
 * left as it is and reported as skipped.
 */

import { promises as fs } from "node:fs";

import type { FileEdit } from "./map.js";

export type UndoOutcome =
  /** `changed` is false when the file already had the text being put back (nothing was written). */
  | { readonly path: string; readonly status: "success"; readonly changed?: boolean }
  | { readonly path: string; readonly status: "skipped"; readonly reason: string }
  | { readonly path: string; readonly status: "failed"; readonly error: string };

/** File access, replaceable in tests. A missing file reads as null. */
export interface UndoFiles {
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export const diskFiles: UndoFiles = {
  async read(path) {
    try {
      return await fs.readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  write: (path, text) => fs.writeFile(path, text, "utf8"),
  async remove(path) {
    await fs.rm(path, { force: true });
  },
};

/** Thrown inside one file's undo when an edit can't be put back; the file is then left alone. */
class Skip extends Error {}

/** Where `needle` occurs in `text`, at line boundaries when `wholeLines`. */
function occurrences(text: string, needle: string, wholeLines: boolean): number[] {
  const found: number[] = [];
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
    if (wholeLines) {
      const end = index + needle.length;
      const startsLine = index === 0 || text[index - 1] === "\n";
      const endsLine = end === text.length || text[end] === "\n" || text[end] === "\r";
      if (!startsLine || !endsLine) continue;
    }
    found.push(index);
  }
  return found;
}

/** Where taking back one edit changes `text`: replace `start`..`end` with `replacement`. */
export interface UndoSpot {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/**
 * Where the agent's change sits in a file's `text`, and what puts back the text it replaced; or why
 * that can't be told safely. Not for edits that created a file (`oldText` null).
 */
export function locateUndo(text: string, edit: FileEdit & { readonly oldText: string }): UndoSpot | { readonly skip: string } {
  // Diffs drop carriage returns; match a Windows file's line endings.
  const crlf = text.includes("\r\n");
  const lines = (value: string) => (crlf && !value.includes("\r") ? value.replace(/\n/g, "\r\n") : value);
  const newText = lines(edit.newText);
  const oldText = lines(edit.oldText);
  if (newText === oldText) return { start: 0, end: 0, replacement: "" };
  if (newText === "") return { skip: "the agent only removed text there, and where it was can't be told" };
  const found = occurrences(text, newText, edit.wholeLines);
  if (found.length === 0) return { skip: "the agent's change was edited since" };
  if (found.length > 1) return { skip: "the agent's change appears more than once, so which to undo can't be told" };
  const at = found[0]!;
  let start = at;
  let end = at + newText.length;
  if (edit.wholeLines && oldText === "") {
    // Lines the agent only added: take their line ending with them, or the one before at the end of the file.
    const ending = /^\r?\n/.exec(text.slice(end));
    if (ending !== null) end += ending[0].length;
    else if (at > 0) start -= text.slice(0, at).endsWith("\r\n") ? 2 : 1;
  }
  return { start, end, replacement: oldText };
}

/** Whether a file the agent created still holds just what it wrote, so deleting it loses nothing else. */
export function createdUnchanged(text: string, edit: FileEdit): boolean {
  const crlf = text.includes("\r\n");
  return text === edit.newText || (crlf && !edit.newText.includes("\r") && text === edit.newText.replace(/\n/g, "\r\n"));
}

/** The text with one edit taken back, or Skip when that can't be done safely. */
function undoOne(text: string | null, edit: FileEdit): string | null {
  if (edit.oldText === null) {
    // A file the agent created: delete it, unless someone changed it since.
    if (text === null) return null;
    if (createdUnchanged(text, edit)) return null;
    throw new Skip("the file the agent created was changed since");
  }
  if (text === null) throw new Skip("the file no longer exists");
  const spot = locateUndo(text, { ...edit, oldText: edit.oldText });
  if ("skip" in spot) throw new Skip(spot.skip);
  return text.slice(0, spot.start) + spot.replacement + text.slice(spot.end);
}

/**
 * Takes back `edits` (in the order the agent made them), one outcome per file in the order files
 * were first edited. With `dryRun`, works out the outcomes without writing anything.
 */
export async function undoEdits(edits: ReadonlyArray<FileEdit>, options: { dryRun?: boolean; files?: UndoFiles } = {}): Promise<UndoOutcome[]> {
  const files = options.files ?? diskFiles;
  const byFile = new Map<string, FileEdit[]>();
  for (const edit of edits) {
    const list = byFile.get(edit.path) ?? [];
    list.push(edit);
    byFile.set(edit.path, list);
  }
  const outcomes: UndoOutcome[] = [];
  for (const [path, fileEdits] of byFile) {
    let original: string | null;
    try {
      original = await files.read(path);
    } catch (error) {
      outcomes.push({ path, status: "failed", error: (error as Error).message });
      continue;
    }
    let text = original;
    try {
      for (const edit of [...fileEdits].reverse()) text = undoOne(text, edit);
    } catch (error) {
      if (!(error instanceof Skip)) throw error;
      outcomes.push({ path, status: "skipped", reason: error.message });
      continue;
    }
    if (!options.dryRun && text !== original) {
      try {
        if (text === null) await files.remove(path);
        else await files.write(path, text);
      } catch (error) {
        outcomes.push({ path, status: "failed", error: (error as Error).message });
        continue;
      }
    }
    outcomes.push({ path, status: "success", changed: text !== original });
  }
  return outcomes;
}

/** One file's part of one T3 edit item, as `/undo-edits` records what it undid. */
export function undoKey(itemId: string, filePath: string): string {
  return `${itemId}\n${filePath}`;
}

/** Edit items every one of whose files was put back. */
export function fullyUndone(keys: ReadonlyArray<{ key: string; path: string }>, outcomes: ReadonlyArray<UndoOutcome>): string[] {
  const succeeded = new Set(outcomes.filter((outcome) => outcome.status === "success").map((outcome) => outcome.path));
  const byItem = new Map<string, boolean>();
  for (const { key, path: filePath } of keys) {
    const itemId = key.slice(0, key.lastIndexOf("\n"));
    byItem.set(itemId, (byItem.get(itemId) ?? true) && succeeded.has(filePath));
  }
  return [...byItem].filter(([, done]) => done).map(([itemId]) => itemId);
}

/** Why an undo left a file alone, or failed on it. */
export function outcomeReason(outcome: UndoOutcome): string {
  return outcome.status === "skipped" ? outcome.reason : outcome.status === "failed" ? outcome.error : "";
}
