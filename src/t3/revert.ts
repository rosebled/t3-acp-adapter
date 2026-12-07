/**
 * Rewinding a T3 thread to before one of its user messages, the way T3's own "revert to this
 * message" picks its checkpoint (client-runtime `findRevertCheckpoint` and web
 * `deriveRevertTurnCountByUserMessageId`), worked out from a thread projection.
 */

export interface RevertFile {
  readonly path: string;
  /** As git reports it: added, modified, deleted, renamed, … */
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
}

interface Checkpoint {
  readonly id: string;
  readonly scopeId: string;
  readonly runId: string | null;
  readonly appRunOrdinal: number | null;
  readonly ordinalWithinScope: number;
  readonly status: string;
  readonly conversationOnly: boolean;
  readonly files: ReadonlyArray<RevertFile>;
  readonly filesCount: number;
}

/** One user message the thread can be rewound to (to just before it). */
export interface RevertStep {
  readonly runId: string;
  readonly runOrdinal: number;
  readonly userMessageId: string;
  readonly summary: string;
  /** The app run count the rewind goes back to: 0 for the thread's start. */
  readonly turnCount: number;
  readonly checkpointId: string;
  readonly scopeId: string;
  /** False when T3 has no file snapshot there: only the conversation can be rewound. */
  readonly canRestoreFiles: boolean;
  /** The run before this message, to fork from; none for the first message. */
  readonly previousRunId: string | undefined;
}

const SETTLED_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readCheckpoints(projection: Record<string, unknown>): Checkpoint[] {
  const repositoryScopes = new Set(
    (Array.isArray(projection.checkpointScopes) ? projection.checkpointScopes : []).flatMap((scope) =>
      isObject(scope) && typeof scope.id === "string" && typeof scope.repositoryPath === "string" ? [scope.id] : [],
    ),
  );
  const checkpoints: Checkpoint[] = [];
  for (const raw of Array.isArray(projection.checkpoints) ? projection.checkpoints : []) {
    if (!isObject(raw)) continue;
    const id = str(raw.id);
    const scopeId = str(raw.scopeId);
    const status = str(raw.status);
    const ordinalWithinScope = num(raw.ordinalWithinScope);
    // Repository scopes belong to tracked folders, never to the thread's own timeline.
    if (id === undefined || scopeId === undefined || status === undefined || ordinalWithinScope === undefined || repositoryScopes.has(scopeId)) continue;
    const files = (Array.isArray(raw.files) ? raw.files : []).flatMap((file): RevertFile[] =>
      isObject(file) && typeof file.path === "string"
        ? [{ path: file.path, kind: str(file.kind) ?? "modified", additions: num(file.additions) ?? 0, deletions: num(file.deletions) ?? 0 }]
        : [],
    );
    const total = isObject(raw.filesTotal) ? num(raw.filesTotal.count) : undefined;
    checkpoints.push({
      id,
      scopeId,
      runId: str(raw.runId) ?? null,
      appRunOrdinal: num(raw.appRunOrdinal) ?? null,
      ordinalWithinScope,
      status,
      conversationOnly: raw.conversationOnly === true,
      files,
      filesCount: Math.max(total ?? 0, files.length),
    });
  }
  return checkpoints;
}

/** T3's `findRevertCheckpoint`: the checkpoint a rewind to `turnCount` runs (0 = thread start). */
function findCheckpoint(checkpoints: ReadonlyArray<Checkpoint>, turnCount: number): Checkpoint | undefined {
  return checkpoints.findLast(
    (checkpoint) =>
      checkpoint.status !== "stale" &&
      (checkpoint.appRunOrdinal === turnCount ||
        (checkpoint.appRunOrdinal === null && checkpoint.ordinalWithinScope === turnCount && (turnCount === 0 || checkpoint.conversationOnly))),
  );
}

