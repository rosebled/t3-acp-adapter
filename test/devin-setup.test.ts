import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { insertMember, member, parseJsonc, removeMember, type JsoncNode } from "../src/devin/jsonc.js";
import { DevinSetup, REMOVE_AFTER_MS, type Detection, type DevinSetupOptions } from "../src/devin/setup.js";

type ObjectNode = JsoncNode & { kind: "object" };

function temp(): string {
  return mkdtempSync(path.join(os.tmpdir(), "t3-devin-setup-"));
}

function asObject(node: JsoncNode | undefined): ObjectNode {
  assert.equal(node?.kind, "object");
  return node as ObjectNode;
}

test("jsonc: inserts and removes members, keeping comments", () => {
  const text = '{\n  // mine\n  "a": 1,\n  "b": { "x": true, /* keep */ "y": false },\n}\n';
  const root = asObject(parseJsonc(text));
  const added = insertMember(text, root, "c", "2");
  assert.equal(added, '{\n  "c": 2,\n  // mine\n  "a": 1,\n  "b": { "x": true, /* keep */ "y": false },\n}\n');
  assert.deepEqual(member(parseJsonc(added), "c")?.value.kind, "value");

  const b = asObject(member(root, "b")?.value);
  assert.equal(removeMember(text, b, "x"), '{\n  // mine\n  "a": 1,\n  "b": { /* keep */ "y": false },\n}\n');
  assert.equal(removeMember(text, b, "y"), '{\n  // mine\n  "a": 1,\n  "b": { "x": true /* keep */ },\n}\n');
  const single = '{ "only": { "k": 1 } }';
  assert.equal(removeMember(single, asObject(member(parseJsonc(single), "only")?.value), "k"), '{ "only": {} }');
  assert.equal(insertMember("{}", asObject(parseJsonc("{}")), "k", "true"), '{\n  "k": true\n}');
  assert.throws(() => parseJsonc('{ "a": }'));

  // Comments next to the edited member stay.
  const onlyComment = '{\n  // "editor.fontSize": 14\n}\n';
  assert.equal(insertMember(onlyComment, asObject(parseJsonc(onlyComment)), "k", "true"), '{\n  "k": true\n  // "editor.fontSize": 14\n}\n');
  const lines = '{\n  "t3-code": true,\n  // keep\n  "other": true\n}';
  assert.equal(removeMember(lines, asObject(parseJsonc(lines)), "t3-code"), '{\n  // keep\n  "other": true\n}');
  const inline = '{\n  "other": true, // keep\n  "t3-code": true\n}';
  assert.equal(removeMember(inline, asObject(parseJsonc(inline)), "t3-code"), '{\n  "other": true // keep\n}');
  const sole = '{\n  // note\n  "t3-code": true,\n}';
  assert.equal(removeMember(sole, asObject(parseJsonc(sole)), "t3-code"), '{\n  // note\n}');
});

interface Fixture {
  home: string;
  config: string;
  node: string;
  main: string;
  installs: number;
  detection: Detection;
  clock: number;
  setup(extra?: Partial<DevinSetupOptions>): DevinSetup;
}

function fixture(): Fixture {
  const root = temp();
  const node = path.join(root, "bin", "node");
  const main = path.join(root, "repo", "dist", "src", "main.js");
  for (const file of [node, main]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
  }
  const fx: Fixture = {
    home: path.join(root, "home"),
    config: path.join(root, "config"),
    node,
    main,
    installs: 0,
    detection: { kind: "present", install: { app: "/Applications/Devin.app", cli: "/bin/devin-desktop" } },
    clock: 1_000_000,
    setup: (extra = {}) =>
      new DevinSetup({
        home: fx.home,
        platform: "darwin",
        arch: "arm64",
        configDir: fx.config,
        nodePath: fx.node,
        mainPath: fx.main,
        now: () => fx.clock,
        detect: async () => fx.detection,
        installExtension: async () => {
          fx.installs += 1;
          // What Devin's CLI leaves behind.
          const folder = path.join(fx.home, ".devin", "extensions");
          mkdirSync(path.join(folder, "rosebled.t3-code-devin-0.1.0"), { recursive: true });
          writeFileSync(path.join(folder, "extensions.json"), JSON.stringify([{ identifier: { id: "rosebled.t3-code-devin" }, version: "0.1.0" }, { identifier: { id: "other.ext" } }]));
        },
        ...extra,
      }),
  };
  return fx;
}

