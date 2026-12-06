import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { debug, describeError, info, warn } from "../log.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_SERVER_URL = "http://127.0.0.1:3773";
export const PAIRING_SCOPES = ["orchestration:read", "orchestration:operate"] as const;

export interface StoredCredential {
  readonly version: 1;
  readonly serverUrl: string;
  /** `bearer` is an OAuth access token; `cookie` is a browser session cookie. */
  readonly method: "bearer" | "cookie";
  readonly credential: string;
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly savedAt: string;
}

export class AuthError extends Error {
  override readonly name = "AuthError";
}

export interface ServerAuthOptions {
  readonly serverUrl?: string;
  readonly cliPath?: string;
  /** Defaults to `~/.config/t3-acp-adapter/credentials.json`. */
  readonly credentialsPath?: string;
}

export function resolveCliPath(explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fromEnv = process.env.T3_ACP_ADAPTER_CLI;
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  const bin = path.join(os.homedir(), ".t3", "bin");
  const names = process.platform === "win32" ? ["t3.exe", "t3.cmd", "t3.bat"] : ["t3"];
  for (const name of names) {
    const candidate = path.join(bin, name);
    if (existsSync(candidate)) return candidate;
  }
  return "t3";
}

/**
 * On Windows, Node can't run a `.cmd`/`.bat` file (or find one on PATH) without a shell, so the
 * command line goes to cmd.exe as one verbatim argument with every part quoted. Elsewhere the CLI
 * runs directly.
 */
