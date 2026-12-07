/**
 * The extension's pure half: reading the adapter's review entries and working out what can be done
 * with each one against a file's current text. No `vscode` here, so it can be unit tested.
 */

import path from "node:path";

import { REVIEW_FORMAT, type ReviewEntry } from "../../src/devin/review.js";
import { createdUnchanged, locateUndo } from "../../src/t3/undo.js";

/** One entry file: where it is on disk (its id), and what it says. */
export interface ReviewItem {
  readonly file: string;
  readonly entry: ReviewEntry;
}

export type EntryState =
  | { readonly kind: "pending"; readonly start: number; readonly end: number; readonly replacement: string }
  | { readonly kind: "created" }
  | { readonly kind: "stale"; readonly reason: string }
  | { readonly kind: "noop" };

/** Entries the adapter left behind (e.g. the editor was closed) are dropped after this long. */
export const ENTRY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The entry in `text`, or null when it is not JSON or not a format this extension understands. */
export function parseEntry(file: string, text: string): ReviewItem | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value["format"] !== REVIEW_FORMAT) return null;
  if (!nonEmptyString(value["threadId"]) || !nonEmptyString(value["itemId"])) return null;
  const index = value["index"];
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return null;
  if (!nonEmptyString(value["path"]) || !path.isAbsolute(value["path"])) return null;
  const oldText = value["oldText"];
  if (oldText !== null && typeof oldText !== "string") return null;
  if (typeof value["newText"] !== "string") return null;
  if (typeof value["wholeLines"] !== "boolean") return null;
  const at = value["at"];
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  const turn = value["turn"];
  if (turn !== undefined && typeof turn !== "string") return null;
  const ordinal = value["ordinal"];
  if (ordinal !== undefined && typeof ordinal !== "number") return null;
  return {
    file,
    entry: {
      format: REVIEW_FORMAT,
      threadId: value["threadId"],
      itemId: value["itemId"],
      index,
      path: value["path"],
      oldText,
      newText: value["newText"],
      wholeLines: value["wholeLines"],
      ...(turn === undefined ? {} : { turn }),
      at,
      ...(ordinal === undefined ? {} : { ordinal }),
    },
  };
}

/** Whether the entry is older than the extension keeps. */
export function isExpired(item: ReviewItem, now: Date = new Date()): boolean {
  return Date.parse(item.entry.at) < now.getTime() - ENTRY_MAX_AGE_MS;
}

/**
 * What can be done with `entry` against the text `text` of its file (null when the file is missing).
 * `text` should be the editor's text when the file is open, so unsaved typing counts.
 */
export function entryState(entry: ReviewEntry, text: string | null): EntryState {
  if (entry.oldText === null) {
    if (text === null) return { kind: "stale", reason: "the file was deleted" };
    if (createdUnchanged(text, entry)) return { kind: "created" };
    return { kind: "stale", reason: "the file the agent created was changed since" };
  }
  if (text === null) return { kind: "stale", reason: "the file no longer exists" };
  const spot = locateUndo(text, { path: entry.path, oldText: entry.oldText, newText: entry.newText, wholeLines: entry.wholeLines });
  if ("skip" in spot) return { kind: "stale", reason: spot.skip };
  if (spot.start === spot.end && spot.replacement === "") return { kind: "noop" };
  return { kind: "pending", start: spot.start, end: spot.end, replacement: spot.replacement };
}

/**
 * Newest first: the order edits are taken back in, so later ones don't invalidate earlier ones.
 * Each edit gets an effective time: the latest time among its thread's edits up to it in T3's own
 * order, so a thread's order always holds while edits from different threads still interleave by
 * time. Every step compares fixed keys, so the order is consistent.
 */
