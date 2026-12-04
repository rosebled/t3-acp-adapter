/** stderr-only logging: stdout carries the ACP JSON-RPC channel. */

const debugEnabled = process.env.T3_ACP_ADAPTER_DEBUG === "1";

function write(line: string): void {
  process.stderr.write(`[t3-acp-adapter] ${line}\n`);
}

export function info(message: string): void {
  write(message);
}

export function debug(message: string): void {
  if (debugEnabled) write(message);
}

export function warn(message: string): void {
  write(`warning: ${message}`);
}

/** Logs a value without ever printing credentials: callers pass only non-secret fields. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
