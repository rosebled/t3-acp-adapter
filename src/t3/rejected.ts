/**
 * Tells T3 which of its file edits the user took back outside T3 (Reject in Lathe or the T3 Code
 * for Devin extension, or /undo-edits), so the agent doesn't build on code that is gone. Each taken-back edit
 * is a small JSON note in a shared folder; the adapter attaches a thread's notes to the user's next
 * message as T3 `review-comment` context records, which T3 hands the agent with that message, and
 * then deletes them.
 */

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Bumped when a note's shape changes in a way older adapters can't read. */
export const REJECTED_FORMAT = 1;

export interface RejectedNote {
  readonly format: typeof REJECTED_FORMAT;
  readonly threadId: string;
  readonly path: string;
  /** null when the edit created the file (rejecting it deleted the file). */
  readonly oldText: string | null;
  readonly newText: string;
  /** How it was taken back, or "restored" when the user undid a Reject T3 was already told about. */
  readonly source: "reject" | "undo-edits" | "restored";
  /** 0-based first line of the agent's change, when known. */
  readonly line?: number;
  /** When it was taken back, ISO 8601. */
  readonly at: string;
}

export function rejectedFolder(): string {
  const configHome = process.env.XDG_CONFIG_HOME;
  const base = configHome !== undefined && configHome.length > 0 ? configHome : path.join(os.homedir(), ".config");
  return path.join(base, "t3-acp-adapter", "rejected");
}

/** A thread's notes share this prefix, so its notes can be found without reading every file. */
function threadPrefix(threadId: string): string {
  return createHash("sha256").update(threadId).digest("hex").slice(0, 24);
}

