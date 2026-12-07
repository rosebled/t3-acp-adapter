/**
 * T3 Code for Devin: shows the file edits t3-acp-adapter hands over as JSON entries, with Keep /
 * Reject on each, in Devin Desktop or any VS Code-based editor.
 */

import { execFile } from "node:child_process";
import { existsSync, promises as fs, watch as watchDirectory, type FSWatcher } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import { recordRejected } from "../../src/t3/rejected.js";
import { reviewFolder, type ReviewEntry } from "../../src/devin/review.js";
import { NOTICE_FORMAT, noticesFolder, type NoticeAction } from "../../src/notices.js";
import {
  changedLines,
  entryState,
  isExpired,
  replacedText,
  parseEntry,
  sortNewestFirst,
  type EntryState,
  type ReviewItem,
} from "./state.js";

interface ShownItem {
  readonly item: ReviewItem;
  readonly state: EntryState;
  /** The text the state was computed against, so line labels need no extra read. */
  readonly text: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pathInWorkspace(fsPath: string): boolean {
  return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath)) !== undefined;
}

function displayPath(fsPath: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  if (folder === undefined) return fsPath;
  return path.relative(folder.uri.fsPath, fsPath);
}

/** A path as the editor spells it (Windows drive letters lowercased), for comparing paths. */
function pathKey(fsPath: string): string {
  return vscode.Uri.file(fsPath).fsPath;
}

function documentFor(fsPath: string): vscode.TextDocument | undefined {
  const key = pathKey(fsPath);
  return vscode.workspace.textDocuments.find((document) => document.uri.scheme === "file" && pathKey(document.uri.fsPath) === key);
}

