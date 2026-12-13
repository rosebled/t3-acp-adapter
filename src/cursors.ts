/**
 * ACP session cursors for one editor session: the positions in the chat the editor can fork or
 * rewind at (ACP's unstable session cursors, `session/fork` and `session/rewind`).
 *
 * Each cursor sits after one settled T3 run, so a fork copies the thread through that run and a
 * rewind removes every run after it. One more, the start cursor, sits before the first message and
 * can only rewind. Cursor ids are `t3:<runId>` (or `t3:start`), with a `:<n>` suffix when the same
 * position is announced again after a rewind invalidated the earlier id. Since an id names its run,
 * one the editor kept from an earlier adapter process still works while that run is in the thread.
 */

import type * as acpUnstable from "@agentclientprotocol/sdk/unstable";

/** The entity a cursor is anchored to, without the side. */
export type AnchorEntity =
  | { readonly type: "user_message" | "agent_message" | "agent_thought"; readonly messageId: string }
  | { readonly type: "tool_call"; readonly toolCallId: string };

export interface CursorEntry {
  readonly id: string;
  /** The run the cursor sits after; undefined for the start cursor, before the first message. */
  readonly runId: string | undefined;
  /** The run's user message, to tell a continuation run (same message) from a new one. */
  readonly userMessageId: string | undefined;
  readonly anchor: acpUnstable.CursorAnchor;
  /**
   * Whether the anchored entity came from the run itself (or, for `before` anchors, from after it), so
   * a rewind that removes the run also removes the entity, and with it the cursor. Otherwise the
   * cursor outlives its run's removal and is cleared with a `cursor_update`.
   */
  readonly anchorOwned: boolean;
  fork: boolean;
  rewind: boolean;
}

const PREFIX = "t3:";
const START = "start";

export function anchorAt(entity: AnchorEntity, position: "before" | "after"): acpUnstable.CursorAnchor {
  return { ...entity, position } as acpUnstable.CursorAnchor;
}

/** The run a cursor id names (`undefined` for the start), or null when it isn't one of ours. */
export function parseCursorId(cursorId: string): { runId: string | undefined } | null {
  if (!cursorId.startsWith(PREFIX)) return null;
  let rest = cursorId.slice(PREFIX.length);
  const suffix = /:(\d+)$/.exec(rest);
  if (suffix !== null) rest = rest.slice(0, suffix.index);
  if (rest === "") return null;
  return { runId: rest === START ? undefined : rest };
}

export class SessionCursors {
  /** The newest entity sent to the editor, which a cursor after it can be anchored to. */
  lastEntity: AnchorEntity | undefined;
  /** Entities sent since the last cursor was announced. */
  private entitiesSinceCursor = 0;
  private readonly entries = new Map<string, CursorEntry>();
  /** The current cursor id for each position (run id, or "" for the start). */
  private readonly current = new Map<string, string>();
  /** Ids a rewind invalidated, refused from then on. */
  private readonly invalid = new Set<string>();
  /** How many ids each position has had, for the next id's suffix. */
  private readonly issued = new Map<string, number>();

