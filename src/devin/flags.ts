/** The private `cognition.ai/*` names Devin Desktop's ACP client uses (read from its bundled client, undocumented). */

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
