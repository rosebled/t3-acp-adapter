/**
 * Compares what the adapter relies on with T3's own contract (`packages/contracts/src` in a T3
 * checkout), so a T3 change can be found and fixed before, or right after, it reaches a machine:
 *
 * - the known event types, turn item types and run statuses in src/t3/health.ts: new in T3 (add
 *   them there, and handle a new item or status) or gone from T3;
 * - the RPC methods, orchestration commands and HTTP endpoints the adapter calls;
 * - the fields the adapter reads from T3 (its T3 interfaces, and property reads on the variables
 *   that hold T3 data).
 *
 * It reads T3 at a git ref without touching the checkout (default: `origin/main`, fetched first).
 * The field check is a name check: it finds renamed and removed fields, not moved ones.
 *
 * Usage: npm run check-t3 [-- --t3 <checkout>] [--ref <ref>] [--no-fetch]
 * The checkout defaults to T3_ACP_ADAPTER_T3_REPO, then ~/Projects/t3code. Exits 0 when the
 * adapter matches T3, 1 when there is something to look at, 2 when the check itself failed.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { KNOWN_T3_EVENT_TYPES, KNOWN_T3_ITEM_TYPES, KNOWN_T3_RUN_STATUSES } from "../src/t3/health.js";

const CONTRACTS_DIR = "packages/contracts/src";
const CONTRACT = `${CONTRACTS_DIR}/orchestrationV2.ts`;

/** Old names the adapter still accepts from older T3 servers; never reported as gone. */
const LEGACY_EVENT_TYPES = new Set(["thread.updated"]);

/** The adapter's interfaces that describe T3 data, by file. Every field, nested ones too, is checked. */
const T3_INTERFACES: ReadonlyArray<[string, ReadonlyArray<string>]> = [
  ["src/t3/map.ts", ["T3TurnItem", "T3Question"]],
  ["src/t3/client.ts", ["ModelSelection", "T3Project", "T3Settings", "T3ThreadShell", "T3Shell"]],
  ["src/t3/models.ts", ["T3OptionChoice", "T3OptionDescriptor", "T3Model", "T3Provider"]],
  ["src/t3/commands.ts", ["T3SlashCommand", "T3Skill", "T3ProviderCatalog"]],
  ["src/t3/auth.ts", ["AccessTokenResponse", "BrowserSessionResponse"]],
  ["src/t3/health.ts", ["T3Descriptor"]],
];

/** Files that read T3 data through plain property reads. */
const READING_FILES = ["src/agent.ts", "src/t3/map.ts", "src/t3/client.ts", "src/t3/models.ts", "src/t3/commands.ts", "src/t3/undo.ts", "src/t3/rewind.ts", "src/cursors.ts"];

/** Variable names that hold T3 data in those files; reads on them (and chains after them) are checked. */
const T3_HOLDERS = [
  "payload",
  "event",
  "run",
  "runs",
  "projection",
  "item",
  "full",
  "raw",
  "scope",
  "checkpoint",
  "thread",
  "failure",
  "preview",
  "attachment",
  "snapshot",
  "config",
  "provider",
  "model",
  "result",
];

/**
 * Names those reads turn up that aren't T3 fields (JavaScript built-ins, the adapter's own state
 * kept in the same variable names, ACP objects), with why. Everything else must be in T3's contracts.
 */
const NOT_T3_FIELDS: Readonly<Record<string, string>> = {
  length: "JavaScript",
  size: "JavaScript",
};

/** Lower bounds on what the scraping finds, so an adapter refactor can't make it check nothing. */
const AT_LEAST = { methods: 8, commands: 12, endpoints: 4, fields: 100 };

interface Options {
  readonly t3Repo: string;
  readonly ref: string;
  readonly fetch: boolean;
}

function parseOptions(argv: ReadonlyArray<string>): Options {
  let t3Repo = process.env.T3_ACP_ADAPTER_T3_REPO ?? path.join(os.homedir(), "Projects", "t3code");
  let ref = "origin/main";
  let fetch = true;
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]!;
    const equals = raw.indexOf("=");
    const flag = raw.startsWith("--") && equals > 0 ? raw.slice(0, equals) : raw;
    let value = raw.startsWith("--") && equals > 0 ? raw.slice(equals + 1) : undefined;
    const take = (): string => {
      if (value === undefined) {
        value = argv[index + 1];
        index += 1;
      }
      if (value === undefined || value.length === 0 || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      return value;
    };
    switch (flag) {
      case "--t3":
        t3Repo = take();
        break;
      case "--ref":
        ref = take();
        break;
      case "--no-fetch":
        if (value !== undefined) throw new Error("--no-fetch takes no value");
        fetch = false;
        break;
      default:
        throw new Error(`unknown option ${raw} (use --t3 <checkout>, --ref <ref>, --no-fetch)`);
    }
  }
  return { t3Repo: path.resolve(t3Repo), ref, fetch };
}