/** The watch folder, the entries in it and what each can do against the current text. */
class ReviewModel implements vscode.Disposable {
  readonly folder = reviewFolder();
  private readonly items = new Map<string, ReviewItem>();
  private readonly shown = new Map<string, ShownItem>();
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChange = this.change.event;
  private watcher: vscode.FileSystemWatcher | undefined;
  private fsWatcher: FSWatcher | undefined;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private recomputeTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly log: vscode.OutputChannel) {}

  logLine(message: string): void {
    this.log.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  start(): void {
    this.enqueue(async () => {
      try {
        await fs.mkdir(this.folder, { recursive: true });
      } catch (error) {
        this.logLine(`can't create ${this.folder}: ${messageOf(error)}`);
        return;
      }
      this.watch();
      await this.readEntries();
      await this.recomputeNow();
    });
  }

  private watch(): void {
    try {
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.folder), "*.json"));
      this.watcher.onDidCreate(() => this.scheduleReload());
      this.watcher.onDidChange(() => this.scheduleReload());
      this.watcher.onDidDelete(() => this.scheduleReload());
    } catch (error) {
      this.logLine(`can't watch ${this.folder}: ${messageOf(error)}`);
    }
    // The editor's watcher can miss a folder outside the workspace; a plain fs watcher doesn't.
    try {
      this.fsWatcher = watchDirectory(this.folder, { persistent: false }, () => this.scheduleReload());
      this.fsWatcher.on("error", (error) => this.logLine(`folder watch failed: ${messageOf(error)}`));
    } catch (error) {
      this.logLine(`folder watch failed: ${messageOf(error)}`);
    }
  }

  scheduleReload(): void {
    if (this.disposed) return;
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.enqueue(async () => {
        await this.readEntries();
        await this.recomputeNow();
      });
    }, 150);
  }

  scheduleRecompute(): void {
    if (this.disposed) return;
    if (this.recomputeTimer !== undefined) clearTimeout(this.recomputeTimer);
    this.recomputeTimer = setTimeout(() => {
      this.recomputeTimer = undefined;
      this.enqueue(async () => this.recomputeNow());
    }, 200);
  }

  /** Reads the folder again: bad entries are ignored, old ones deleted. */
  private async readEntries(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.folder);
    } catch (error) {
      this.logLine(`can't read ${this.folder}: ${messageOf(error)}`);
      this.items.clear();
      return;
    }
    const now = new Date();
    const next = new Map<string, ReviewItem>();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.folder, name);
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        continue; // withdrawn while reading
      }
      const item = parseEntry(file, text);
      if (item === null) continue;
      if (isExpired(item, now)) {
        try {
          await fs.rm(file, { force: true });
          this.logLine(`dropped an entry older than 14 days: ${name}`);
        } catch (error) {
          this.logLine(`can't delete ${name}: ${messageOf(error)}`);
        }
        continue;
      }
      next.set(file, item);
    }
    this.items.clear();
    for (const [file, item] of next) this.items.set(file, item);
  }

  private async currentText(fsPath: string): Promise<string | null> {
    // Unsaved text wins; otherwise what is on disk.
    const document = documentFor(fsPath);
    if (document !== undefined && document.isDirty) return document.getText();
    try {
      return await fs.readFile(fsPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") this.logLine(`can't read ${fsPath}: ${messageOf(error)}`);
      return null;
    }
  }

  private async recomputeNow(): Promise<void> {
    const next = new Map<string, ShownItem>();
    for (const [file, item] of [...this.items]) {
      const entry = item.entry;
      if (!pathInWorkspace(entry.path)) continue;
      const text = await this.currentText(entry.path);
      if (!this.items.has(file)) continue; // kept or dismissed meanwhile
      const state = entryState(entry, text);
      if (state.kind === "noop") {
        this.items.delete(file);
        try {
          await fs.rm(file, { force: true });
          this.logLine(`removed an edit that was already taken back: ${path.basename(file)}`);
        } catch (error) {
          this.logLine(`can't delete ${path.basename(file)}: ${messageOf(error)}`);
        }
        continue;
      }
      next.set(file, { item, state, text: text ?? "" });
    }
    this.shown.clear();
    for (const [file, shown] of next) if (this.items.has(file)) this.shown.set(file, shown);
    this.fireChange();
  }

  private fireChange(): void {
    if (!this.disposed) this.change.fire();
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue
      .then(() => (this.disposed ? undefined : task()))
      .catch((error: unknown) => this.logLine(`review folder update failed: ${messageOf(error)}`));
  }

  /** Runs a user action after every folder read and other action before it, one at a time. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  item(file: string): ReviewItem | undefined {
    return this.items.get(file);
  }

  stateOf(file: string): ShownItem | undefined {
    return this.shown.get(file);
  }

  forPath(fsPath: string): ShownItem[] {
    const key = pathKey(fsPath);
    return [...this.shown.values()].filter((shown) => pathKey(shown.item.entry.path) === key);
  }

  hasPath(fsPath: string): boolean {
    return this.forPath(fsPath).length > 0;
  }

  /** Whether a tracked file is this path or inside it (a folder deleted or renamed as a whole). */
  hasPathAtOrUnder(fsPath: string): boolean {
    const key = pathKey(fsPath);
    const prefix = key.endsWith(path.sep) ? key : key + path.sep;
    return [...this.shown.values()].some((shown) => {
      const tracked = pathKey(shown.item.entry.path);
      return tracked === key || tracked.startsWith(prefix);
    });
  }

  /** Shown items grouped by file, files in path order and each file's edits in index order. */
  byFile(): Array<[string, ShownItem[]]> {
    const groups = new Map<string, ShownItem[]>();
    for (const shown of this.shown.values()) {
      const key = pathKey(shown.item.entry.path);
      const list = groups.get(key) ?? [];
      list.push(shown);
      groups.set(key, list);
    }
    return [...groups.entries()]
      .map(([fsPath, items]): [string, ShownItem[]] => [fsPath, [...items].sort((a, b) => a.item.entry.index - b.item.entry.index)])
      .sort(([left], [right]) => left.localeCompare(right));
  }

  all(): ShownItem[] {
    return [...this.shown.values()];
  }

  /** Pending edits, created files included: everything still waiting for a decision. */
  pendingCount(): number {
    return this.all().filter((shown) => shown.state.kind === "pending" || shown.state.kind === "created").length;
  }

  async removeEntries(files: Iterable<string>): Promise<void> {
    let removed = false;
    for (const file of files) {
      this.items.delete(file);
      this.shown.delete(file);
      try {
        await fs.rm(file, { force: true });
      } catch (error) {
        this.logLine(`can't delete ${path.basename(file)}: ${messageOf(error)}`);
      }
      removed = true;
    }
    if (removed) this.fireChange();
  }

  dispose(): void {
    this.disposed = true;
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer);
    if (this.recomputeTimer !== undefined) clearTimeout(this.recomputeTimer);
    this.watcher?.dispose();
    this.fsWatcher?.close();
    this.change.dispose();
  }
}

function hoverMarkdown(entry: ReviewEntry): vscode.MarkdownString {
  const markdown = new vscode.MarkdownString();
  const replaced = replacedText(entry);
  if (replaced === "") {
    markdown.appendText("T3 added these lines");
    return markdown;
  }
  const fence = replaced.includes("```") ? "~~~~" : "```";
  markdown.appendMarkdown(`T3 replaced:\n\n${fence}\n${replaced}\n${fence}\n`);
  return markdown;
}

class FileNode {
  readonly kind = "file";
  constructor(
    readonly fsPath: string,
    readonly items: ShownItem[],
  ) {}
}