function registry(fx: Fixture): { agents: Array<Record<string, any>> } {
  return JSON.parse(readFileSync(path.join(fx.home, ".windsurf", "acp", "registry.json"), "utf8"));
}

function settingsFile(fx: Fixture): string {
  return path.join(fx.home, "Library", "Application Support", "Devin", "User", "settings.json");
}

test("sets everything up when Devin is installed, once", async () => {
  const fx = fixture();
  mkdirSync(path.dirname(settingsFile(fx)), { recursive: true });
  writeFileSync(settingsFile(fx), '{\n  // theme\n  "workbench.colorTheme": "Dark"\n}\n');

  const report = await fx.setup().sync();
  assert.equal(report.devin, "present");
  assert.equal(report.changes.length, 3);
  assert.deepEqual(registry(fx).agents[0]?.distribution.binary["darwin-aarch64"], { archive: "", cmd: fx.node, args: [fx.main] });
  const settings = readFileSync(settingsFile(fx), "utf8");
  assert.ok(settings.includes("// theme"));
  assert.equal(member(member(parseJsonc(settings), "devin.acp.enabledAgents")?.value, "t3-code")?.value.kind, "value");
  assert.equal(fx.installs, 1);

  assert.deepEqual((await fx.setup().sync()).changes, []);
  assert.equal(fx.installs, 1);
});

test("leaves pieces the user removed while Devin stays installed", async () => {
  const fx = fixture();
  await fx.setup().sync();
  writeFileSync(path.join(fx.home, ".windsurf", "acp", "registry.json"), JSON.stringify({ version: "1.0.0", agents: [] }));
  writeFileSync(path.join(fx.home, ".devin", "extensions", "extensions.json"), "[]");
  const report = await fx.setup().sync();
  assert.deepEqual(report.changes, []);
  assert.equal(registry(fx).agents.length, 0);
  assert.equal(fx.installs, 1);
});

test("mends a registry entry whose Node moved, keeping extra arguments", async () => {
  const fx = fixture();
  const file = path.join(fx.home, ".windsurf", "acp", "registry.json");
  mkdirSync(path.dirname(file), { recursive: true });
  const entry = { id: "t3-code", distribution: { binary: { "darwin-aarch64": { archive: "", cmd: "/gone/node", args: [fx.main, "--provider", "x"] } } } };
  writeFileSync(file, JSON.stringify({ version: "1.0.0", agents: [{ id: "other" }, entry] }));
  const report = await fx.setup({ extension: false }).sync();
  assert.equal(report.changes.length, 2);
  const fixed = registry(fx).agents[1]?.distribution.binary["darwin-aarch64"];
  assert.equal(fixed.cmd, fx.node);
  assert.deepEqual(fixed.args, [fx.main, "--provider", "x"]);
});

test("removes the setup only once Devin has been missing for a while", async () => {
  const fx = fixture();
  await fx.setup().sync();
  const settings = readFileSync(settingsFile(fx), "utf8");
  writeFileSync(settingsFile(fx), settings.replace("{\n", '{\n  "devin.acp.agentPreferences": { "t3-code": { "mode": "auto" } },\n'));
  mkdirSync(path.join(fx.home, ".devin", "extensions", "rosebled.t3-edit-review-0.1.0"));
  writeFileSync(path.join(fx.home, ".devin", "extensions", ".obsolete"), JSON.stringify({ "rosebled.t3-edit-review-0.1.0": true, "other-1.0.0": true }));
  mkdirSync(path.join(fx.config, "t3-acp-adapter", "notices"), { recursive: true });

  fx.detection = { kind: "absent" };
  assert.deepEqual((await fx.setup().sync()).changes, []);
  fx.clock += REMOVE_AFTER_MS - 1;
  assert.deepEqual((await fx.setup().sync()).changes, []);
  fx.clock += 1;
  const report = await fx.setup().sync();
  assert.equal(report.removed, true);
  assert.equal(report.changes.length, 3);
  assert.equal(existsSync(path.join(fx.home, ".windsurf", "acp", "registry.json")), false);
  const left = parseJsonc(readFileSync(settingsFile(fx), "utf8"));
  assert.equal(member(member(left, "devin.acp.enabledAgents")?.value, "t3-code"), undefined);
  assert.equal(member(member(left, "devin.acp.agentPreferences")?.value, "t3-code"), undefined);
  const extensions = path.join(fx.home, ".devin", "extensions");
  assert.equal(existsSync(path.join(extensions, "rosebled.t3-code-devin-0.1.0")), false);
  assert.equal(existsSync(path.join(extensions, "rosebled.t3-edit-review-0.1.0")), false);
  assert.deepEqual(JSON.parse(readFileSync(path.join(extensions, "extensions.json"), "utf8")), [{ identifier: { id: "other.ext" } }]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(extensions, ".obsolete"), "utf8")), { "other-1.0.0": true });
  assert.equal(existsSync(path.join(fx.config, "t3-acp-adapter", "notices")), false, "notices go back to the chat");

  // Installed again later: set up afresh.
  fx.detection = { kind: "present", install: { app: "/Applications/Devin.app", cli: "/bin/devin-desktop" } };
  assert.equal((await fx.setup().sync()).changes.length, 3);
});