const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function adapterSource(relative: string): string {
  return readFileSync(path.join(adapterRoot, relative), "utf8");
}

function gitIn(repo: string) {
  return (args: ReadonlyArray<string>, options: { input?: string; lazy?: boolean } = {}): string =>
    // Never prompt and never wait forever. A blobless clone downloads files it lacks one at a time;
    // `lazy: false` turns that off where the files were fetched in one batch first.
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 120_000,
      ...(options.input === undefined ? {} : { input: options.input }),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(options.lazy === false ? { GIT_NO_LAZY_FETCH: "1" } : {}) },
    });
}

/** Every contract file at `ref`, read in one git process after fetching the missing ones in one batch. */
function readContracts(git: ReturnType<typeof gitIn>, ref: string): Map<string, string> {
  const entries = git(["ls-tree", "-r", ref, "--", CONTRACTS_DIR])
    .split("\n")
    .map((line) => /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null && match[2]!.endsWith(".ts") && !match[2]!.endsWith(".test.ts"))
    .map((match) => ({ oid: match[1]!, file: match[2]! }));
  if (entries.length === 0) throw new Error(`no contract files under ${CONTRACTS_DIR} at ${ref}`);
  const oids = entries.map((entry) => entry.oid).join("\n") + "\n";
  const missing = git(["cat-file", "--batch-check"], { input: oids, lazy: false })
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.split(" ")[0]!);
  if (missing.length > 0) {
    git(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "origin", ...missing]);
  }
  const output = git(["cat-file", "--batch"], { input: oids, lazy: false });
  // `<oid> blob <size>\n<content>\n` per object; sizes are in bytes.
  const buffer = Buffer.from(output, "utf8");
  const texts = new Map<string, string>();
  let offset = 0;
  for (const entry of entries) {
    const headerEnd = buffer.indexOf(10, offset);
    const header = buffer.subarray(offset, headerEnd).toString("utf8").split(" ");
    if (header[0] !== entry.oid || header[1] !== "blob") throw new Error(`git couldn't read ${entry.file} at ${ref}`);
    const size = Number(header[2]);
    texts.set(entry.file, buffer.subarray(headerEnd + 1, headerEnd + 1 + size).toString("utf8"));
    offset = headerEnd + 1 + size + 1;
  }
  return texts;
}

/** The text from `start` to the end of the statement it opens; fails loudly when either is missing. */
function block(text: string, start: string, end: string, what: string): string {
  const from = text.indexOf(start);
  if (from < 0) throw new Error(`can't find \`${start}\` in ${what}; it may have been reorganized`);
  const to = text.indexOf(end, from);
  if (to < 0) throw new Error(`can't find the end of \`${start}\` in ${what}; it may have been reformatted`);
  return text.slice(from, to);
}

/**
 * The text of the union an exported const holds, and the indent of its closing line: either
 * `export const X = Schema.Union([` itself, or `export const X = factory(...)` where the function
 * `factory` returns `Schema.Union([`. Anything else means T3 reorganized it, and the check stops.
 */