export function cliInvocation(
  cliPath: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env.ComSpec ?? "cmd.exe",
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (platform !== "win32" || /\.exe$/i.test(cliPath)) {
    return { file: cliPath, args: [...args], windowsVerbatimArguments: false };
  }
  const quote = (part: string): string => {
    // Quoted, cmd.exe treats spaces, commas, semicolons, equals signs, parentheses and slashes as text.
    // A trailing backslash would escape the closing quote for the program's own argument parser.
    if (/["%^&|<>!\r\n]|\\$/.test(part)) throw new AuthError(`Can't pass ${JSON.stringify(part)} to cmd.exe safely.`);
    return `"${part}"`;
  };
  const line = [cliPath, ...args].map(quote).join(" ");
  return { file: comSpec, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

export function resolveCredentialsPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME;
  const base = configHome !== undefined && configHome.length > 0 ? configHome : path.join(os.homedir(), ".config");
  return path.join(base, "t3-acp-adapter", "credentials.json");
}

function normalizeServerUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Reads the pairing credential out of the CLI's stdout, tolerating extra notice lines. */
export function parsePairingCredential(stdout: string): string {
  const trimmed = stdout.trim();
  const candidates: string[] = [trimmed, ...trimmed.split("\n").map((line) => line.trim()).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && "credential" in parsed) {
        const credential = (parsed as { credential?: unknown }).credential;
        if (typeof credential === "string" && credential.length > 0) return credential;
      }
    } catch {
      // try the next candidate
    }
  }
  throw new AuthError("The t3 CLI did not return a pairing credential.");
}

interface AccessTokenResponse {
  readonly access_token?: unknown;
  readonly expires_in?: unknown;
  readonly scope?: unknown;
}

interface BrowserSessionResponse {
  readonly expiresAt?: unknown;
  readonly scopes?: unknown;
}

function bearerHeaders(credential: StoredCredential): Record<string, string> {
  return credential.method === "cookie" ? { cookie: credential.credential } : { authorization: `Bearer ${credential.credential}` };
}

/**
 * Owns the credential that authenticates this adapter to one T3 server.
 *
 * Preferred path: a `t3 auth pairing create` credential exchanged at `/oauth/token`
 * for a bearer access token. Some T3 builds return 400 from that form endpoint (the
 * urlencoded body is dropped by their HttpApi), so a failed exchange falls back to
 * the browser-session cookie, which carries the same least-privilege scopes.
 */
export class ServerAuth {
  readonly serverUrl: string;
  readonly cliPath: string;
  readonly credentialsPath: string;
  private credential: StoredCredential | undefined;
  private loading: Promise<void> | undefined;

  constructor(options: ServerAuthOptions = {}) {
    this.serverUrl = normalizeServerUrl(options.serverUrl ?? process.env.T3_ACP_ADAPTER_SERVER_URL ?? DEFAULT_SERVER_URL);
    this.cliPath = resolveCliPath(options.cliPath);
    this.credentialsPath = options.credentialsPath ?? resolveCredentialsPath();
  }

  async ensureCredential(force = false): Promise<StoredCredential> {
    if (!force && this.credential !== undefined) return this.credential;
    if (this.loading !== undefined) {
      await this.loading;
      if (!force && this.credential !== undefined) return this.credential;
    }
    this.loading = this.loadOrPair(force).finally(() => {
      this.loading = undefined;
    });
    await this.loading;
    if (this.credential === undefined) throw new AuthError("Could not authenticate to the T3 server.");
    return this.credential;
  }

  async headers(force = false): Promise<Record<string, string>> {
    return bearerHeaders(await this.ensureCredential(force));
  }

  /** Invalidate the saved credential after the server rejected it. */
  async invalidate(): Promise<void> {
    this.credential = undefined;
    try {
      await fs.rm(this.credentialsPath, { force: true });
    } catch (error) {
      debug(`could not remove stale credentials: ${describeError(error)}`);
    }
  }

  private async loadOrPair(force: boolean): Promise<void> {
    if (!force) {
      const stored = await this.readStored();
      if (stored !== undefined) {
        if (stored.expiresAt === undefined || Date.parse(stored.expiresAt) > Date.now() + 60_000) {
          this.credential = stored;
          debug(`using saved ${stored.method} credential for ${stored.serverUrl}`);
          return;
        }
        debug("saved credential expired; pairing again");
      }
    }
    this.credential = await this.pair();
    await this.save(this.credential);
  }

  private async readStored(): Promise<StoredCredential | undefined> {
    let text: string;
    try {
      text = await fs.readFile(this.credentialsPath, "utf8");
    } catch {
      return undefined;
    }
    try {
      const parsed = JSON.parse(text) as Partial<StoredCredential>;
      if (
        parsed.version === 1 &&
        typeof parsed.serverUrl === "string" &&
        parsed.serverUrl === this.serverUrl &&
        (parsed.method === "bearer" || parsed.method === "cookie") &&
        typeof parsed.credential === "string" &&
        parsed.credential.length > 0 &&
        typeof parsed.savedAt === "string"
      ) {
        return parsed as StoredCredential;
      }
    } catch (error) {
      debug(`ignoring unreadable credentials file: ${describeError(error)}`);
    }
    return undefined;
  }

  private async save(credential: StoredCredential): Promise<void> {
    const directory = path.dirname(this.credentialsPath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.credentialsPath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.credentialsPath);
    await fs.chmod(this.credentialsPath, 0o600);
  }

  private async pair(): Promise<StoredCredential> {
    info(`pairing with T3 at ${this.serverUrl}`);
    const credential = await this.createPairingCredential();
    const token = await this.exchangeBearer(credential);
    if (token !== undefined) {
      return {
        version: 1,
        serverUrl: this.serverUrl,
        method: "bearer",
        credential: token.access_token,
        ...(token.scope !== undefined ? { scope: token.scope } : {}),
        ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
        savedAt: new Date().toISOString(),
      };
    }
    const session = await this.exchangeBrowserSession(credential);
    return {
      version: 1,
      serverUrl: this.serverUrl,
      method: "cookie",
      credential: session.cookie,
      ...(session.scopes !== undefined ? { scope: session.scopes } : {}),
      ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
      savedAt: new Date().toISOString(),
    };
  }

  private async createPairingCredential(): Promise<string> {
    const args = [
      "auth",
      "pairing",
      "create",
      "--json",
      "--ttl",
      "5m",
      "--label",
      "T3 ACP Adapter",
      ...PAIRING_SCOPES.flatMap((scope) => ["--scope", scope]),
    ];
    let stdout: string;
    try {
      const run = cliInvocation(this.cliPath, args);
      const result = await execFileAsync(run.file, run.args, {
        maxBuffer: 1024 * 1024,
        timeout: 30_000,
        windowsVerbatimArguments: run.windowsVerbatimArguments,
      });
      stdout = result.stdout;
    } catch (error) {
      const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
      throw new AuthError(
        `Could not create a T3 pairing credential with ${this.cliPath}. ${stderr.trim() || describeError(error)}`,
      );
    }
    return parsePairingCredential(stdout);
  }

  private async exchangeBearer(credential: string): Promise<{ access_token: string; scope?: string; expiresAt?: string } | undefined> {
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:t3:params:oauth:token-type:access_token",
      client_label: "T3 ACP Adapter",
    });
    let response: Response;
    try {
      response = await fetch(`${this.serverUrl}/oauth/token`, { method: "POST", body: form });
    } catch (error) {
      throw new AuthError(`Could not reach the T3 server at ${this.serverUrl}: ${describeError(error)}`);
    }
    if (!response.ok) {
      // 400: some T3 builds drop urlencoded bodies; 404: an older server has no such route.
      debug(`token exchange returned ${response.status}; falling back to a browser session`);
      return undefined;
    }
    const body = (await response.json()) as AccessTokenResponse;
    if (typeof body.access_token !== "string" || body.access_token.length === 0) return undefined;
    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : undefined;
    return {
      access_token: body.access_token,
      ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
      ...(expiresIn !== undefined ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
    };
  }

  private async exchangeBrowserSession(
    credential: string,
  ): Promise<{ cookie: string; scopes?: string; expiresAt?: string }> {
    let response: Response;
    try {
      response = await fetch(`${this.serverUrl}/api/auth/browser-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      });
    } catch (error) {
      throw new AuthError(`Could not reach the T3 server at ${this.serverUrl}: ${describeError(error)}`);
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new AuthError(`T3 rejected the pairing credential (${response.status}). ${detail}`);
    }
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    const raw = setCookies.length > 0 ? setCookies[0] : response.headers.get("set-cookie");
    if (raw === undefined || raw === null) throw new AuthError("T3 did not return a session cookie.");
    const cookie = raw.split(";")[0]?.trim();
    if (cookie === undefined || !cookie.startsWith("t3_session")) {
      throw new AuthError("T3 returned an unexpected session cookie.");
    }
    const body = (await response.json()) as BrowserSessionResponse;
    const scopes = Array.isArray(body.scopes) ? body.scopes.filter((scope): scope is string => typeof scope === "string") : [];
    return {
      cookie,
      ...(scopes.length > 0 ? { scopes: scopes.join(" ") } : {}),
      ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
    };
  }

  /** Fetches a websocket ticket, re-pairing once if the server rejects the saved credential. */
  async websocketTicket(): Promise<string> {
    const first = await this.tryWebsocketTicket();
    if (first !== undefined) return first;
    warn("T3 rejected the saved credential; pairing again");
    await this.invalidate();
    const second = await this.tryWebsocketTicket();
    if (second === undefined) {
      throw new AuthError("T3 rejected a freshly paired credential.");
    }
    return second;
  }

  private async tryWebsocketTicket(): Promise<string | undefined> {
    const headers = await this.headers();
    const paths = ["/api/auth/websocket-ticket/rpc", "/api/auth/websocket-ticket"];
    for (const ticketPath of paths) {
      let response: Response;
      try {
        response = await fetch(`${this.serverUrl}${ticketPath}`, { method: "POST", headers });
      } catch (error) {
        throw new AuthError(`Could not reach the T3 server at ${this.serverUrl}: ${describeError(error)}`);
      }
      if (response.status === 401 || response.status === 403) return undefined;
      if (response.status === 404) continue;
      if (!response.ok) {
        throw new AuthError(`Could not mint a T3 websocket ticket (${response.status}).`);
      }
      const body = (await response.json()) as { ticket?: unknown };
      if (typeof body.ticket !== "string" || body.ticket.length === 0) {
        throw new AuthError("T3 returned no websocket ticket.");
      }
      return body.ticket;
    }
    return undefined;
  }
}