class EditNode {
  readonly kind = "edit";
  constructor(readonly shown: ShownItem) {}
}

type TreeNode = FileNode | EditNode;

class ReviewTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly model: ReviewModel) {}

  refresh(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }

  getChildren(node?: TreeNode): TreeNode[] {
    if (node === undefined) return this.model.byFile().map(([fsPath, items]) => new FileNode(fsPath, items));
    if (node.kind === "file") return node.items.map((shown) => new EditNode(shown));
    return [];
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    if (node.kind === "file") {
      const item = new vscode.TreeItem(displayPath(node.fsPath), vscode.TreeItemCollapsibleState.Expanded);
      item.resourceUri = vscode.Uri.file(node.fsPath);
      item.description = `${node.items.length}`;
      item.iconPath = vscode.ThemeIcon.File;
      item.tooltip = node.fsPath;
      item.contextValue = "t3File";
      return item;
    }
    const { item, state } = node.shown;
    const label = this.editLabel(node.shown);
    const treeItem = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    treeItem.iconPath = new vscode.ThemeIcon(state.kind === "created" ? "new-file" : "diff");
    treeItem.command = { command: "t3EditReview.open", title: "Open", arguments: [node] };
    if (state.kind === "stale") {
      treeItem.description = state.reason;
      treeItem.iconPath = new vscode.ThemeIcon("warning");
      treeItem.contextValue = "t3Stale";
      treeItem.tooltip = state.reason;
    } else if (state.kind === "created") {
      treeItem.contextValue = "t3Created";
      if (item.entry.turn !== undefined) treeItem.description = item.entry.turn;
    } else {
      treeItem.contextValue = "t3Pending";
      if (item.entry.turn !== undefined) treeItem.description = item.entry.turn;
    }
    return treeItem;
  }

  private editLabel(shown: ShownItem): string {
    if (shown.state.kind === "created") return "Created file";
    if (shown.state.kind === "stale") return "Stale change";
    if (shown.state.kind === "pending") {
      const lines = changedLines(shown.item.entry, shown.text, shown.state.start, shown.state.end);
      if ("removedAt" in lines) return `Removed before line ${lines.removedAt + 1}`;
      return lines.startLine === lines.endLine ? `Line ${lines.startLine + 1}` : `Lines ${lines.startLine + 1}–${lines.endLine + 1}`;
    }
    return shown.item.entry.turn ?? "Change";
  }
}

function lens(range: vscode.Range, title: string, command: string, file: string): vscode.CodeLens {
  return new vscode.CodeLens(range, { title, command, arguments: [file] });
}

class ReviewLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly model: ReviewModel) {}

  fire(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.uri.scheme !== "file") return [];
    const lenses: vscode.CodeLens[] = [];
    for (const shown of this.model.forPath(document.uri.fsPath)) {
      const file = shown.item.file;
      const turn = shown.item.entry.turn;
      if (shown.state.kind === "created") {
        const range = new vscode.Range(0, 0, 0, 0);
        lenses.push(
          new vscode.CodeLens(range, { title: "T3 created this file", command: "t3EditReview.label" }),
          lens(range, "$(check) Keep", "t3EditReview.keep", file),
          lens(range, "$(discard) Delete", "t3EditReview.reject", file),
        );
      } else if (shown.state.kind === "pending") {
        const lines = changedLines(shown.item.entry, shown.text, shown.state.start, shown.state.end);
        const first = "removedAt" in lines ? lines.removedAt : lines.startLine;
        const line = Math.min(first, Math.max(document.lineCount - 1, 0));
        const range = new vscode.Range(line, 0, line, 0);
        lenses.push(lens(range, "$(check) Keep", "t3EditReview.keep", file), lens(range, "$(discard) Reject", "t3EditReview.reject", file));
        if (turn !== undefined) lenses.push(new vscode.CodeLens(range, { title: `T3: ${turn}`, command: "t3EditReview.label" }));
      }
    }
    return lenses;
  }
}

/**
 * Shows the adapter's Devin health notices as pop-ups: one JSON file per notice in the notices
 * folder, shown and then deleted. The folder's existence is what tells the adapter to use pop-ups
 * rather than the chat, so it is created here on activation.
 */
class HealthNotices implements vscode.Disposable {
  private readonly folder = noticesFolder();
  private readonly seen = new Set<string>();
  private watcher: vscode.FileSystemWatcher | undefined;
  private fsWatcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private updating = false;
  private disposed = false;

  constructor(
    private readonly log: vscode.OutputChannel,
    /** This extension's install folder, to tell whether an update changed its own code. */
    private readonly extensionPath: string,
  ) {}