test("a damaged .obsolete or leftover preferences don't stop the removal", async () => {
  const fx = fixture();
  await fx.setup().sync();
  writeFileSync(path.join(fx.home, ".devin", "extensions", ".obsolete"), "");
  fx.detection = { kind: "absent" };
  const report = await fx.setup({ removeNow: true }).sync();
  assert.deepEqual(report.problems, []);
  assert.equal(existsSync(path.join(fx.home, ".devin", "extensions", "rosebled.t3-code-devin-0.1.0")), false);

  writeFileSync(settingsFile(fx), '{ "devin.acp.agentPreferences": { "t3-code": { "mode": "auto" } } }');
  assert.equal((await fx.setup({ removeNow: true }).sync()).changes.length, 1);
  assert.equal(readFileSync(settingsFile(fx), "utf8"), '{ "devin.acp.agentPreferences": {} }');
});

test("--remove takes it out where Devin can't be detected, but never from a Devin that is found", async () => {
  const fx = fixture();
  await fx.setup().sync();
  assert.deepEqual((await fx.setup({ forceRemove: true }).sync()).changes, []);
  fx.detection = { kind: "unknown" };
  assert.deepEqual((await fx.setup().sync()).changes, []);
  assert.equal((await fx.setup({ forceRemove: true }).sync()).removed, true);
  assert.equal(existsSync(path.join(fx.home, ".windsurf", "acp", "registry.json")), false);
});

test("an unwritable config folder doesn't throw", async () => {
  const fx = fixture();
  const blocker = path.join(fx.home, "file");
  mkdirSync(fx.home, { recursive: true });
  writeFileSync(blocker, "");
  const report = await fx.setup({ configDir: blocker }).sync();
  assert.equal(report.devin, "unknown");
  assert.equal(report.problems.length, 1);
});

test("Devin back before the second check: nothing is removed", async () => {
  const fx = fixture();
  await fx.setup().sync();
  fx.detection = { kind: "absent" };
  await fx.setup().sync();
  fx.detection = { kind: "present", install: { app: "/Applications/Devin.app", cli: "/bin/devin-desktop" } };
  await fx.setup().sync();
  fx.detection = { kind: "absent" };
  fx.clock += REMOVE_AFTER_MS;
  assert.deepEqual((await fx.setup().sync()).changes, []);
  assert.equal(registry(fx).agents.length, 1);
});

test("unknown detection and a failed extension build change nothing else", async () => {
  const fx = fixture();
  fx.detection = { kind: "unknown" };
  assert.deepEqual(await fx.setup().sync(), { devin: "unknown", changes: [], removed: false, problems: [] });
  assert.equal(existsSync(path.join(fx.home, ".windsurf")), false);

  fx.detection = { kind: "present", install: { app: "/Applications/Devin.app", cli: "/bin/devin-desktop" } };
  let attempts = 0;
  const failing = { installExtension: async () => void (attempts += 1, assert.fail("vsce failed")) };
  const report = await fx.setup(failing).sync();
  assert.equal(report.changes.length, 2);
  assert.equal(report.problems.length, 1);
  await fx.setup(failing).sync();
  assert.equal(attempts, 1, "retries wait a day");
});
