/**
 * Sets the adapter up in Devin Desktop when Devin is installed, and takes that setup back out once
 * Devin is gone: the `t3-code` entry in Devin's ACP agent registry, the setting that turns it on,
 * and the T3 Code for Devin extension.
 *
 * It runs after `npm run build` and at each adapter launch, in any editor. Each piece is added once
 * per Devin install: if you remove one yourself while Devin is installed, it stays removed. Devin
 * briefly disappears while it updates itself, so removal waits until Devin has been missing for two
 * checks at least ten minutes apart (`npm run devin-setup` removes at once).
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configFolder } from "../config.js";
import { noticesFolder } from "../notices.js";
import { debug, info, warn } from "../log.js";
import { findDevinAppFolder } from "./health.js";
import { insertMember, member, parseJsonc, removeMember, type JsoncNode } from "./jsonc.js";

export const AGENT_ID = "t3-code";
export const EXTENSION_ID = "rosebled.t3-code-devin";
/** The extension's earlier name; only ever removed. */
const OLD_EXTENSION_IDS = ["rosebled.t3-edit-review"];
const ENABLED_KEY = "devin.acp.enabledAgents";
const PREFERENCES_KEY = "devin.acp.agentPreferences";
const BUNDLE_ID = "com.exafunction.windsurf";
export const REMOVE_AFTER_MS = 10 * 60_000;
const EXTENSION_RETRY_MS = 24 * 60 * 60_000;
// Longer than the extension build and install can take, so a busy lock is never taken over.
const LOCK_STALE_MS = 40 * 60_000;

/** Where Devin is installed: the app (bundle or folder) and its command-line tool. */
export interface DevinInstall {
  readonly app: string;
  readonly cli: string;
}

export type Detection = { readonly kind: "present"; readonly install: DevinInstall } | { readonly kind: "absent" } | { readonly kind: "unknown" };

export interface DevinSetupOptions {
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The base config folder (like `XDG_CONFIG_HOME`) for the adapter's own state. */
  readonly configDir?: string;
  readonly now?: () => number;
  /** The Node the registry entry runs; `process.execPath`. */
  readonly nodePath?: string;
  /** The adapter's entry point; `dist/src/main.js` of this checkout. */
  readonly mainPath?: string;
  /** The adapter's checkout, holding `extension/`. */
  readonly repoDir?: string;
  readonly detect?: () => Promise<Detection>;
  /** Builds and installs the extension; tests substitute a fake. */
  readonly installExtension?: (install: DevinInstall) => Promise<void>;
  /** Install the extension when it's missing (off skips only that step). */
  readonly extension?: boolean;
  /** Remove at once when Devin is missing, without the second check. */
  readonly removeNow?: boolean;
  /** Treat "can't tell" as missing (`npm run devin-setup -- --remove`); a Devin that is found still wins. */
  readonly forceRemove?: boolean;
}

export interface DevinSetupReport {
  readonly devin: Detection["kind"];
  /** What was added, fixed or removed, in plain words. */
  readonly changes: string[];
  removed: boolean;
  /** Steps that failed, in plain words. */
  readonly problems: string[];
}