  /** Notes an update going to the editor; messages and tool calls become the newest entity. */
  noteUpdate(update: { sessionUpdate: string; messageId?: unknown; toolCallId?: unknown }): void {
    let entity: AnchorEntity | undefined;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (typeof update.messageId !== "string") return;
        const type = update.sessionUpdate === "user_message_chunk" ? "user_message" : update.sessionUpdate === "agent_message_chunk" ? "agent_message" : "agent_thought";
        entity = { type, messageId: update.messageId };
        break;
      }
      case "tool_call":
        // The card for a prompt waiting behind a run belongs to that prompt, not to the run's end.
        if (typeof update.toolCallId !== "string" || update.toolCallId.startsWith("queued:")) return;
        entity = { type: "tool_call", toolCallId: update.toolCallId };
        break;
      default:
        return;
    }
    if (!sameEntity(entity, this.lastEntity)) this.entitiesSinceCursor += 1;
    this.lastEntity = entity;
  }

  /** Forgets every cursor and the newest entity, as when a full replay rebuilds them. */
  reset(): void {
    this.entries.clear();
    this.current.clear();
    this.lastEntity = undefined;
    this.entitiesSinceCursor = 0;
  }

  /** The cursor currently at a position, if one was announced. */
  currentFor(runId: string | undefined): CursorEntry | undefined {
    const id = this.current.get(runId ?? "");
    return id === undefined ? undefined : this.entries.get(id);
  }

  /** The cursor an id names, if it was announced in this process and is still valid. */
  get(cursorId: string): CursorEntry | undefined {
    return this.invalid.has(cursorId) ? undefined : this.entries.get(cursorId);
  }

  /**
   * Whether an id may name a cursor of this session: one announced and still valid, or, where this
   * process has announced nothing at its position, one an earlier process may have announced.
   */
  mayName(cursorId: string, runId: string | undefined): boolean {
    if (this.invalid.has(cursorId)) return false;
    return this.entries.has(cursorId) || (this.issued.get(runId ?? "") ?? 0) === 0;
  }

  /**
   * Registers a new cursor after `runId` (or the start), anchored to `anchor`; null when that
   * position already has one. `anchorOwned` defaults to whether an entity was sent since the last
   * cursor, which then belongs to this run.
   */
  add(
    runId: string | undefined,
    userMessageId: string | undefined,
    anchor: acpUnstable.CursorAnchor,
    capabilities: { fork: boolean; rewind: boolean },
    anchorOwned = this.entitiesSinceCursor > 0,
  ): CursorEntry | null {
    const key = runId ?? "";
    if (this.current.has(key)) return null;
    // Never an id given out or refused before, even one only an earlier process announced.
    let count = this.issued.get(key) ?? 0;
    let id = cursorIdFor(runId, count);
    while (this.invalid.has(id) || this.entries.has(id)) id = cursorIdFor(runId, ++count);
    this.issued.set(key, count + 1);
    const entry: CursorEntry = { id, runId, userMessageId, anchor, anchorOwned, ...capabilities };
    this.entries.set(id, entry);
    this.current.set(key, id);
    this.entitiesSinceCursor = 0;
    return entry;
  }

  /** Drops a cursor and refuses its id from now on. */
  invalidate(cursorId: string): void {
    const entry = this.entries.get(cursorId);
    this.invalid.add(cursorId);
    // Ids at a position count up, so one an earlier process gave out implies the lower ones were too.
    const parsed = parseCursorId(cursorId);
    const suffix = /:(\d+)$/.exec(cursorId);
    if (parsed !== null && suffix !== null) {
      const key = parsed.runId ?? "";
      this.issued.set(key, Math.max(this.issued.get(key) ?? 0, Number(suffix[1]) + 1));
    }
    this.entries.delete(cursorId);
    if (entry !== undefined && this.current.get(entry.runId ?? "") === cursorId) this.current.delete(entry.runId ?? "");
  }

  /**
   * After a rewind to just after `keptRunId` (undefined: the start): invalidates the cursor at that
   * position and those of the removed runs. Returns the removed runs' cursors whose anchor survives,
   * which must be cleared with a `cursor_update`, and the new newest entity.
   */
  rewound(
    keptRunId: string | undefined,
    removedRunIds: ReadonlySet<string>,
    removedEntities: readonly AnchorEntity[],
    newEnd: AnchorEntity | undefined,
  ): CursorEntry[] {
    const outliving: CursorEntry[] = [];
    for (const entry of [...this.entries.values()]) {
      if (entry.runId !== undefined && removedRunIds.has(entry.runId)) {
        // A cursor anchored to an entity the cut removed goes with it, without an update.
        const anchor = anchorEntity(entry.anchor);
        if (!entry.anchorOwned && !removedEntities.some((removed) => anchor !== undefined && sameEntity(removed, anchor))) outliving.push(entry);
        this.invalidate(entry.id);
      }
    }
    const named = this.currentFor(keptRunId);
    if (named !== undefined) this.invalidate(named.id);
    this.lastEntity = newEnd;
    this.entitiesSinceCursor = 0;
    return outliving;
  }
}

function cursorIdFor(runId: string | undefined, count: number): string {
  return `${PREFIX}${runId ?? START}${count === 0 ? "" : `:${count}`}`;
}

/** The entity an anchor points at. */
function anchorEntity(anchor: acpUnstable.CursorAnchor): AnchorEntity | undefined {
  const value = anchor as { type?: unknown; messageId?: unknown; toolCallId?: unknown };
  if (value.type === "tool_call") return typeof value.toolCallId === "string" ? { type: "tool_call", toolCallId: value.toolCallId } : undefined;
  if ((value.type === "user_message" || value.type === "agent_message" || value.type === "agent_thought") && typeof value.messageId === "string") {
    return { type: value.type, messageId: value.messageId } as AnchorEntity;
  }
  return undefined;
}

function sameEntity(left: AnchorEntity, right: AnchorEntity | undefined): boolean {
  if (right === undefined || left.type !== right.type) return false;
  return left.type === "tool_call" ? left.toolCallId === (right as { toolCallId: string }).toolCallId : left.messageId === (right as { messageId: string }).messageId;
}

/** The cursor_update that announces an entry, or replaces its capabilities. */
export function cursorUpdate(entry: CursorEntry, withAnchor: boolean): acpUnstable.SessionUpdate {
  const capabilities: acpUnstable.CursorCapabilities = {
    ...(entry.fork ? { fork: {} } : {}),
    ...(entry.rewind ? { rewind: {} } : {}),
  };
  return {
    sessionUpdate: "cursor_update",
    cursorId: entry.id,
    capabilities,
    ...(withAnchor ? { anchor: entry.anchor } : {}),
  } as acpUnstable.SessionUpdate;
}