  start(): void {
    this.enqueue(async () => {
      try {
        await fs.mkdir(this.folder, { recursive: true });
      } catch (error) {
        this.log.appendLine(`[${new Date().toISOString()}] can't create ${this.folder}: ${messageOf(error)}`);
        return;
      }
      if (this.disposed) return;
      this.watch();
      await this.showNew();
    });
  }

  private watch(): void {
    try {
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.folder), "*.json"));
      this.watcher.onDidCreate(() => this.schedule());
      this.watcher.onDidChange(() => this.schedule());
    } catch (error) {
      this.log.appendLine(`[${new Date().toISOString()}] can't watch ${this.folder}: ${messageOf(error)}`);
    }
    // As for edit review, the editor's watcher can miss a folder outside the workspace.
    try {
      this.fsWatcher = watchDirectory(this.folder, { persistent: false }, () => this.schedule());
      this.fsWatcher.on("error", (error) => this.log.appendLine(`[${new Date().toISOString()}] notices watch failed: ${messageOf(error)}`));
    } catch (error) {
      this.log.appendLine(`[${new Date().toISOString()}] notices watch failed: ${messageOf(error)}`);
    }
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.enqueue(() => this.showNew());
    }, 150);
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue
      .then(() => (this.disposed ? undefined : task()))
      .catch((error: unknown) => this.log.appendLine(`[${new Date().toISOString()}] notice update failed: ${messageOf(error)}`));
  }

  /** Shows every notice not shown yet, then deletes its file. */
  private async showNew(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.folder);
    } catch (error) {
      this.log.appendLine(`[${new Date().toISOString()}] can't read ${this.folder}: ${messageOf(error)}`);
      return;
    }
    for (const name of names) {
      if (name.endsWith(".claimed")) {
        // Left by a window that closed between claiming a notice and deleting it.
        const claimed = path.join(this.folder, name);
        const stat = await fs.stat(claimed).catch(() => undefined);
        if (stat !== undefined && Date.now() - stat.mtimeMs > 60_000) await fs.rm(claimed, { force: true }).catch(() => undefined);
        continue;
      }
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.folder, name);
      if (this.seen.has(file)) continue;
      let stat;
      let raw: string;
      try {
        stat = await fs.stat(file);
        raw = await fs.readFile(file, "utf8");
      } catch {
        continue; // withdrawn while reading
      }
      let entry: unknown;
      try {
        entry = JSON.parse(raw);
      } catch {
        // A writer may still be finishing; only an old unreadable file is deleted.
        if (Date.now() - stat.mtimeMs > 60_000) {
          this.seen.add(file);
          await fs.rm(file, { force: true }).catch((error: unknown) => {
            this.log.appendLine(`[${new Date().toISOString()}] can't delete ${name}: ${messageOf(error)}`);
          });
        }
        continue;
      }
      if (!isObject(entry) || entry.format !== NOTICE_FORMAT || typeof entry.message !== "string" || entry.message === "") {
        // A newer adapter's shape: leave it for an extension that knows it.
        this.seen.add(file);
        continue;
      }
      if (entry.level !== "warning" && entry.level !== "info") {
        this.seen.add(file);
        continue;
      }
      // Every open Devin window watches this folder: the one that renames the file first shows it.
      const claimed = `${file}.${process.pid}.claimed`;
      try {
        await fs.rename(file, claimed);
      } catch {
        continue; // another window took it
      }
      const action = updateAction(entry.action);
      if (entry.level === "warning") void vscode.window.showWarningMessage(entry.message);
      else if (action !== undefined) void this.showUpdate(entry.message, action);
      else void vscode.window.showInformationMessage(entry.message);
      try {
        await fs.rm(claimed, { force: true });
      } catch (error) {
        this.log.appendLine(`[${new Date().toISOString()}] can't delete ${name}: ${messageOf(error)}`);
      }
    }
  }

  /** An update notice: the pop-up offers Update / Later when the extension can apply it. */
  private async showUpdate(message: string, action: NoticeAction): Promise<void> {
    if (!action.canApply) {
      void vscode.window.showInformationMessage(message);
      return;
    }
    const choice = await vscode.window.showInformationMessage(message, "Update", "Later");
    if (choice !== "Update") return;
    await this.applyUpdate(action);
  }

  /** Pulls and rebuilds the adapter, only on request, and only one at a time. */
  private async applyUpdate(action: NoticeAction): Promise<void> {
    if (this.updating) return;
    this.updating = true;
    try {
      let result: UpdateResult;
      try {
        result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Updating T3 adapter…", cancellable: false },
          async () => this.runUpdate(action),
        );
      } catch (error) {
        const step = error instanceof UpdateStepError ? error.step : "the update";
        const detail = error instanceof UpdateStepError ? error.message : messageOf(error);
        const choice = await vscode.window.showErrorMessage(`T3 adapter update failed at ${step}: ${detail}`, "Show Log");
        if (choice === "Show Log") this.log.show();
        return;
      }
      if (result === "current") {
        void vscode.window.showInformationMessage("T3 adapter is already up to date.");
        return;
      }
      if (result === "reinstalled") {
        const choice = await vscode.window.showInformationMessage("T3 adapter updated. Reload the window to use it.", "Reload Window");
        if (choice === "Reload Window") void vscode.commands.executeCommand("workbench.action.reloadWindow");
        return;
      }
      const choice = await vscode.window.showInformationMessage("T3 adapter updated. Reload the agent to use it.", "Reload ACP Connections");
      if (choice !== "Reload ACP Connections") return;
      try {
        await vscode.commands.executeCommand("devin.reloadAcpConnections");
      } catch {
        // Other VS Code editors have no Devin command; there the agent is restarted by hand.
        void vscode.window.showInformationMessage("Reload the agent to use the update: start it again from this chat.");
      }
    } finally {
      this.updating = false;
    }
  }

  /**
   * `git pull --ff-only` and a build of the adapter, plus the extension when its own code changed.
   * The checkout is checked again first: it may have changed since the notice was shown.
   */
  private async runUpdate(action: NoticeAction): Promise<UpdateResult> {
    const repo = action.repo;
    const env = commandEnv(action.nodePath);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmOptions = (cwd: string): { cwd: string; env: NodeJS.ProcessEnv; shell?: boolean } => ({
      cwd,
      env,
      // npm on Windows is a .cmd shim, which execFile needs a shell to run; git doesn't.
      ...(process.platform === "win32" ? { shell: true } : {}),
    });
    const git = (args: string[], step: string): Promise<string> => this.exec("git", args, { cwd: repo, env }, step);

    // Another Devin window may be updating the same checkout.
    const release = await acquireLock(path.join(path.dirname(this.folder), "update.lock"));
    if (release === undefined) throw new UpdateStepError("the start", "another window is already updating the T3 adapter");
    try {
      const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], "git rev-parse")).trim();
      if (branch !== "main") throw new UpdateStepError("the start", `the adapter checkout is on ${branch}, not main; update it yourself`);
      if ((await git(["status", "--porcelain"], "git status")).trim() !== "") {
        throw new UpdateStepError("the start", "the adapter checkout has local changes; update it yourself (git pull, then npm run build)");
      }

      const before = (await git(["rev-parse", "HEAD"], "git rev-parse HEAD")).trim();
      await git(["pull", "--ff-only"], "git pull");
      const after = (await git(["rev-parse", "HEAD"], "git rev-parse HEAD")).trim();
      if (before === after) return "current";
      const changed = (await git(["diff", "--name-only", before, after], "git diff"))
        .split("\n")
        .map((file) => file.trim())
        .filter((file) => file !== "");

      const needsInstall = (folder: string, prefix: string): boolean =>
        !existsSync(path.join(folder, "node_modules")) || changed.some((file) => file === `${prefix}package.json` || file === `${prefix}package-lock.json`);
      if (needsInstall(repo, "")) await this.exec(npm, ["install", "--no-audit", "--no-fund"], npmOptions(repo), "npm install");
      await this.exec(npm, ["run", "build"], npmOptions(repo), "npm run build");

      // The extension bundles some of the adapter's own files too, so rather than guess from the
      // changed paths, rebuild it and compare with the copy that's running.
      const extension = path.join(repo, "extension");
      if (needsInstall(extension, "extension/")) {
        await this.exec(npm, ["install", "--no-audit", "--no-fund"], npmOptions(extension), "npm install (extension)");
      }
      await this.exec(npm, ["run", "build"], npmOptions(extension), "npm run build (extension)");
      // package.json too: it holds the commands, menus and views.
      const unchanged =
        (await sameFile(path.join(extension, "dist", "extension.js"), path.join(this.extensionPath, "dist", "extension.js"))) &&
        (await sameManifest(path.join(extension, "package.json"), path.join(this.extensionPath, "package.json")));
      if (unchanged) return "updated";
      await this.exec(npm, ["run", "package"], npmOptions(extension), "npm run package (extension)");
      await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(path.join(extension, "t3-code-devin.vsix")));
      return "reinstalled";
    } finally {
      await release();
    }
  }

  private exec(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; shell?: boolean }, step: string): Promise<string> {
    this.log.appendLine(`[${new Date().toISOString()}] ${step}: ${command} ${args.join(" ")}`);
    return new Promise<string>((resolve, reject) => {
      execFile(command, args, { ...options, timeout: 10 * 60_000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (stdout !== "") this.log.append(stdout);
        if (stderr !== "") this.log.append(stderr);
        if (error === null) resolve(stdout);
        else reject(new UpdateStepError(step, lastLine(stderr) || error.message));
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.watcher?.dispose();
    this.fsWatcher?.close();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** An update action a notice may carry; anything else is left to an extension that knows it. */
function updateAction(value: unknown): NoticeAction | undefined {
  if (!isObject(value) || value.kind !== "update") return undefined;
  if (typeof value.repo !== "string" || value.repo === "" || typeof value.nodePath !== "string" || value.nodePath === "") return undefined;
  return {
    kind: "update",
    repo: value.repo,
    nodePath: value.nodePath,
    extensionChanged: value.extensionChanged === true,
    canApply: value.canApply === true,
  };
}

/** The PATH the editor's own process has, with the adapter's Node install first. */
function commandEnv(nodePath: string): NodeJS.ProcessEnv {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return { ...process.env, [key]: `${path.dirname(nodePath)}${path.delimiter}${process.env[key] ?? ""}` };
}

/** The last non-empty line of a command's stderr, for the error message. */
function lastLine(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const line = lines.at(-1) ?? "";
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** What an update did: nothing new, the adapter only, or the extension too (needs a window reload). */
type UpdateResult = "current" | "updated" | "reinstalled";

/** A lock file shared by every window; one older than 15 minutes is left from a crash and taken over. */
async function acquireLock(file: string): Promise<(() => Promise<void>) | undefined> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(file, "wx");
      await handle.close();
      return () => fs.rm(file, { force: true }).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      const stat = await fs.stat(file).catch(() => undefined);
      // Gone already: its holder just finished, so try again rather than delete someone else's lock.
      if (stat === undefined) continue;
      if (Date.now() - stat.mtimeMs < 15 * 60_000) return undefined;
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }
  return undefined;
}

async function sameFile(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([fs.readFile(left), fs.readFile(right)]);
    return a.equals(b);
  } catch {
    return false;
  }
}

/** Two package.json files say the same, ignoring the `__metadata` the editor adds on install. */
async function sameManifest(left: string, right: string): Promise<boolean> {
  const read = async (file: string): Promise<string> => {
    const { __metadata: _ignored, ...manifest } = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
    return JSON.stringify(manifest);
  };
  try {
    return (await read(left)) === (await read(right));
  } catch {
    return false;
  }
}

/** A failed step of an update, named for the error message. */
class UpdateStepError extends Error {
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(message);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("T3 Code for Devin");
  context.subscriptions.push(log);

  const notices = new HealthNotices(log, context.extensionPath);
  context.subscriptions.push(notices);
  notices.start();

  const model = new ReviewModel(log);
  context.subscriptions.push(model);

  const tree = new ReviewTree(model);
  context.subscriptions.push(tree);
  context.subscriptions.push(vscode.window.createTreeView("t3EditReview.changes", { treeDataProvider: tree }));

  const lenses = new ReviewLensProvider(model);
  context.subscriptions.push(lenses);
  context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: "file" }, lenses));

  const decoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  context.subscriptions.push(decoration);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "t3EditReview.changes.focus";
  context.subscriptions.push(status);

  function refreshDecorations(only?: vscode.TextEditor): void {
    const editors = only === undefined ? vscode.window.visibleTextEditors : [only];
    for (const editor of editors) {
      if (editor.document.uri.scheme !== "file") continue;
      const options: vscode.DecorationOptions[] = [];
      for (const shown of model.forPath(editor.document.uri.fsPath)) {
        if (shown.state.kind !== "pending") continue;
        const lines = changedLines(shown.item.entry, shown.text, shown.state.start, shown.state.end);
        // Removed lines leave nothing to highlight; their Keep / Reject still shows.
        if ("removedAt" in lines) continue;
        const endLine = Math.min(lines.endLine, Math.max(editor.document.lineCount - 1, 0));
        const startLine = Math.min(lines.startLine, endLine);
        const range = new vscode.Range(startLine, 0, endLine, editor.document.lineAt(endLine).text.length);
        options.push({ range, hoverMessage: hoverMarkdown(shown.item.entry) });
      }
      editor.setDecorations(decoration, options);
    }
  }

  function refreshAll(): void {
    tree.refresh();
    lenses.fire();
    refreshDecorations();
    const pending = model.pendingCount();
    if (pending > 0) {
      status.text = `$(diff) T3: ${pending} change${pending === 1 ? "" : "s"}`;
      status.tooltip = "Review the file edits T3 Code made";
      status.show();
    } else {
      status.hide();
    }
    void Promise.resolve(vscode.commands.executeCommand("setContext", "t3EditReview.hasChanges", model.all().length > 0)).catch(
      (error: unknown) => model.logLine(`can't set the view's context: ${messageOf(error)}`),
    );
  }

  context.subscriptions.push(model.onDidChange(refreshAll));

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.scheme !== "file") return;
      if (model.hasPath(event.document.uri.fsPath)) model.scheduleRecompute();
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme !== "file") return;
      if (model.hasPath(document.uri.fsPath)) model.scheduleRecompute();
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => refreshDecorations()),
    // Closing an unsaved file brings back what is on disk.
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === "file" && model.hasPath(document.uri.fsPath)) model.scheduleRecompute();
    }),
  );

  // Changes made outside the editor (git checkout, another tool, a deleted file).
  const diskWatcher = vscode.workspace.createFileSystemWatcher("**/*");
  const onDisk = (uri: vscode.Uri): void => {
    if (uri.scheme === "file" && model.hasPathAtOrUnder(uri.fsPath)) model.scheduleRecompute();
  };
  context.subscriptions.push(diskWatcher, diskWatcher.onDidChange(onDisk), diskWatcher.onDidCreate(onDisk), diskWatcher.onDidDelete(onDisk));

  function resolve(arg: unknown): ReviewItem[] {
    if (arg instanceof EditNode) return [arg.shown.item];
    if (arg instanceof FileNode) return arg.items.map((shown) => shown.item);
    if (typeof arg === "string") {
      const item = model.item(arg);
      return item === undefined ? [] : [item];
    }
    return model.all().map((shown) => shown.item);
  }

  async function keepItems(items: ReviewItem[]): Promise<void> {
    await model.removeEntries(items.map((item) => item.file));
  }

  async function rejectOne(item: ReviewItem, quiet: boolean): Promise<boolean> {
    // Already kept or rejected (a double click, or Reject All got there first).
    if (model.item(item.file) === undefined) return true;
    const entry = item.entry;
    const uri = vscode.Uri.file(entry.path);
    let state: EntryState;
    let document: vscode.TextDocument | undefined;
    let version: number | undefined;
    if (entry.oldText === null) {
      // A file T3 created: delete it, but only while it still holds what T3 wrote.
      const open = documentFor(entry.path);
      const text = open !== undefined && open.isDirty ? open.getText() : await readDisk(entry.path);
      state = entryState(entry, text);
    } else {
      try {
        document = documentFor(entry.path) ?? (await vscode.workspace.openTextDocument(uri));
      } catch {
        document = undefined;
      }
      version = document?.version;
      const text = document === undefined ? null : document.getText();
      state = entryState(entry, text);
      // A saved file's copy in the editor should match the disk; if it doesn't (changed outside the
      // editor and not reloaded yet, or deleted), don't edit and save over it.
      if (document !== undefined && text !== null && !document.isDirty && state.kind === "pending") {
        const disk = await readDisk(entry.path);
        if (disk === null || asEditorText(disk, document.eol) !== text) {
          state = { kind: "stale", reason: "the file changed on disk; try again in a moment" };
        }
      }
    }
    if (state.kind === "noop") {
      await model.removeEntries([item.file]);
      return true;
    }
    if (state.kind === "stale") {
      if (!quiet) void vscode.window.showWarningMessage(`T3: can't reject ${displayPath(entry.path)}: ${state.reason}.`);
      return false;
    }
    if (state.kind === "created") {
      const edit = new vscode.WorkspaceEdit();
      edit.deleteFile(uri, { ignoreIfNotExists: true, recursive: false });
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) {
        model.logLine(`can't delete the file T3 created: ${entry.path}`);
        if (!quiet) void vscode.window.showWarningMessage(`T3: can't delete ${displayPath(entry.path)}.`);
        return false;
      }
      await model.removeEntries([item.file]);
      await tellT3(entry, undefined);
      return true;
    }
    if (document === undefined) {
      document = await vscode.workspace.openTextDocument(uri);
    }
    // The positions came from the text read above; if the document changed since, they no longer fit.
    if (version !== undefined && document.version !== version) {
      if (!quiet) void vscode.window.showWarningMessage(`T3: ${displayPath(entry.path)} changed meanwhile; try again.`);
      return false;
    }
    const lines = changedLines(entry, document.getText(), state.start, state.end);
    const line = "removedAt" in lines ? lines.removedAt : lines.startLine;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(document.positionAt(state.start), document.positionAt(state.end)), state.replacement);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      model.logLine(`can't apply the rejection edits to ${entry.path}`);
      if (!quiet) void vscode.window.showWarningMessage(`T3: can't change ${displayPath(entry.path)}.`);
      return false;
    }
    let saved = false;
    try {
      saved = await document.save();
    } catch (error) {
      model.logLine(`can't save ${entry.path}: ${messageOf(error)}`);
    }
    if (!saved) {
      // The change is undone in the editor only; the entry stays until the file is saved.
      if (!quiet) void vscode.window.showWarningMessage(`T3: rejected in the editor, but ${displayPath(entry.path)} couldn't be saved.`);
      return false;
    }
    await model.removeEntries([item.file]);
    await tellT3(entry, line);
    return true;
  }

  async function rejectMany(items: ReviewItem[]): Promise<void> {
    const ordered = sortNewestFirst(items);
    let failed = 0;
    for (const item of ordered) {
      if (model.item(item.file) === undefined) continue; // already handled
      try {
        if (!(await rejectOne(item, true))) failed += 1;
      } catch (error) {
        failed += 1;
        model.logLine(`can't reject ${item.entry.path}: ${messageOf(error)}`);
      }
    }
    if (failed > 0) {
      void vscode.window.showWarningMessage(`T3: ${failed} change${failed === 1 ? "" : "s"} couldn't be rejected, so ${failed === 1 ? "it was" : "they were"} left as is.`);
    }
  }

  async function rejectItems(items: ReviewItem[]): Promise<void> {
    const only = items.length === 1 ? items[0] : undefined;
    if (only !== undefined) {
      await rejectOne(only, false);
      return;
    }
    await rejectMany(items);
  }

  async function dismissItems(items: ReviewItem[]): Promise<void> {
    const stale = items.filter((item) => {
      const shown = model.stateOf(item.file);
      return shown !== undefined && shown.state.kind === "stale";
    });
    await model.removeEntries(stale.map((item) => item.file));
  }

  /** Leaves a note for the adapter, which tells T3 about the rejection with the thread's next message. */
  async function tellT3(entry: ReviewEntry, line: number | undefined): Promise<void> {
    try {
      await recordRejected([
        {
          threadId: entry.threadId,
          path: entry.path,
          oldText: entry.oldText,
          newText: entry.newText,
          source: "reject",
          ...(line !== undefined ? { line } : {}),
        },
      ]);
    } catch (error) {
      model.logLine(`can't record the rejection for T3: ${messageOf(error)}`);
    }
  }

  /** Disk text as the editor holds it: no byte order mark, one kind of line ending. */
  function asEditorText(disk: string, eol: vscode.EndOfLine): string {
    return disk.replace(/^\uFEFF/, "").replace(/\r\n|\r|\n/g, eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
  }

  async function readDisk(fsPath: string): Promise<string | null> {
    try {
      return await fs.readFile(fsPath, "utf8");
    } catch {
      return null;
    }
  }

  async function openNode(node: EditNode): Promise<void> {
    const { item, state } = node.shown;
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(vscode.Uri.file(item.entry.path));
    } catch {
      void vscode.window.showWarningMessage(`T3: ${displayPath(item.entry.path)} can't be opened.`);
      return;
    }
    const editor = await vscode.window.showTextDocument(document, { preview: true });
    const text = node.shown.text;
    let startLine = 0;
    if (state.kind === "pending") {
      const lines = changedLines(item.entry, text, state.start, state.end);
      startLine = "removedAt" in lines ? lines.removedAt : lines.startLine;
    }
    const line = Math.min(startLine, Math.max(document.lineCount - 1, 0));
    editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  function command(name: string, run: (arg?: unknown) => unknown): void {
    context.subscriptions.push(
      vscode.commands.registerCommand(name, async (arg?: unknown) => {
        try {
          await run(arg);
        } catch (error) {
          model.logLine(`${name} failed: ${messageOf(error)}`);
          void vscode.window.showErrorMessage(`T3: ${messageOf(error)}`);
        }
      }),
    );
  }

  command("t3EditReview.label", () => undefined);
  command("t3EditReview.open", (node?: unknown) => (node instanceof EditNode ? openNode(node) : undefined));
  // Actions run one at a time, after any folder read in progress, so none works on stale positions.
  command("t3EditReview.keep", (arg?: unknown) => model.run(() => keepItems(resolve(arg))));
  command("t3EditReview.reject", (arg?: unknown) => model.run(() => rejectItems(resolve(arg))));
  command("t3EditReview.dismiss", (arg?: unknown) => model.run(() => dismissItems(resolve(arg))));
  command("t3EditReview.keepAll", (arg?: unknown) => model.run(() => keepItems(resolve(arg))));
  command("t3EditReview.rejectAll", (arg?: unknown) => model.run(() => rejectMany(resolve(arg))));
  model.start();
}

export function deactivate(): void {
  // Everything is disposed through the extension context.
}
