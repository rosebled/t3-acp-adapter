/**
 * The JSON wire shape of Effect's unstable RPC protocol, as T3's server speaks it
 * (`RpcSerialization.layerJson` over a WebSocket). We implement only what a client
 * needs: requests, streamed chunks with acks, exits, interrupts and pings.
 */

import { classifyT3Defect, type T3Incompatibility } from "./health.js";

export type RequestId = string | number;

export interface EncodedRequest {
  readonly _tag: "Request";
  readonly id: RequestId;
  readonly tag: string;
  readonly payload: unknown;
  readonly headers: ReadonlyArray<[string, string]>;
}

export interface ServerRequest {
  readonly _tag: "Request";
  readonly id: RequestId;
  readonly tag: string;
  readonly payload: unknown;
  readonly isNotification?: true;
  readonly discard?: true;
}

export interface ServerChunk {
  readonly _tag: "Chunk";
  readonly requestId: RequestId;
  readonly values: ReadonlyArray<unknown>;
}

export type ExitCauseItem =
  | { readonly _tag: "Fail"; readonly error: unknown }
  | { readonly _tag: "Die"; readonly defect: unknown }
  | { readonly _tag: "Interrupt"; readonly fiberId?: number | null };

export type ServerExit =
  | { readonly _tag: "Success"; readonly value: unknown }
  | { readonly _tag: "Failure"; readonly cause: ReadonlyArray<ExitCauseItem> };

export type ServerMessage =
  | ServerChunk
  | { readonly _tag: "Exit"; readonly requestId: RequestId; readonly exit: ServerExit }
  | { readonly _tag: "Defect"; readonly defect: unknown }
  | { readonly _tag: "Pong" }
  | { readonly _tag: "ClientEnd" }
  | ServerRequest
  | { readonly _tag: "ClientProtocolError"; readonly error?: unknown; readonly requestIds?: ReadonlyArray<RequestId> };

export function encodeRequest(id: RequestId, tag: string, payload: unknown): string {
  const request: EncodedRequest = { _tag: "Request", id, tag, payload, headers: [] };
  return JSON.stringify(request);
}

export function encodeAck(requestId: RequestId): string {
  return JSON.stringify({ _tag: "Ack", requestId });
}

export function encodeInterrupt(requestId: RequestId): string {
  return JSON.stringify({ _tag: "Interrupt", requestId });
}

export function encodePing(): string {
  return JSON.stringify({ _tag: "Ping" });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Decodes one WebSocket text frame. Returns null for anything this client does not understand. */
export function decodeServerMessage(raw: string): ServerMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return decodeServerValue(parsed);
}

export function decodeServerValue(parsed: unknown): ServerMessage | null {
  if (!isObject(parsed)) return null;
  switch (parsed._tag) {
    case "Chunk": {
      if (typeof parsed.requestId !== "string" && typeof parsed.requestId !== "number") return null;
      if (!Array.isArray(parsed.values)) return null;
      return { _tag: "Chunk", requestId: parsed.requestId, values: parsed.values };
    }
    case "Exit": {
      if (typeof parsed.requestId !== "string" && typeof parsed.requestId !== "number") return null;
      const exit = parsed.exit;
      if (!isObject(exit)) return null;
      if (exit._tag === "Success") return { _tag: "Exit", requestId: parsed.requestId, exit: { _tag: "Success", value: exit.value } };
      if (exit._tag === "Failure") {
        const cause = Array.isArray(exit.cause) ? (exit.cause.filter(isObject) as unknown as ReadonlyArray<ExitCauseItem>) : [];
        return { _tag: "Exit", requestId: parsed.requestId, exit: { _tag: "Failure", cause } };
      }
      return null;
    }
    case "Defect":
      return { _tag: "Defect", defect: parsed.defect };
    case "Pong":
      return { _tag: "Pong" };
    case "ClientEnd":
      return { _tag: "ClientEnd" };
    case "Request":
      if (typeof parsed.id !== "string" && typeof parsed.id !== "number") return null;
      if (typeof parsed.tag !== "string") return null;
      return {
        _tag: "Request",
        id: parsed.id,
        tag: parsed.tag,
        payload: parsed.payload,
        ...(parsed.isNotification === true ? { isNotification: true as const } : {}),
        ...(parsed.discard === true ? { discard: true as const } : {}),
      };
    case "ClientProtocolError":
      return { _tag: "ClientProtocolError", error: parsed.error, requestIds: Array.isArray(parsed.requestIds) ? parsed.requestIds : undefined };
    default:
      return null;
  }
}

/** Whether a failed exit says T3 no longer has the method or no longer accepts the payload's shape. */
export function exitIncompatibility(exit: ServerExit): T3Incompatibility | undefined {
  if (exit._tag === "Success") return undefined;
  for (const item of exit.cause) {
    if (item._tag !== "Die") continue;
    const defect = isObject(item.defect) && typeof item.defect.message === "string" ? item.defect.message : item.defect;
    const kind = classifyT3Defect(defect);
    if (kind !== undefined) return kind;
  }
  return undefined;
}

/** A short human message for a failed exit, preferring T3's tagged error `message` field. */
export function exitErrorMessage(exit: ServerExit, fallback = "The T3 request failed."): string {
  if (exit._tag === "Success") return "";
  for (const item of exit.cause) {
    if (item._tag === "Fail") {
      const error = item.error;
      if (isObject(error)) {
        if (typeof error.message === "string" && error.message.length > 0) return error.message;
        if (typeof error._tag === "string") return error._tag;
      }
      if (typeof error === "string" && error.length > 0) return error;
    } else if (item._tag === "Die") {
      const defect = item.defect;
      if (isObject(defect) && typeof defect.message === "string" && defect.message.length > 0) return defect.message;
      if (typeof defect === "string" && defect.length > 0) return defect;
    }
  }
  return fallback;
}