/** What the setup remembers, in `<config>/t3-acp-adapter/devin-setup.json`. */
interface SetupState {
  /** Pieces set up (by the adapter or by hand) for the current Devin install. */
  managed: { registry?: boolean; setting?: boolean; extension?: boolean };
  /** When Devin was first seen missing. */
  missingSince?: number;
  /** When installing the extension last failed. */
  extensionFailedAt?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function run(command: string, args: ReadonlyArray<string>, options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout: number; shell?: boolean }): Promise<string> {
  // With a shell (Windows .cmd shims), Node joins the command line unquoted: quote each part.
  const quote = (part: string): string => (options.shell === true && /[\s"&|<>^()%!]/u.test(part) ? `"${part.replace(/"/gu, '""')}"` : part);
  return new Promise((resolve, reject) => {
    execFile(quote(command), args.map(quote), { ...options, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(`${path.basename(command)} ${args.join(" ")}: ${stderr.trim().split("\n").at(-1) || error.message}`));
    });
  });
}

/** Finds Devin: the app this process runs in, the usual install folders, then Spotlight on macOS. */
export async function detectDevin(options: { home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): Promise<Detection> {
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    const fromApp = (bundle: string): DevinInstall | undefined => {
      const cli = path.join(bundle, "Contents", "Resources", "app", "bin", "devin-desktop");
      return existsSync(cli) ? { app: bundle, cli } : undefined;
    };
    const running = findDevinAppFolder(env);
    // <bundle>/Contents/Resources/app
    const runningInstall = running === undefined ? undefined : fromApp(path.resolve(running, "..", "..", ".."));
    if (runningInstall !== undefined) return { kind: "present", install: runningInstall };
    for (const bundle of ["/Applications/Devin.app", path.join(home, "Applications", "Devin.app")]) {
      const install = fromApp(bundle);
      if (install !== undefined) return { kind: "present", install };
    }
    try {
      const found = await run("mdfind", [`kMDItemCFBundleIdentifier == "${BUNDLE_ID}"`], { timeout: 5_000 });
      for (const bundle of found.split("\n").map((line) => line.trim())) {
        if (bundle === "" || bundle.includes("/.Trash/")) continue;
        const install = fromApp(bundle);
        if (install !== undefined) return { kind: "present", install };
      }
      return { kind: "absent" };
    } catch (error) {
      debug(`Devin setup: Spotlight search failed: ${messageOf(error)}`);
      return { kind: "unknown" };
    }
  }
  if (platform === "win32") {
    const folders = [
      findDevinAppFolder(env) === undefined ? undefined : path.resolve(findDevinAppFolder(env)!, "..", ".."),
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "Devin") : undefined,
      env.ProgramFiles ? path.join(env.ProgramFiles, "Devin") : undefined,
    ];
    for (const folder of folders) {
      if (folder === undefined) continue;
      const cli = path.join(folder, "bin", "devin-desktop.cmd");
      if (existsSync(cli)) return { kind: "present", install: { app: folder, cli } };
    }
    // The installer can put Devin anywhere and has no index like Spotlight to ask, so a miss here
    // proves nothing: never tear down on Windows from a guess.
    try {
      const cli = (await run("where.exe", ["devin-desktop.cmd"], { timeout: 5_000 })).split(/\r?\n/u)[0]?.trim();
      if (cli !== undefined && cli !== "" && existsSync(cli)) return { kind: "present", install: { app: path.resolve(cli, "..", ".."), cli } };
    } catch {
      // Not on PATH.
    }
    return { kind: "unknown" };
  }
  // Devin Desktop's Linux install layout isn't known; never act on a guess there.
  return { kind: "unknown" };
}

/** Builds and packages `extension/`, then installs it with Devin's command-line tool. */
export async function buildAndInstallExtension(install: DevinInstall, repoDir: string, nodePath: string): Promise<void> {
  const folder = path.join(repoDir, "extension");
  if (!existsSync(path.join(folder, "package.json"))) throw new Error(`no extension folder in ${repoDir}`);
  const windows = process.platform === "win32";
  const sibling = path.join(path.dirname(nodePath), windows ? "npm.cmd" : "npm");
  const npm = existsSync(sibling) ? sibling : windows ? "npm.cmd" : "npm";
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const env = { ...process.env, [key]: `${path.dirname(nodePath)}${path.delimiter}${process.env[key] ?? ""}` };
  const options = { cwd: folder, env, timeout: 10 * 60_000, ...(windows ? { shell: true } : {}) };
  if (!existsSync(path.join(folder, "node_modules"))) await run(npm, ["install", "--no-audit", "--no-fund"], options);
  await run(npm, ["run", "build"], options);
  await run(npm, ["run", "package"], options);
  await run(install.cli, ["--install-extension", path.join(folder, "t3-code-devin.vsix"), "--force"], { env, timeout: 5 * 60_000, ...(windows ? { shell: true } : {}) });
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Writes through a temp file and a rename, so Devin never reads half a file; follows a symlinked file. */
async function writeText(file: string, text: string): Promise<void> {
  const target = await fs.realpath(file).catch(() => file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, text);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class DevinSetup {
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly nodePath: string;
  private readonly mainPath: string;
  private readonly repoDir: string;
  private readonly stateFile: string;
  private readonly noticesFolder: string;
  private readonly platformKey: string;

  constructor(private readonly options: DevinSetupOptions = {}) {
    this.home = options.home ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.nodePath = options.nodePath ?? process.execPath;
    const here = path.dirname(fileURLToPath(import.meta.url));
    // dist/src/devin/setup.js
    this.mainPath = options.mainPath ?? path.resolve(here, "..", "main.js");
    this.repoDir = options.repoDir ?? path.resolve(here, "..", "..", "..");
    this.stateFile = path.join(configFolder(options.configDir), "devin-setup.json");
    this.noticesFolder = options.configDir === undefined ? noticesFolder() : path.join(configFolder(options.configDir), "notices");
    const os_ = this.platform === "win32" ? "windows" : this.platform;
    const arch = options.arch ?? process.arch;
    this.platformKey = `${os_}-${arch === "arm64" ? "aarch64" : "x86_64"}`;
  }

  get registryFile(): string {
    return path.join(this.home, ".windsurf", "acp", "registry.json");
  }

  get extensionsFolder(): string {
    return path.join(this.home, ".devin", "extensions");
  }

  get settingsFile(): string {
    if (this.platform === "darwin") return path.join(this.home, "Library", "Application Support", "Devin", "User", "settings.json");
    if (this.platform === "win32") return path.join(this.env.APPDATA ?? path.join(this.home, "AppData", "Roaming"), "Devin", "User", "settings.json");
    return path.join(this.home, ".config", "Devin", "User", "settings.json");
  }

  /** Checks once and adds or removes what's needed. Never throws. */
  async sync(): Promise<DevinSetupReport> {
    let release: (() => Promise<void>) | undefined;
    try {
      release = await this.lock();
      if (release === undefined) return { devin: "unknown", changes: [], removed: false, problems: [] };
      const detected = await (this.options.detect ?? (() => detectDevin({ home: this.home, platform: this.platform, env: this.env })))();
      const detection: Detection = detected.kind === "unknown" && this.options.forceRemove === true ? { kind: "absent" } : detected;
      const state = await this.readState();
      const report: DevinSetupReport = { devin: detection.kind, changes: [], removed: false, problems: [] };
      if (detection.kind === "present") await this.setUp(detection.install, state, report);
      else if (detection.kind === "absent") await this.tearDown(state, report);
      if (detection.kind !== "unknown") await this.saveState(state);
      return report;
    } catch (error) {
      warn(`Devin setup failed: ${messageOf(error)}`);
      return { devin: "unknown", changes: [], removed: false, problems: [messageOf(error)] };
    } finally {
      await release?.();
    }
  }

  private async setUp(install: DevinInstall, state: SetupState, report: DevinSetupReport): Promise<void> {
    delete state.missingSince;
    await this.step(report, "Devin's agent registry", () => this.setUpRegistry(state, report));
    await this.step(report, "Devin's settings", () => this.setUpSetting(state, report));
    if (this.options.extension !== false) await this.step(report, "the T3 Code for Devin extension", () => this.setUpExtension(install, state, report));
  }

  private async step(report: DevinSetupReport, what: string, body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (error) {
      warn(`Devin setup: can't update ${what}: ${messageOf(error)}`);
      report.problems.push(`can't update ${what}: ${messageOf(error)}`);
    }
  }

  private async readRegistry(): Promise<{ doc: Record<string, unknown>; agents: unknown[] } | undefined> {
    const text = await readText(this.registryFile);
    if (text === undefined) return undefined;
    const doc: unknown = JSON.parse(text);
    if (!isObject(doc) || (doc.agents !== undefined && !Array.isArray(doc.agents))) throw new Error(`${this.registryFile} isn't a registry`);
    return { doc, agents: (doc.agents as unknown[] | undefined) ?? [] };
  }

  private async setUpRegistry(state: SetupState, report: DevinSetupReport): Promise<void> {
    const registry = (await this.readRegistry()) ?? { doc: { version: "1.0.0" }, agents: [] };
    const ours = { archive: "", cmd: this.nodePath, args: [this.mainPath] };
    const entry = registry.agents.find((agent) => isObject(agent) && agent.id === AGENT_ID) as Record<string, unknown> | undefined;
    if (entry === undefined) {
      if (state.managed.registry === true) return;
      registry.agents.push({
        id: AGENT_ID,
        name: "T3 Code",
        version: "0.1.0",
        description: "T3 Code threads via t3-acp-adapter",
        distribution: { binary: { [this.platformKey]: ours } },
      });
      report.changes.push("added T3 Code to Devin's agent registry");
    } else {
      state.managed.registry = true;
      const distribution = isObject(entry.distribution) ? entry.distribution : (entry.distribution = {});
      const binary = isObject(distribution.binary) ? distribution.binary : (distribution.binary = {});
      const current = binary[this.platformKey];
      if (!isObject(current)) {
        binary[this.platformKey] = ours;
        report.changes.push(`added this platform (${this.platformKey}) to T3 Code's entry in Devin's agent registry`);
      } else {
        // Only mend what's broken (Node moved, checkout moved), keeping any extra arguments.
        const args = Array.isArray(current.args) ? current.args : [];
        const cmdBroken = typeof current.cmd !== "string" || !existsSync(current.cmd);
        const mainBroken = typeof args[0] === "string" && args[0].endsWith("main.js") && !existsSync(args[0]);
        if (!cmdBroken && !mainBroken) return;
        binary[this.platformKey] = { ...current, cmd: cmdBroken ? this.nodePath : current.cmd, args: mainBroken ? [this.mainPath, ...args.slice(1)] : args };
        report.changes.push("fixed the Node or adapter path in Devin's agent registry");
      }
    }
    registry.doc.agents = registry.agents;
    await writeText(this.registryFile, `${JSON.stringify(registry.doc, null, 2)}\n`);
    state.managed.registry = true;
  }

  private async setUpSetting(state: SetupState, report: DevinSetupReport): Promise<void> {
    const text = (await readText(this.settingsFile)) ?? "{}\n";
    const root = parseJsonc(text);
    if (root.kind !== "object") throw new Error("settings.json isn't an object");
    const enabled = member(root, ENABLED_KEY);
    if (enabled !== undefined && member(enabled.value, AGENT_ID) !== undefined) {
      state.managed.setting = true;
      return;
    }
    if (state.managed.setting === true) return;
    let next: string;
    if (enabled === undefined) next = insertMember(text, root, ENABLED_KEY, `{ ${JSON.stringify(AGENT_ID)}: true }`);
    else if (enabled.value.kind === "object") next = insertMember(text, enabled.value, AGENT_ID, "true");
    else throw new Error(`${ENABLED_KEY} isn't an object`);
    await writeText(this.settingsFile, next);
    state.managed.setting = true;
    report.changes.push("turned T3 Code on in Devin's settings");
  }

  private async installedExtensions(): Promise<unknown[]> {
    const text = await readText(path.join(this.extensionsFolder, "extensions.json"));
    if (text === undefined) return [];
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  }

  private static extensionId(entry: unknown): string | undefined {
    const id = isObject(entry) && isObject(entry.identifier) ? entry.identifier.id : undefined;
    return typeof id === "string" ? id.toLowerCase() : undefined;
  }

  private async setUpExtension(install: DevinInstall, state: SetupState, report: DevinSetupReport): Promise<void> {
    const installed = (await this.installedExtensions()).some((entry) => DevinSetup.extensionId(entry) === EXTENSION_ID);
    if (installed) {
      state.managed.extension = true;
      delete state.extensionFailedAt;
      return;
    }
    if (state.managed.extension === true) return;
    const sinceFailure = state.extensionFailedAt === undefined ? Infinity : this.now() - state.extensionFailedAt;
    // A negative gap means the clock went back: retry rather than wait.
    if (sinceFailure >= 0 && sinceFailure < EXTENSION_RETRY_MS) return;
    info("Devin setup: building and installing the T3 Code for Devin extension");
    try {
      await (this.options.installExtension ?? ((target) => buildAndInstallExtension(target, this.repoDir, this.nodePath)))(install);
    } catch (error) {
      state.extensionFailedAt = this.now();
      throw error;
    }
    delete state.extensionFailedAt;
    state.managed.extension = true;
    report.changes.push("installed the T3 Code for Devin extension");
  }

  private async tearDown(state: SetupState, report: DevinSetupReport): Promise<void> {
    if (!(await this.hasTraces())) {
      state.managed = {};
      delete state.missingSince;
      delete state.extensionFailedAt;
      return;
    }
    if (this.options.removeNow !== true && this.options.forceRemove !== true) {
      // Devin's own updates swap the app out for a moment: only act on a second sighting.
      if (state.missingSince === undefined) {
        state.missingSince = this.now();
        return;
      }
      const missingFor = this.now() - state.missingSince;
      if (missingFor < 0) {
        // The clock went back: start the wait again.
        state.missingSince = this.now();
        return;
      }
      if (missingFor < REMOVE_AFTER_MS) return;
    }
    await this.step(report, "Devin's agent registry", () => this.removeRegistry(report));
    await this.step(report, "Devin's settings", () => this.removeSetting(report));
    await this.step(report, "Devin's extensions", () => this.removeExtension(report));
    if (report.problems.length === 0) {
      state.managed = {};
      delete state.missingSince;
      delete state.extensionFailedAt;
    }
    report.removed = report.changes.length > 0;
  }

  private async hasTraces(): Promise<boolean> {
    const registry = await this.readRegistry().catch(() => undefined);
    if (registry?.agents.some((agent) => isObject(agent) && agent.id === AGENT_ID)) return true;
    const settings = await readText(this.settingsFile).catch(() => undefined);
    if (settings !== undefined) {
      try {
        const root = parseJsonc(settings);
        if ([ENABLED_KEY, PREFERENCES_KEY].some((key) => member(member(root, key)?.value, AGENT_ID) !== undefined)) return true;
      } catch {
        // Unreadable settings: nothing the adapter could remove from them.
      }
    }
    if ((await this.ourExtensionFolders()).length > 0) return true;
    const ids = new Set([EXTENSION_ID, ...OLD_EXTENSION_IDS]);
    return (await this.installedExtensions().catch(() => [])).some((entry) => ids.has(DevinSetup.extensionId(entry) ?? ""));
  }

  private async removeRegistry(report: DevinSetupReport): Promise<void> {
    const registry = await this.readRegistry();
    if (registry === undefined) return;
    const agents = registry.agents.filter((agent) => !(isObject(agent) && agent.id === AGENT_ID));
    if (agents.length === registry.agents.length) return;
    const others = Object.keys(registry.doc).filter((key) => key !== "version" && key !== "agents");
    if (agents.length === 0 && others.length === 0) await fs.rm(this.registryFile, { force: true });
    else await writeText(this.registryFile, `${JSON.stringify({ ...registry.doc, agents }, null, 2)}\n`);
    report.changes.push("removed T3 Code from Devin's agent registry");
  }

  private async removeSetting(report: DevinSetupReport): Promise<void> {
    let text = await readText(this.settingsFile);
    if (text === undefined) return;
    const original = text;
    for (const key of [ENABLED_KEY, PREFERENCES_KEY]) {
      const object = member(parseJsonc(text), key)?.value;
      if (object?.kind === "object" && member(object, AGENT_ID) !== undefined) text = removeMember(text, object as JsoncNode & { kind: "object" }, AGENT_ID);
    }
    if (text === original) return;
    await writeText(this.settingsFile, text);
    report.changes.push("removed T3 Code from Devin's settings");
  }

  private async ourExtensionFolders(): Promise<string[]> {
    const names = await fs.readdir(this.extensionsFolder).catch(() => [] as string[]);
    const prefixes = [EXTENSION_ID, ...OLD_EXTENSION_IDS].map((id) => `${id}-`);
    return names.filter((name) => prefixes.some((prefix) => name.toLowerCase().startsWith(prefix)));
  }

  private async removeExtension(report: DevinSetupReport): Promise<void> {
    const folders = await this.ourExtensionFolders();
    // The folders first: a damaged list file below must not leave the extension itself behind.
    for (const folder of folders) await fs.rm(path.join(this.extensionsFolder, folder), { recursive: true, force: true });
    let listed = false;
    const ids = new Set([EXTENSION_ID, ...OLD_EXTENSION_IDS]);
    try {
      const list = await this.installedExtensions();
      const kept = list.filter((entry) => !ids.has(DevinSetup.extensionId(entry) ?? ""));
      listed = kept.length !== list.length;
      if (listed) await writeText(path.join(this.extensionsFolder, "extensions.json"), JSON.stringify(kept));
    } catch (error) {
      warn(`Devin setup: can't tidy Devin's extensions.json: ${messageOf(error)}`);
    }
    try {
      const obsoleteFile = path.join(this.extensionsFolder, ".obsolete");
      const obsoleteText = await readText(obsoleteFile);
      const obsolete: unknown = obsoleteText === undefined || obsoleteText.trim() === "" ? undefined : JSON.parse(obsoleteText);
      if (isObject(obsolete)) {
        const left = Object.fromEntries(Object.entries(obsolete).filter(([name]) => !folders.includes(name)));
        if (Object.keys(left).length !== Object.keys(obsolete).length) await writeText(obsoleteFile, JSON.stringify(left));
      }
    } catch (error) {
      warn(`Devin setup: can't tidy Devin's extensions/.obsolete: ${messageOf(error)}`);
    }
    // The extension made this folder to receive pop-ups; with it gone, notices must go to the chat.
    await fs.rm(this.noticesFolder, { recursive: true, force: true });
    if (folders.length > 0 || listed) report.changes.push("removed the T3 Code for Devin extension");
  }

  private async readState(): Promise<SetupState> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.stateFile, "utf8"));
      if (!isObject(parsed)) return { managed: {} };
      const managed = isObject(parsed.managed) ? parsed.managed : {};
      return {
        managed: {
          ...(managed.registry === true ? { registry: true } : {}),
          ...(managed.setting === true ? { setting: true } : {}),
          ...(managed.extension === true ? { extension: true } : {}),
        },
        ...(typeof parsed.missingSince === "number" ? { missingSince: parsed.missingSince } : {}),
        ...(typeof parsed.extensionFailedAt === "number" ? { extensionFailedAt: parsed.extensionFailedAt } : {}),
      };
    } catch {
      return { managed: {} };
    }
  }

  private async saveState(state: SetupState): Promise<void> {
    await writeText(this.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  /** One setup at a time across adapter processes; a busy lock means another one is on it. */
  private async lock(): Promise<(() => Promise<void>) | undefined> {
    const file = `${this.stateFile}.lock`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await (await fs.open(file, "wx")).close();
        return () => fs.rm(file, { force: true }).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
        const stat = await fs.stat(file).catch(() => undefined);
        if (stat === undefined) continue;
        if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) {
          debug("Devin setup: another adapter process is already on it");
          return undefined;
        }
        await fs.rm(file, { force: true }).catch(() => undefined);
      }
    }
    return undefined;
  }
}

/** The chat or pop-up notice for a setup that changed something, if it did. */
export function setupNotice(report: DevinSetupReport): string | undefined {
  if (report.changes.length === 0) return undefined;
  const list = report.changes.join("; ");
  if (report.removed) return `T3 adapter: Devin Desktop is no longer installed, so its T3 Code setup was removed (${list}).`;
  return `T3 adapter: Devin Desktop is installed, so T3 Code was set up in it (${list}). If Devin is open, run "Devin: Reload ACP Connections", then pick T3 Code in the agent chip.`;
}