function summaryOf(text: string | undefined, fallback: string): string {
  const line = (text ?? "").split("\n").find((candidate) => candidate.trim() !== "")?.trim();
  if (line === undefined) return fallback;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * The user messages of a settled thread history that it can be rewound to, oldest first. A message
 * is rewindable when the run before it left a checkpoint (or, for the first, the thread's start
 * did); runs still going or queued are left out, as T3 asks to stop them before rewinding.
 */
export function revertSteps(projection: unknown): RevertStep[] {
  if (!isObject(projection)) return [];
  const checkpoints = readCheckpoints(projection);
  const turnCountByRun = new Map<string, number>();
  for (const checkpoint of checkpoints) {
    if (checkpoint.runId !== null && checkpoint.appRunOrdinal !== null && checkpoint.status !== "stale") {
      turnCountByRun.set(checkpoint.runId, checkpoint.appRunOrdinal);
    }
  }
  const texts = new Map<string, string>();
  for (const message of Array.isArray(projection.messages) ? projection.messages : []) {
    if (isObject(message) && typeof message.id === "string" && typeof message.text === "string") texts.set(message.id, message.text);
  }
  const runs = (Array.isArray(projection.runs) ? projection.runs : [])
    .flatMap((run) => {
      if (!isObject(run)) return [];
      const id = str(run.id);
      const ordinal = num(run.ordinal);
      const userMessageId = str(run.userMessageId);
      const status = str(run.status);
      if (id === undefined || ordinal === undefined || userMessageId === undefined || status === undefined || status === "rolled_back") return [];
      return [{ id, ordinal, userMessageId, status }];
    })
    .sort((left, right) => left.ordinal - right.ordinal);
  // A message whose run, or a continuation of it, is still going isn't settled history yet.
  const unsettledMessages = new Set(runs.filter((run) => !SETTLED_RUN_STATUSES.has(run.status)).map((run) => run.userMessageId));
  const steps: RevertStep[] = [];
  const seenMessages = new Set<string>();
  let previous: (typeof runs)[number] | undefined;
  for (const run of runs) {
    const before = previous;
    previous = run;
    // A run that continues an earlier one reuses its message; the message rewinds to before the first.
    if (seenMessages.has(run.userMessageId)) continue;
    seenMessages.add(run.userMessageId);
    if (unsettledMessages.has(run.userMessageId)) continue;
    const turnCount = before === undefined ? 0 : turnCountByRun.get(before.id);
    if (turnCount === undefined) continue;
    const checkpoint = findCheckpoint(checkpoints, turnCount);
    if (checkpoint === undefined) continue;
    steps.push({
      runId: run.id,
      runOrdinal: run.ordinal,
      userMessageId: run.userMessageId,
      summary: summaryOf(texts.get(run.userMessageId), `Message ${steps.length + 1}`),
      turnCount,
      checkpointId: checkpoint.id,
      scopeId: checkpoint.scopeId,
      canRestoreFiles: checkpoint.status === "ready" && !checkpoint.conversationOnly,
      previousRunId: before?.id,
    });
  }
  return steps;
}

/** The files runs after `turnCount` changed, which a file rewind there puts back; `more` counts ones T3 didn't list. */
export function filesChangedAfter(projection: unknown, turnCount: number): { files: RevertFile[]; more: number } {
  if (!isObject(projection)) return { files: [], more: 0 };
  const byPath = new Map<string, RevertFile>();
  let more = 0;
  // Oldest first, so a file's earliest change (such as being added) decides what the rewind does.
  const ordered = readCheckpoints(projection).sort((left, right) => (left.appRunOrdinal ?? 0) - (right.appRunOrdinal ?? 0));
  for (const checkpoint of ordered) {
    if (checkpoint.status === "stale" || checkpoint.appRunOrdinal === null || checkpoint.appRunOrdinal <= turnCount) continue;
    more += checkpoint.filesCount - checkpoint.files.length;
    for (const file of checkpoint.files) {
      const earlier = byPath.get(file.path);
      // A file the rewound runs first added is removed again, however later runs changed it.
      byPath.set(file.path, earlier === undefined ? file : { ...file, kind: earlier.kind === "added" ? "added" : file.kind });
    }
  }
  return { files: [...byPath.values()], more };
}