export function sortNewestFirst<T extends ReviewEntry | ReviewItem>(values: readonly T[]): T[] {
  const entryOf = (value: T): ReviewEntry => ("entry" in value ? value.entry : value);
  const timeOf = (entry: ReviewEntry): number => {
    const time = Date.parse(entry.at);
    return Number.isNaN(time) ? 0 : time;
  };
  const effective = new Map<ReviewEntry, number>();
  const byThread = new Map<string, ReviewEntry[]>();
  for (const value of values) {
    const entry = entryOf(value);
    // Without T3's order (entries from an older adapter), an edit keeps its own time.
    if (entry.ordinal === undefined) {
      effective.set(entry, timeOf(entry));
      continue;
    }
    const list = byThread.get(entry.threadId) ?? [];
    list.push(entry);
    byThread.set(entry.threadId, list);
  }
  for (const list of byThread.values()) {
    const ordered = [...list].sort((left, right) => left.ordinal! - right.ordinal!);
    let latest = -Infinity;
    let index = 0;
    while (index < ordered.length) {
      // Edits sharing an ordinal (one item's edits) get the same time.
      const ordinal = ordered[index]!.ordinal;
      let end = index;
      while (end < ordered.length && ordered[end]!.ordinal === ordinal) {
        latest = Math.max(latest, timeOf(ordered[end]!));
        end += 1;
      }
      for (let i = index; i < end; i += 1) effective.set(ordered[i]!, latest);
      index = end;
    }
  }
  const keys = (entry: ReviewEntry): readonly (number | string)[] => [
    -(effective.get(entry) ?? 0),
    entry.threadId,
    -(entry.ordinal ?? -1),
    -timeOf(entry),
    entry.itemId,
    -entry.index,
  ];
  return [...values].sort((a, b) => {
    const left = keys(entryOf(a));
    const right = keys(entryOf(b));
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] === right[i]) continue;
      return left[i]! < right[i]! ? -1 : 1;
    }
    return 0;
  });
}

/** The 0-based lines a pending change covers, ignoring a trailing line ending. */
export function pendingLines(text: string, start: number, end: number): { readonly startLine: number; readonly endLine: number } {
  let stop = end;
  if (stop > start && text[stop - 1] === "\n") {
    stop -= 1;
    if (stop > start && text[stop - 1] === "\r") stop -= 1;
  }
  return { startLine: lineAt(text, start), endLine: lineAt(text, Math.max(start, stop)) };
}

function lineAt(text: string, offset: number): number {
  let line = 0;
  const stop = Math.min(offset, text.length);
  for (let index = 0; index < stop; index += 1) if (text[index] === "\n") line += 1;
  return line;
}

function splitLines(value: string): string[] {
  return value === "" ? [] : value.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * The 0-based lines of a pending change that differ from what they replaced, leaving out the
 * unchanged lines a diff carries around a change. When the agent only removed lines, `removedAt`
 * is the line that now follows them.
 */
export function changedLines(
  entry: ReviewEntry,
  text: string,
  start: number,
  end: number,
): { readonly startLine: number; readonly endLine: number } | { readonly removedAt: number } {
  let base = pendingLines(text, start, end).startLine;
  // Lines only added at the end of a file: the change starts at the line ending before them.
  if (entry.oldText === "") {
    const covered = text.slice(start, end).replace(/\r/g, "");
    if (covered.startsWith("\n") && covered.slice(1) === entry.newText.replace(/\r/g, "")) base += 1;
  }
  if (!entry.wholeLines) {
    const lines = pendingLines(text, start, end);
    return { startLine: lines.startLine, endLine: lines.endLine };
  }
  const { newLines, prefix, suffix } = sharedLines(entry);
  const changed = newLines.length - prefix - suffix;
  if (changed <= 0) return { removedAt: base + prefix };
  return { startLine: base + prefix, endLine: base + prefix + changed - 1 };
}

/** How many leading and trailing lines an edit left as they were (a diff's context). */
function sharedLines(entry: ReviewEntry): { newLines: string[]; oldLines: string[]; prefix: number; suffix: number } {
  const newLines = splitLines(entry.newText);
  const oldLines = splitLines(entry.oldText ?? "");
  const shorter = Math.min(newLines.length, oldLines.length);
  let prefix = 0;
  while (prefix < shorter && newLines[prefix] === oldLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shorter - prefix && newLines[newLines.length - 1 - suffix] === oldLines[oldLines.length - 1 - suffix]) suffix += 1;
  return { newLines, oldLines, prefix, suffix };
}

/** The text the agent's change replaced, without a diff's unchanged lines; "" when it only added. */
export function replacedText(entry: ReviewEntry): string {
  if (entry.oldText === null) return "";
  if (!entry.wholeLines) return entry.oldText;
  const { oldLines, prefix, suffix } = sharedLines(entry);
  return oldLines.slice(prefix, oldLines.length - suffix).join("\n");
}