function unionOf(text: string, name: string): { body: string; indent: string } {
  const direct = `export const ${name} = Schema.Union([`;
  if (text.includes(direct)) return { body: block(text, direct, "\n]);", "T3's contract"), indent: "" };
  const factory = new RegExp(`^export const ${name} = (\\w+)\\(`, "m").exec(text)?.[1];
  if (factory === undefined) throw new Error(`can't find \`${direct}\` or a function building it in T3's contract; it may have been reorganized`);
  const fn = block(text, `function ${factory}`, "\n}\n", "T3's contract");
  const opening = /^( +)return Schema\.Union\(\[$/m.exec(fn);
  if (opening === null) throw new Error(`\`${factory}\`, which builds ${name}, doesn't return \`Schema.Union([\`; T3 may have reorganized it`);
  return { body: block(fn, opening[0], `\n${opening[1]}]);`, "T3's contract"), indent: opening[1]! };
}

/**
 * The `type` literals of a union's members: each member's own `type` (indented one level inside
 * it, not a nested struct's), or the `type` of the `...XFields` const it spreads. A member with
 * neither means T3 reformatted the file, and the check stops rather than miss it.
 */
function memberTypes(text: string, name: string): Set<string> {
  const { body, indent } = unionOf(text, name);
  const pad = indent.length;
  const own = (chunk: string, at: number): string[] => {
    const names: string[] = [];
    for (const match of chunk.matchAll(new RegExp(`^ {${at}}type:\\s*Schema\\.Literal\\(\\s*"([^"]+)"`, "gm"))) names.push(match[1]!);
    for (const list of chunk.matchAll(new RegExp(`^ {${at}}type:\\s*Schema\\.Literals\\(\\s*\\[([^\\]]*)\\]`, "gm"))) {
      for (const literal of list[1]!.matchAll(/"([^"]+)"/g)) names.push(literal[1]!);
    }
    return names;
  };
  const types = new Set<string>();
  const members = body.split(new RegExp(`^ {${pad + 2}}Schema\\.Struct\\(\\{$`, "m")).slice(1);
  if (members.length === 0) throw new Error(`\`${name}\` has no members the check can read; T3 may have reformatted it`);
  for (const member of members) {
    let names = own(member, pad + 4);
    if (names.length === 0) {
      for (const spread of member.matchAll(new RegExp(`^ {${pad + 4}}\\.\\.\\.(\\w+Fields),`, "gm"))) {
        names = names.concat(own(block(text, `const ${spread[1]} = {`, "\n}", "T3's contract"), 2));
      }
    }
    if (names.length === 0) {
      throw new Error(`a member of \`${name}\` has a type the check can't read; T3 may have reformatted it:\n${member.slice(0, 200)}`);
    }
    for (const literal of names) types.add(literal);
  }
  return types;
}

function literals(text: string, start: string): Set<string> {
  return new Set([...block(text, start, "]);", "T3's contract").matchAll(/"([^"]+)"/g)].map((match) => match[1]!));
}

/** Every `readonly` field of the named interfaces, nested inline objects included. */
function interfaceFields(file: string, names: ReadonlyArray<string>, into: Map<string, string>): void {
  const source = adapterSource(file);
  for (const name of names) {
    const body = block(source, `interface ${name} {`, "\n}", file);
    for (const match of body.matchAll(/\breadonly (\w+)\??:/g)) if (!into.has(match[1]!)) into.set(match[1]!, `${name} in ${file}`);
  }
}

/** Property reads on variables that hold T3 data, including every name in a chain after them. */
function propertyReads(file: string, into: Map<string, string>): void {
  const source = adapterSource(file);
  const reads = new RegExp(`(?<![\\w.$"'\`-])(?:${T3_HOLDERS.join("|")})((?:\\??\\.[A-Za-z_]\\w*)+)(?!["'\`-])(\\()?`, "g");
  for (const match of source.matchAll(reads)) {
    const names = match[1]!.split(/\??\./).filter((name) => name.length > 0);
    // A trailing call is a method (`.trim()`), not a field.
    if (match[2] === "(") names.pop();
    for (const name of names) if (!into.has(name)) into.set(name, file);
  }
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function main(): number {
  const options = parseOptions(process.argv.slice(2));
  const git = gitIn(options.t3Repo);
  if (options.fetch && options.ref.startsWith("origin/")) {
    try {
      git(["fetch", "--quiet", "origin"]);
    } catch (error) {
      process.stdout.write(`Couldn't fetch T3 (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); checking ${options.ref} as it is.\n`);
    }
  }
  const commit = git(["log", "-1", "--format=%h %cs %s", options.ref]).trim();
  const files = readContracts(git, options.ref);
  const contract = files.get(CONTRACT);
  if (contract === undefined) throw new Error(`${CONTRACT} isn't in T3 at ${options.ref}`);
  const contracts = [...files.values()].join("\n");

  process.stdout.write(`T3 at ${options.ref}: ${commit}\n`);
  const problems: string[] = [];
  const report = (title: string, lines: ReadonlyArray<string>): void => {
    if (lines.length === 0) return;
    problems.push(title);
    process.stdout.write(`\n${title}\n${lines.map((line) => `  ${line}`).join("\n")}\n`);
  };

  // 1. The known-name lists in src/t3/health.ts.
  const lists: Array<[string, ReadonlySet<string>, Set<string>, string]> = [
    ["event types", KNOWN_T3_EVENT_TYPES, memberTypes(contract, "OrchestrationV2DomainEvent"), "add to KNOWN_T3_EVENT_TYPES (no adapter change needed unless the editor should show it)"],
    ["turn item types", KNOWN_T3_ITEM_TYPES, memberTypes(contract, "OrchestrationV2TurnItem"), "handle in agent.ts handleTurnItem / map.ts describeToolItem, then add to KNOWN_T3_ITEM_TYPES"],
    ["run statuses", KNOWN_T3_RUN_STATUSES, literals(contract, "export const OrchestrationV2RunStatus = Schema.Literals(["), "decide in agent.ts terminalOutcome whether it ends a prompt, then add to KNOWN_T3_RUN_STATUSES"],
  ];
  for (const [label, known, inT3, todo] of lists) {
    if (inT3.size === 0) throw new Error(`found no ${label} in T3's contract; T3 may have reorganized it`);
    report(`New T3 ${label} (${todo}):`, sorted([...inT3].filter((name) => !known.has(name))));
    report(`T3 ${label} gone (remove from src/t3/health.ts; check the adapter doesn't rely on them):`, sorted([...known].filter((name) => !inT3.has(name) && !LEGACY_EVENT_TYPES.has(name))));
  }

  // 2. What the adapter calls.
  const client = adapterSource("src/t3/client.ts");
  const callers = ["src/t3/client.ts", "src/t3/auth.ts", "src/t3/health.ts"].map(adapterSource).join("\n");
  const methods = new Set([...client.matchAll(/this\.(?:rpc(?:<[^>]*>)?|stream)\(\s*"([\w.]+)"/g)].map((match) => match[1]!));
  // Orchestration commands are dotted names; nothing else in client.ts has a dotted `type`.
  const commands = new Set([...client.matchAll(/\btype: "([a-z][\w-]*(?:\.[\w-]+)+)"/g)].map((match) => match[1]!));
  // Paths in quotes, or after `${...}` in a template literal.
  const endpoints = new Set([...callers.matchAll(/(?:["'`]|\})(\/(?:api|oauth|\.well-known)\/[^"'`?$\s]*)/g)].map((match) => match[1]!));
  const found = { methods: methods.size, commands: commands.size, endpoints: endpoints.size };
  for (const [what, count] of Object.entries(found)) {
    const least = AT_LEAST[what as keyof typeof AT_LEAST];
    if (count < least) throw new Error(`found only ${count} ${what} in the adapter (expected at least ${least}); the adapter changed how it calls T3, so update this script`);
  }
  report(
    "RPC methods the adapter calls that T3's contracts no longer name:",
    sorted([...methods].filter((name) => !contracts.includes(`"${name}"`) && !contracts.includes(`'${name}'`))),
  );
  report("Orchestration commands the adapter sends that T3's contracts no longer name:", sorted([...commands].filter((name) => !contracts.includes(`"${name}"`))));
  // T3 declares `/api/auth/websocket-ticket/:use`; the adapter calls it as `/rpc`.
  const routeNames = contracts.replaceAll("/:use", "/rpc");
  report("HTTP endpoints the adapter calls that T3 no longer names:", sorted([...endpoints].filter((name) => !routeNames.includes(`"${name}"`))));

  // 3. The fields the adapter reads.
  const fields = new Map<string, string>();
  for (const [file, names] of T3_INTERFACES) interfaceFields(file, names, fields);
  for (const file of READING_FILES) propertyReads(file, fields);
  if (fields.size < AT_LEAST.fields) throw new Error(`found only ${fields.size} fields the adapter reads (expected at least ${AT_LEAST.fields}); update this script`);
  const missing = sorted(fields.keys()).filter((name) => !(name in NOT_T3_FIELDS) && !new RegExp(`(?<![\\w$])["']?${name}["']?\\??\\s*:`).test(contracts));
  report(
    "Fields the adapter reads that T3's contracts no longer declare (renamed or removed?):",
    missing.map((name) => `${name} (${fields.get(name)})`),
  );

  process.stdout.write(
    `\nChecked ${found.methods} methods, ${found.commands} commands, ${found.endpoints} endpoints and ${fields.size} fields.\n` +
      (problems.length === 0 ? "Nothing to update: the adapter matches T3.\n" : "When done, set T3_VERIFIED_VERSION in src/t3/health.ts to the T3 build you checked.\n"),
  );
  return problems.length === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stdout.write(`check-t3 failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
