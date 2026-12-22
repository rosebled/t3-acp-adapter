/**
 * Where a T3 thread can be rewound to, the way T3's own "revert to this message" picks its
 * checkpoint (client-runtime `findRevertCheckpoint` and web `deriveRevertTurnCountByUserMessageId`),
 * worked out from a thread projection.
 */

interface Checkpoint {
  readonly id: string;
  readonly scopeId: string;
  readonly runId: string | null;
  readonly appRunOrdinal: number | null;
  readonly ordinalWithinScope: number;
  readonly status: string;
  readonly conversationOnly: boolean;
}

/** One user message the thread can be rewound to (to just before it). */
export interface RevertStep {
  readonly runId: string;
  readonly runOrdinal: number;
  readonly userMessageId: string;
  /** The app run count the rewind goes back to: 0 for the thread's start. */
  readonly turnCount: number;
  readonly checkpointId: string;
  readonly scopeId: string;
  /** The run before this message; none for the first message. */
  readonly previousRunId: string | undefined;
}

/** A run of the thread, as the projection lists it. */
export interface ThreadRun {
  readonly id: string;
  readonly ordinal: number;
  readonly userMessageId: string;
  readonly status: string;
}

/** A subagent or delegated task of the thread that is still working. */
export interface WorkingTask {
  readonly subagentId: string;
  /** The run that started it (or last gave it work). */
  readonly runId: string;
  readonly origin: string | undefined;
  readonly driver: string | undefined;
  /** Its own thread; none for a task on a linked machine. */
  readonly childThreadId: string | undefined;
}

/** The projection fields the rewind and fork helpers read. */
export const REWIND_FIELDS = ["runs", "checkpoints", "checkpointScopes", "subagents"] as const;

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
    checkpoints.push({
      id,
      scopeId,
      runId: str(raw.runId) ?? null,
      appRunOrdinal: num(raw.appRunOrdinal) ?? null,
      ordinalWithinScope,
      status,
      conversationOnly: raw.conversationOnly === true,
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
  const runs = threadRuns(projection).filter((run) => run.status !== "rolled_back");
  // A message whose run, or a continuation of it, is still going isn't settled history yet.
  const unsettledMessages = new Set(runs.filter((run) => !SETTLED_RUN_STATUSES.has(run.status)).map((run) => run.userMessageId));
  const steps: RevertStep[] = [];
  const seenMessages = new Set<string>();
  let previous: ThreadRun | undefined;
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
      turnCount,
      checkpointId: checkpoint.id,
      scopeId: checkpoint.scopeId,
      previousRunId: before?.id,
    });
  }
  return steps;
}

/** The thread's runs, oldest first, rolled-back ones included. */
export function threadRuns(projection: unknown): ThreadRun[] {
  if (!isObject(projection)) return [];
  return (Array.isArray(projection.runs) ? projection.runs : [])
    .flatMap((run): ThreadRun[] => {
      if (!isObject(run)) return [];
      const id = str(run.id);
      const ordinal = num(run.ordinal);
      const userMessageId = str(run.userMessageId);
      const status = str(run.status);
      if (id === undefined || ordinal === undefined || userMessageId === undefined || status === undefined) return [];
      return [{ id, ordinal, userMessageId, status }];
    })
    .sort((left, right) => left.ordinal - right.ordinal);
}

/** Whether a T3 subagent or delegated task is still going. */
export function isActiveTaskStatus(status: string | undefined): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/** The thread's subagents and delegated tasks that are still working. */
export function workingTasks(projection: unknown): WorkingTask[] {
  if (!isObject(projection)) return [];
  return (Array.isArray(projection.subagents) ? projection.subagents : []).flatMap((raw): WorkingTask[] => {
    if (!isObject(raw)) return [];
    const subagentId = str(raw.id);
    const runId = str(raw.runId);
    if (subagentId === undefined || runId === undefined || !isActiveTaskStatus(str(raw.status))) return [];
    return [{ subagentId, runId, origin: str(raw.origin), driver: str(raw.driver), childThreadId: str(raw.childThreadId) }];
  });
}

/** Whether a run has ended (and T3 can rewind or fork after it). */
export function isSettledRun(status: string): boolean {
  return SETTLED_RUN_STATUSES.has(status);
}