/** Records taken-back edits for the thread's next message. Creates the folder if needed. */
export async function recordRejected(
  notes: ReadonlyArray<Omit<RejectedNote, "format" | "at">>,
  options: { folder?: string; now?: Date } = {},
): Promise<void> {
  if (notes.length === 0) return;
  const folder = options.folder ?? rejectedFolder();
  await fs.mkdir(folder, { recursive: true });
  const at = (options.now ?? new Date()).toISOString();
  for (const note of notes) {
    const full: RejectedNote = { ...note, format: REJECTED_FORMAT, at };
    const name = `${threadPrefix(note.threadId)}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.json`;
    const file = path.join(folder, name);
    // Written aside and renamed in, so a reader never sees half a note.
    const temporary = path.join(folder, `.${name}.tmp`);
    try {
      await fs.writeFile(temporary, JSON.stringify(full), { encoding: "utf8", flag: "wx" });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}

/**
 * Takes back notes of rejected edits the user put back (by undoing the Reject) before T3 was told,
 * and returns the edits whose notes were already sent or being sent, which T3 needs to hear about.
 */
export async function withdrawRejected<Edit extends { path: string; oldText: string | null; newText: string }>(
  threadId: string,
  edits: ReadonlyArray<Edit>,
  options: { folder?: string } = {},
): Promise<Edit[]> {
  const folder = options.folder ?? rejectedFolder();
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch {
    names = [];
  }
  const prefix = `${threadPrefix(threadId)}-`;
  // Newest first, so undoing a Reject takes back the note that Reject wrote.
  const candidates = names.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).sort().reverse();
  const unsent: Edit[] = [];
  for (const edit of edits) {
    let withdrawn = false;
    for (const name of candidates) {
      const file = path.join(folder, name);
      let note: ReturnType<typeof parseNote>;
      try {
        note = parseNote(await fs.readFile(file, "utf8"));
      } catch {
        continue;
      }
      if (
        typeof note === "string" ||
        note.threadId !== threadId ||
        note.source !== "reject" ||
        note.path !== edit.path ||
        note.oldText !== edit.oldText ||
        note.newText !== edit.newText
      ) {
        continue;
      }
      try {
        await fs.rm(file);
      } catch {
        continue; // claimed for sending meanwhile
      }
      candidates.splice(candidates.indexOf(name), 1);
      withdrawn = true;
      break;
    }
    if (!withdrawn) unsent.push(edit);
  }
  return unsent;
}

/** "invalid" for a file that isn't a note at all; "other" for one this adapter can't read (a newer format). */
function parseNote(text: string): RejectedNote | "invalid" | "other" {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (typeof value !== "object" || value === null) return "invalid";
  const note = value as Record<string, unknown>;
  if (typeof note.format === "number" && note.format > REJECTED_FORMAT) return "other";
  if (note.format !== REJECTED_FORMAT) return "invalid";
  if (typeof note.threadId !== "string" || note.threadId.length === 0) return "invalid";
  if (typeof note.path !== "string" || note.path.length === 0 || typeof note.newText !== "string") return "invalid";
  if (note.oldText !== null && typeof note.oldText !== "string") return "invalid";
  if (note.source !== "reject" && note.source !== "undo-edits" && note.source !== "restored") return "invalid";
  if (typeof note.at !== "string") return "invalid";
  if (note.line !== undefined && (typeof note.line !== "number" || !Number.isInteger(note.line) || note.line < 0)) return "invalid";
  return note as unknown as RejectedNote;
}

const SENDING = ".sending-";
/** A claimed note older than this was left by an adapter that stopped mid-send; it's sent again. */
const STALE_CLAIM_MS = 60 * 60 * 1000;

export interface ClaimedRejected {
  /** The thread's notes, oldest first. */
  readonly notes: RejectedNote[];
  /** The notes reached T3: delete them. */
  commit(): Promise<void>;
  /** They didn't (the send failed, or a queued message was cancelled): put them back for the next one. */
  release(): Promise<void>;
}

/**
 * Takes a thread's pending notes for one message. Each note is renamed while it is being sent, so
 * another window sending to the same thread at the same moment doesn't send it too.
 */
export async function claimRejected(threadId: string, options: { folder?: string; now?: Date } = {}): Promise<ClaimedRejected> {
  const folder = options.folder ?? rejectedFolder();
  const now = options.now ?? new Date();
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch {
    return { notes: [], commit: async () => {}, release: async () => {} };
  }
  const prefix = `${threadPrefix(threadId)}-`;
  const claimed: Array<{ file: string; original: string }> = [];
  for (const name of names.filter((candidate) => candidate.startsWith(prefix)).sort()) {
    const sending = name.indexOf(SENDING);
    if (sending === -1 && !name.endsWith(".json")) continue;
    const from = path.join(folder, name);
    if (sending !== -1) {
      try {
        if (now.getTime() - (await fs.stat(from)).mtimeMs < STALE_CLAIM_MS) continue;
      } catch {
        continue;
      }
    }
    const original = sending === -1 ? name : name.slice(0, sending);
    const to = path.join(folder, `${original}${SENDING}${process.pid}-${randomBytes(4).toString("hex")}`);
    try {
      await fs.rename(from, to);
      await fs.utimes(to, now, now);
    } catch {
      continue; // another window took it first
    }
    claimed.push({ file: to, original: path.join(folder, original) });
  }
  const found: Array<{ note: RejectedNote; file: string }> = [];
  const done: string[] = [];
  const kept: Array<{ file: string; original: string }> = [];
  for (const entry of claimed) {
    let text: string | undefined;
    try {
      text = await fs.readFile(entry.file, "utf8");
    } catch {
      continue;
    }
    const parsed = parseNote(text);
    if (parsed === "invalid") done.push(entry.file); // unreadable: dropped, so it doesn't linger
    else if (parsed === "other" || parsed.threadId !== threadId) kept.push(entry); // a newer format, or another thread
    else {
      found.push({ note: parsed, file: entry.file });
      done.push(entry.file);
    }
  }
  const restore = async (entries: ReadonlyArray<{ file: string; original: string }>) => {
    await Promise.all(entries.map((entry) => fs.rename(entry.file, entry.original).catch(() => undefined)));
  };
  await restore(kept);
  found.sort((left, right) => left.note.at.localeCompare(right.note.at) || left.file.localeCompare(right.file));
  // A Reject the user undid while its note waited to be sent (say, with a queued message that was
  // cancelled) cancels out: T3 hears of neither.
  for (let index = found.length - 1; index >= 0; index -= 1) {
    const restored = found[index]?.note;
    if (restored?.source !== "restored") continue;
    const rejected = found.findIndex(
      (entry, before) =>
        before < index &&
        entry.note.source === "reject" &&
        entry.note.path === restored.path &&
        entry.note.oldText === restored.oldText &&
        entry.note.newText === restored.newText,
    );
    if (rejected === -1) continue;
    found.splice(index, 1);
    found.splice(rejected, 1);
    index -= 1;
  }
  const sent = claimed.filter((entry) => done.includes(entry.file));
  let settled = false;
  return {
    notes: found.map((entry) => entry.note),
    async commit() {
      if (settled) return;
      settled = true;
      await Promise.all(sent.map((entry) => fs.rm(entry.file, { force: true }).catch(() => undefined)));
    },
    async release() {
      if (settled) return;
      settled = true;
      await restore(sent);
    },
  };
}

/** T3 limits a message's context to 200 records; keep room for the editor's own. */
const MAX_RECORDS = 150;
const MAX_TEXT = 16_000;
const MAX_DIFF = 32_000;

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 20)}\n… (shortened)`;
}

/** Shortens a one-line value (a label or path) without adding a line break. */
function clipLine(text: string, limit: number): string {
  return text.length <= limit ? text : `…${text.slice(text.length - limit + 1)}`;
}

/** The changed lines only, as a small diff: unchanged lines at either end are left out. */
export function rejectedDiff(oldText: string | null, newText: string): string {
  // A final line ending isn't a line of its own.
  const split = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const before = oldText === null ? [] : split(oldText);
  const after = split(newText);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const removed = before.slice(head, before.length - tail).map((line) => `-${line}`);
  const added = after.slice(head, after.length - tail).map((line) => `+${line}`);
  return [...removed, ...added].join("\n");
}

function comment(note: RejectedNote): string {
  if (note.source === "restored") {
    return note.oldText === null
      ? "The user undid their rejection of this file you created, so it exists again with your text."
      : "The user undid their rejection of this change of yours, so the file has your text again.";
  }
  if (note.oldText === null) {
    return note.source === "reject"
      ? "The user rejected this file you created, so it was deleted. Don't assume it exists."
      : "The user undid this file you created with /undo-edits, so it was deleted. Don't assume it exists.";
  }
  return note.source === "reject"
    ? "The user rejected this change of yours in their editor, so the file has the earlier text again. Don't assume your change is there."
    : "The user undid this change of yours with /undo-edits, so the file has the earlier text again. Don't assume your change is there.";
}

/**
 * T3 message context telling the agent which of its edits were taken back. `display` turns a file's
 * path into the one to show (relative to the project when inside it).
 */
export function rejectedContext(
  notes: ReadonlyArray<RejectedNote>,
  display: (filePath: string) => string,
): { version: 1; records: Array<Record<string, unknown>> } | undefined {
  if (notes.length === 0) return undefined;
  const nonce = randomBytes(4).toString("hex");
  const records = notes.slice(-MAX_RECORDS).map((note, index) => {
    const shown = display(note.path);
    const line = note.line;
    return {
      version: 1,
      contextId: `rejected-${nonce}-${index}`,
      label: `${note.source === "restored" ? "Restored" : note.oldText === null ? "Deleted" : "Rejected"}: ${clipLine(shown, 180)}`,
      kind: "review-comment",
      sectionId: "rejected-edits",
      sectionTitle: "Edits the user took back",
      filePath: clipLine(shown, 2048),
      startIndex: line ?? 0,
      endIndex: line ?? 0,
      rangeLabel: note.oldText === null ? "whole file" : line === undefined ? "your change" : `line ${line + 1}`,
      text: clip(comment(note), MAX_TEXT),
      diff: clip(rejectedDiff(note.oldText, note.newText), MAX_DIFF),
    };
  });
  return { version: 1, records };
}
