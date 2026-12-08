import { debug, describeError } from "../log.js";
import type { T3Incompatibility } from "./health.js";
import { decodeServerMessage, encodeAck, encodeInterrupt, encodePing, encodeRequest, exitErrorMessage, exitIncompatibility, type RequestId } from "./rpc.js";

export class RpcTransportError extends Error {
  override readonly name = "RpcTransportError";

  /** Set when T3 refused the request because it no longer has the method or its payload shape. */
  constructor(
    message: string,
    readonly incompatible?: T3Incompatibility,
  ) {
    super(message);
  }
}

export interface RpcSocketHooks {
  /** A frame from T3 the adapter couldn't decode at all. */
  readonly onUnreadableFrame?: () => void;
}

interface PendingRequest {
  readonly kind: "request" | "stream";
  readonly onValues?: (values: ReadonlyArray<unknown>) => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: NodeJS.Timeout;
  gotChunk: boolean;
  lastValue: unknown;
  interrupted: boolean;
}

export interface RpcStream {
  readonly requestId: RequestId;
  readonly done: Promise<void>;
  interrupt(): void;
}

const PING_INTERVAL_MS = 20_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** A client connection speaking Effect RPC's JSON protocol over a WebSocket. */
export class T3RpcSocket {
  private socket: WebSocket | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private nextId = 0;
  private pingTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly url: string,
    private readonly hooks: RpcSocketHooks = {},
  ) {}

  static urlFor(serverUrl: string, ticket: string): string {
    const url = new URL(serverUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/ws";
    url.search = "";
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set("orchestrationProtocol", "2");
    return url.toString();
  }

  get isOpen(): boolean {
    return this.socket !== undefined && this.socket.readyState === 1 && !this.closed;
  }

  open(): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      const onOpen = () => {
        socket.removeEventListener("error", onError);
        this.startPing();
        resolve();
      };
      const onError = (event: Event) => {
        socket.removeEventListener("open", onOpen);
        const raw = "message" in event && typeof event.message === "string" && event.message !== "" ? event.message : "connection failed";
        const message = raw.replace(/wsTicket=[^&\s]*/g, "wsTicket=…");
        reject(new RpcTransportError(`Could not open the T3 websocket: ${message}`));
      };
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onError, { once: true });
      socket.addEventListener("message", (event) => this.onFrame(event.data));
      socket.addEventListener("close", () => this.onClose());
    });
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.isOpen) return;
      try {
        this.send(encodePing());
      } catch (error) {
        debug(`could not ping: ${describeError(error)}`);
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref();
  }

  private stopPing(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private send(frame: string): void {
    if (!this.isOpen || this.socket === undefined) throw new RpcTransportError("The T3 connection is closed.");
    this.socket.send(frame);
  }

  private onFrame(data: unknown): void {
    if (typeof data !== "string") return;
    const message = decodeServerMessage(data);
    if (message === null) {
      debug("ignored an unrecognized frame from the T3 server");
      try {
        this.hooks.onUnreadableFrame?.();
      } catch (error) {
        debug(`unreadable frame hook failed: ${describeError(error)}`);
      }
      return;
    }
    switch (message._tag) {
      case "Chunk": {
        const pending = this.pending.get(String(message.requestId));
        if (pending !== undefined) {
          pending.gotChunk = true;
          if (pending.interrupted) {
            // The prompt that owned this stream already ended; drop chunks still in flight.
          } else if (pending.onValues !== undefined) {
            try {
              pending.onValues(message.values);
            } catch (error) {
              debug(`stream handler failed: ${describeError(error)}`);
            }
          } else if (message.values.length > 0) {
            pending.lastValue = message.values[message.values.length - 1];
          }
        }
        // The server waits for an ack before sending the next chunk of a stream.
        try {
          this.send(encodeAck(message.requestId));
        } catch (error) {
          debug(`could not ack ${String(message.requestId)}: ${describeError(error)}`);
        }
        return;
      }
      case "Exit": {
        const pending = this.pending.get(String(message.requestId));
        if (pending === undefined) return;
        this.pending.delete(String(message.requestId));
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        if (message.exit._tag === "Success") {
          const value = pending.gotChunk && pending.kind === "request" ? pending.lastValue : message.exit.value;
          pending.resolve(value);
        } else if (pending.interrupted) {
          pending.resolve(undefined);
        } else {
          pending.reject(new RpcTransportError(exitErrorMessage(message.exit), exitIncompatibility(message.exit)));
        }
        return;
      }
      case "Defect": {
        this.failAll(new RpcTransportError("The T3 server reported a protocol defect."));
        return;
      }
      case "ClientProtocolError": {
        this.failAll(new RpcTransportError("The T3 server rejected the client protocol."));
        return;
      }
      case "Pong":
      case "ClientEnd":
      case "Request":
        return;
    }
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPing();
    this.failAll(new RpcTransportError("The T3 connection closed."));
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      if (pending.interrupted) pending.resolve(undefined);
      else pending.reject(error);
    }
  }

  /** A unary call: resolves with the Exit value, or last chunk value for servers that stream one. */
  request<T = unknown>(tag: string, payload: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = String(++this.nextId);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTransportError(`The T3 request ${tag} timed out.`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, {
        kind: "request",
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        gotChunk: false,
        lastValue: undefined,
        interrupted: false,
      });
      try {
        this.send(encodeRequest(id, tag, payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new RpcTransportError(String(error)));
      }
    });
  }

  /** A streamed call. `onValues` runs for every chunk; settle on `done`. */
  stream(tag: string, payload: unknown, onValues: (values: ReadonlyArray<unknown>) => void): RpcStream {
    const id = String(++this.nextId);
    let resolveDone: () => void = () => {};
    let rejectDone: (error: Error) => void = () => {};
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    this.pending.set(id, {
      kind: "stream",
      onValues,
      resolve: () => resolveDone(),
      reject: (error) => rejectDone(error),
      gotChunk: false,
      lastValue: undefined,
      interrupted: false,
    });
    try {
      this.send(encodeRequest(id, tag, payload));
    } catch (error) {
      this.pending.delete(id);
      rejectDone(error instanceof Error ? error : new RpcTransportError(String(error)));
    }
    return {
      requestId: id,
      done,
      interrupt: () => {
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        pending.interrupted = true;
        try {
          this.send(encodeInterrupt(id));
        } catch (error) {
          debug(`could not interrupt ${tag}: ${describeError(error)}`);
        }
      },
    };
  }

  close(): void {
    this.closed = true;
    this.stopPing();
    this.failAll(new RpcTransportError("The T3 connection closed."));
    try {
      this.socket?.close();
    } catch {
      // already closing
    }
    this.socket = undefined;
  }
}

