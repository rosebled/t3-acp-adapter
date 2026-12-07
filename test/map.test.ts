import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { findProjectForCwd, isActiveRunStatus } from "../src/t3/client.js";
import { commandCatalog, withSkillMention } from "../src/t3/commands.js";
import {
  DeltaTracker,
  approvalOptions,
  diffHunks,
  filePathFromUrl,
  mentionLabel,
  promptFromBlocks,
  imagesFromBlocks,
  PromptImageError,
  MAX_IMAGE_BYTES,
  describeToolItem,
  planFromArtifact,
  planFromTurnItem,
  toolStatus,
  type T3TurnItem,
} from "../src/t3/map.js";

const cwd = "/Users/me/Projects/zed";

test("maps a running command to an execute tool call", () => {
  const item: T3TurnItem = {
    id: "item-1",
    type: "command_execution",
    status: "running",
    input: "npm test\n--watch",
    output: "ok 1",
  };
  const tool = describeToolItem(item, cwd);
  assert.equal(tool?.kind, "execute");
  assert.equal(tool?.status, "in_progress");
  assert.equal(tool?.title, "npm test");
  assert.deepEqual(tool?.content, [{ type: "content", content: { type: "text", text: "ok 1" } }]);
  assert.equal(tool?.toolCallId, "t3:item-1");
});

test("a finished command with a non-zero exit code is failed", () => {
  const tool = describeToolItem(
    { id: "c1", type: "command_execution", status: "completed", input: "false", output: "", exitCode: 1 },
    cwd,
  );
  assert.equal(tool?.status, "failed");
});

test("a command that never ran is a failed plain card, and an empty output is left out", () => {
  const declined = describeToolItem(
    { id: "c2", type: "command_execution", status: "failed", input: "rm -rf build", toolNonExecutionKind: "permission-rule" },
    cwd,
  );
  assert.equal(declined?.kind, "other");
  assert.equal(declined?.status, "failed");
  assert.equal(declined?.kind, "other");
  const bare = describeToolItem({ id: "ap4", type: "approval_request", status: "waiting", requestId: "r4", requestKind: "command" }, cwd);
  assert.equal(bare?.title, "Run a command");
  assert.equal((bare?.rawInput as { command?: string }).command, "");
  assert.equal(declined?.title, "Not run: rm -rf build");
  const pending = describeToolItem({ id: "c3", type: "command_execution", status: "running", input: "make" }, cwd);
  assert.equal(pending?.rawOutput, undefined);
});

test("maps a file change with old and new text to an edit diff", () => {
  const tool = describeToolItem(
    {
      id: "edit-1",
      type: "file_change",
      status: "completed",
      fileName: "src/main.ts",
      oldStr: "const a = 1;",
      newStr: "const a = 2;",
    },
    cwd,
  );
  assert.equal(tool?.kind, "edit");
  assert.equal(tool?.status, "completed");
  assert.deepEqual(tool?.locations, [{ path: path.resolve(cwd, "src/main.ts") }]);
  assert.deepEqual(tool?.content, [
    {
      type: "diff",
      path: path.resolve(cwd, "src/main.ts"),
      oldText: "const a = 1;",
      newText: "const a = 2;",
    },
  ]);
});

test("maps a file change with only a diff string to text content", () => {
  const tool = describeToolItem({ id: "edit-2", type: "file_change", status: "running", fileName: "/tmp/x.ts", diffStr: "@@ -1 +1 @@" }, cwd);
  assert.deepEqual(tool?.locations, [{ path: "/tmp/x.ts" }]);
  assert.equal(tool?.content?.[0]?.type, "content");
});

test("maps searches and dynamic tools", () => {
  const search = describeToolItem({ id: "s1", type: "file_search", status: "running", pattern: "foo" }, cwd);
  assert.equal(search?.kind, "search");
  assert.match(search?.title ?? "", /foo/);
  const web = describeToolItem({ id: "w1", type: "web_search", status: "completed", patterns: ["t3"] }, cwd);
  assert.equal(web?.kind, "fetch");
  const dynamic = describeToolItem({ id: "d1", type: "dynamic_tool", status: "completed", toolName: "mcp.tool", input: { a: 1 }, output: { b: 2 } }, cwd);
  assert.equal(dynamic?.kind, "other");
  assert.equal(dynamic?.title, "mcp.tool");
  const mcp = describeToolItem({ id: "d2", type: "dynamic_tool", status: "completed", toolName: "mcp__t3-code__t3_background_wait" }, cwd);
  assert.equal(mcp?.title, "t3-code - t3_background_wait (MCP)");
  const titled = describeToolItem({ id: "d3", type: "dynamic_tool", status: "completed", toolName: "mcp__t3-code__t3_thread_list", title: "mcp__t3-code__t3_thread_list" }, cwd);
  assert.equal(titled?.title, "t3-code - t3_thread_list (MCP)");
});

test("puts a command approval's command in the title, not the content", () => {
  const command = `echo "SRC: $(find src -type f -name '*.ts' | wc -l)"; echo "TEST: $(find test -type f -name '*.ts' | wc -l)"; find src test -type f -name '*.ts' | sort`;
  const tool = describeToolItem({ id: "ap2", type: "approval_request", status: "waiting", requestId: "r2", requestKind: "command", prompt: command }, cwd);
  assert.equal(tool?.kind, "execute");
  assert.equal(tool?.title, command, "the whole command, not cut at the first line's limit");
  assert.equal(tool?.content, undefined, "editors would show the command again as output");
  assert.deepEqual(tool?.rawInput, { command, requestKind: "command", requestId: "r2" });
  const declined = describeToolItem({ id: "ap2", type: "approval_request", status: "cancelled", requestId: "r2", requestKind: "command", prompt: "make" }, cwd);
  assert.equal(declined?.title, "Not run: make");
  assert.equal(declined?.status, "failed");
  assert.equal(declined?.kind, "other");
  const bare = describeToolItem({ id: "ap4", type: "approval_request", status: "waiting", requestId: "r4", requestKind: "command" }, cwd);
  assert.equal(bare?.title, "Run a command");
  assert.equal((bare?.rawInput as { command?: string }).command, "");
  const edit = describeToolItem({ id: "ap3", type: "approval_request", status: "waiting", requestId: "r3", requestKind: "file-change", prompt: "Edit a.md" }, cwd);
  assert.equal(edit?.content?.length, 1, "other approvals keep their prompt as content");
});

test("leaves assistant text out of tool calls", () => {
  assert.equal(describeToolItem({ id: "a1", type: "assistant_message", text: "hello" }, cwd), undefined);
  assert.equal(describeToolItem({ id: "u1", type: "user_message", text: "hi" }, cwd), undefined);
});

test("builds ACP permission options from T3 approval decisions", () => {
  const item: T3TurnItem = {
    id: "ap1",
    type: "approval_request",
    status: "waiting",
    requestId: "request-1",
    requestKind: "command",
    prompt: "Run rm -rf build?",
    options: [
      { decision: "accept", label: "Run it" },
      { decision: "decline", label: "No" },
    ],
  };
  const tool = describeToolItem(item, cwd);
  assert.equal(tool?.kind, "execute");
  assert.equal(tool?.toolCallId, "approval:request-1");
  const { options, decisionByOptionId } = approvalOptions(item);
  assert.equal(options.length, 2);
  assert.equal(options[0]?.name, "Run it");
  assert.equal(options[0]?.kind, "allow_once");
  assert.equal(options[1]?.kind, "reject_once");
  assert.equal(decisionByOptionId.get(options[0]!.optionId), "accept");
});

test("defaults approval options when T3 sends none", () => {
  const { options, decisionByOptionId } = approvalOptions({ type: "approval_request", requestId: "r" });
  assert.deepEqual(options.map((option) => option.kind).sort(), ["allow_once", "reject_once"]);
  assert.equal(decisionByOptionId.size, 2);
});

test("maps todo lists to ACP plan entries", () => {
  const plan = planFromTurnItem({
    type: "todo_list",
    steps: [
      { text: "Read code", status: "completed" },
      { text: "Edit code", status: "running" },
      { text: "Test", status: "pending" },
    ],
  });
  assert.deepEqual(plan?.entries.map((entry) => [entry.content, entry.status]), [
    ["Read code", "completed"],
    ["Edit code", "in_progress"],
    ["Test", "pending"],
  ]);
  assert.equal(planFromTurnItem({ type: "proposed_plan" }), undefined);
});

test("maps a todo_list plan artifact", () => {
  const plan = planFromArtifact({ kind: "todo_list", steps: [{ text: "Ship", status: "pending" }] });
  assert.equal(plan?.entries[0]?.content, "Ship");
  assert.equal(planFromArtifact({ kind: "proposed_plan", markdown: "x" }), undefined);
});

test("delta tracker emits only new text", () => {
  const tracker = new DeltaTracker();
  assert.equal(tracker.update("Hel"), "Hel");
  assert.equal(tracker.update("Hello"), "lo");
  assert.equal(tracker.update("Hello"), "");
  assert.equal(tracker.update("Hello world"), " world");
  assert.equal(tracker.value, "Hello world");
});

test("delta tracker never loses text on shorter or rewritten updates", () => {
  const tracker = new DeltaTracker();
  assert.equal(tracker.update("abc"), "abc");
  assert.equal(tracker.update("xyz123"), "xyz123");
  const shrinking = new DeltaTracker();
  assert.equal(shrinking.update("Hello world"), "Hello world");
  assert.equal(shrinking.update("Hello"), "");
  assert.equal(shrinking.update("Hello world!"), "!");
});

test("an answered approval request is no longer pending", () => {
  const item: T3TurnItem = { id: "a1", type: "approval_request", requestId: "r1", status: "completed", prompt: "Run ls" };
  assert.equal(describeToolItem(item, cwd)?.status, "completed");
});

test("status mapping covers T3's item statuses", () => {
  assert.equal(toolStatus("pending"), "pending");
  assert.equal(toolStatus("waiting"), "in_progress");
  assert.equal(toolStatus("cancelled"), "failed");
  assert.equal(toolStatus("idle"), "pending");
});

test("finds the deepest project containing the folder", () => {
  const projects = [
    { id: "parent", title: "Projects", workspaceRoot: "/Users/me/Projects" },
    { id: "exact", title: "zed", workspaceRoot: "/Users/me/Projects/zed" },
    { id: "other", title: "other", workspaceRoot: "/Users/me/Projects/t3-acp-adapter" },
  ];
  assert.equal(findProjectForCwd(projects, "/Users/me/Projects/zed")?.id, "exact");
  assert.equal(findProjectForCwd(projects, "/Users/me/Projects/zed/crates/gpui")?.id, "exact");
  assert.equal(findProjectForCwd(projects, "/Users/me/Projects/other")?.id, "parent");
  assert.equal(findProjectForCwd(projects, "/tmp"), undefined);
});

test("run statuses that mean a queue is needed", () => {
  assert.equal(isActiveRunStatus("running"), true);
  assert.equal(isActiveRunStatus("waiting"), true);
  assert.equal(isActiveRunStatus("completed"), false);
  assert.equal(isActiveRunStatus(undefined), false);
});

test("turns a unified diff into per-hunk diff content", () => {
  const diff = [
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1,3 +1,3 @@",
    " first",
    "-hello",
    "+goodbye",
    " last",
    "@@ -10,1 +10,2 @@",
    " ten",
    "+eleven",
  ].join("\n");
  assert.deepEqual(diffHunks(diff), [
    { oldText: "first\nhello\nlast", newText: "first\ngoodbye\nlast" },
    { oldText: "ten", newText: "ten\neleven" },
  ]);
  const tool = describeToolItem({ id: "f1", type: "file_change", fileName: "notes.txt", status: "completed", diffStr: diff }, cwd);
  assert.equal(tool?.content?.length, 2);
  assert.equal(tool?.content?.[0]?.type, "diff");
  assert.deepEqual(diffHunks("not a diff at all"), []);
});

test("diff parsing uses hunk line counts and refuses multi-file diffs", () => {
  const tricky = ["--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "--- not a header", "+++ also content", " same"].join("\n");
  assert.deepEqual(diffHunks(tricky), [
    { oldText: "-- not a header\nsame", newText: "++ also content\nsame" },
  ]);
  const twoFiles = ["--- a/a.ts", "+++ b/a.ts", "@@ -1,1 +1,1 @@", "-foo", "+bar", "--- a/b.ts", "+++ b/b.ts", "@@ -1,1 +1,1 @@", "-baz", "+qux"].join("\n");
  assert.deepEqual(diffHunks(twoFiles), []);
});

test("diff parsing accepts git's extended headers for a new file", () => {
  const diff = ["diff --git a/a.ts b/a.ts", "new file mode 100644", "index 0000000..e69de29", "--- /dev/null", "+++ b/a.ts", "@@ -0,0 +1,1 @@", "+hello"].join("\n");
  assert.deepEqual(diffHunks(diff), [{ oldText: null, newText: "hello\n" }]);
});

test("a diff that creates a file reports the whole file with no old text", () => {
  // Claude's Write tool, as T3 reports it.
  const claude = "--- /dev/null\n+++ /tmp/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n";
  assert.deepEqual(diffHunks(claude), [{ oldText: null, newText: "hello\nworld\n" }]);
  const tool = describeToolItem({ id: "f2", type: "file_change", fileName: "/tmp/new.txt", status: "completed", diffStr: claude }, cwd);
  assert.deepEqual(tool?.content, [{ type: "diff", path: "/tmp/new.txt", oldText: null, newText: "hello\nworld\n" }]);
  // Codex quotes the paths in its git header.
  const codex = 'diff --git "a//tmp/new.txt" "b//tmp/new.txt"\n--- /dev/null\n+++ "b//tmp/new.txt"\n@@ -0,0 +1,2 @@\n+hello\n+world\n';
  assert.deepEqual(diffHunks(codex), [{ oldText: null, newText: "hello\nworld\n" }]);
  const noNewline = ["--- /dev/null", "+++ b/x", "@@ -0,0 +1,2 @@", "+hello", "+world", "\\ No newline at end of file"].join("\n");
  assert.deepEqual(diffHunks(noNewline), [{ oldText: null, newText: "hello\nworld" }]);
  // Filling an existing empty file is an ordinary edit.
  const emptyFile = ["--- a/x", "+++ b/x", "@@ -0,0 +1,1 @@", "+hello"].join("\n");
  assert.deepEqual(diffHunks(emptyFile), [{ oldText: "", newText: "hello" }]);
});

test("a diff over several files becomes diff cards for each file", () => {
  // One Codex apply_patch that edits a.txt and creates b.txt, as T3 reports it.
  const diff = [
    'diff --git "a//tmp/p/a.txt" "b//tmp/p/a.txt"',
    '--- "a//tmp/p/a.txt"',
    '+++ "b//tmp/p/a.txt"',
    "@@ -1,2 +1,2 @@",
    " one",
    "-two",
    "+TWO",
    'diff --git "a//tmp/p/b.txt" "b//tmp/p/b.txt"',
    "--- /dev/null",
    '+++ "b//tmp/p/b.txt"',
    "@@ -0,0 +1,2 @@",
    "+hello",
    "+world",
    "",
  ].join("\n");
  const changes = [{ operation: "update", path: "/tmp/p/a.txt" }, { operation: "add", path: "/tmp/p/b.txt" }];
  const tool = describeToolItem({ id: "f3", type: "file_change", fileName: "/tmp/p/a.txt", changes, status: "completed", diffStr: diff }, cwd);
  assert.deepEqual(tool?.content, [
    { type: "diff", path: "/tmp/p/a.txt", oldText: "one\ntwo", newText: "one\nTWO" },
    { type: "diff", path: "/tmp/p/b.txt", oldText: null, newText: "hello\nworld\n" },
  ]);
  // Plain git headers name paths relative to the project.
  const relative = ["--- a/src/x.ts", "+++ b/src/x.ts", "@@ -1 +1 @@", "-a", "+b", "--- a/y.ts", "+++ b/y.ts", "@@ -1 +1 @@", "-c", "+d"].join("\n");
  const relativeTool = describeToolItem(
    { id: "f4", type: "file_change", changes: [{ path: "src/x.ts" }, { path: "y.ts" }], status: "completed", diffStr: relative },
    "/proj",
  );
  assert.deepEqual(
    relativeTool?.content?.map((c) => (c.type === "diff" ? c.path : c.type)),
    [path.resolve("/proj/src/x.ts"), path.resolve("/proj/y.ts")],
  );
  // A part naming a file the item doesn't list shows the raw diff instead.
  const stray = describeToolItem(
    { id: "f5", type: "file_change", changes: [{ path: "src/x.ts" }, { path: "other.ts" }], status: "completed", diffStr: relative },
    "/proj",
  );
  assert.deepEqual(stray?.content, [{ type: "content", content: { type: "text", text: relative } }]);
});

test("diff parts find their files through git's prefixes and quoting", () => {
  // A project folder named b must not claim the root foo.ts.
  const nested = [
    "diff --git a/foo.ts b/foo.ts", "--- a/foo.ts", "+++ b/foo.ts", "@@ -1 +1 @@", "-old-root", "+new-root",
    "diff --git a/b/foo.ts b/b/foo.ts", "--- a/b/foo.ts", "+++ b/b/foo.ts", "@@ -1 +1 @@", "-old-in-b", "+new-in-b",
  ].join("\n");
  const nestedTool = describeToolItem(
    { id: "r1", type: "file_change", changes: [{ path: "foo.ts" }, { path: "b/foo.ts" }], status: "completed", diffStr: nested },
    "/proj",
  );
  assert.deepEqual(nestedTool?.content?.map((c) => (c.type === "diff" ? [c.path, c.newText] : c.type)), [
    [path.resolve("/proj/foo.ts"), "new-root"],
    [path.resolve("/proj/b/foo.ts"), "new-in-b"],
  ]);
  // Git writes non-ASCII bytes as octal escapes inside quotes.
  const quoted = [
    'diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"',
    '--- "a/caf\\303\\251 \\"x\\".txt"',
    '+++ "b/caf\\303\\251 \\"x\\".txt"',
    "@@ -1 +1 @@", "-old", "+new",
    "diff --git a/other.txt b/other.txt", "--- a/other.txt", "+++ b/other.txt", "@@ -1 +1 @@", "-a", "+b",
  ].join("\n");
  const quotedTool = describeToolItem(
    { id: "r2", type: "file_change", changes: [{ path: 'café "x".txt' }, { path: "other.txt" }], status: "completed", diffStr: quoted },
    "/proj",
  );
  assert.deepEqual(quotedTool?.content?.map((c) => (c.type === "diff" ? c.path : c.type)), [path.resolve('/proj/café "x".txt'), path.resolve("/proj/other.txt")]);
});

test("mentions become paths, and selections keep their text", () => {
  const prompt = promptFromBlocks([
    { type: "text", text: "Fix " },
    { type: "resource_link", uri: "file:///Users/me/Projects/zed/src/my%20file.rs", name: "my file.rs" },
    { type: "text", text: " using " },
    {
      type: "resource",
      resource: { uri: "file:///Users/me/Projects/zed/src/lib.rs?symbol=parse#L10:20", text: "fn parse() {}" },
    },
    { type: "text", text: " and this:\n" },
    { type: "resource", resource: { uri: "zed:///agent/untitled-buffer#L3:3", text: "a ```fenced``` note" } },
    { type: "resource", resource: { uri: "file:///Users/me/whole.rs", text: "lots of code" } },
  ], (filePath) => (filePath === "/Users/me/whole.rs" ? "lots of code" : undefined));
  assert.equal(
    prompt,
    "Fix `/Users/me/Projects/zed/src/my file.rs` using `/Users/me/Projects/zed/src/lib.rs` (symbol `parse`) (lines 10-20):\n```\nfn parse() {}\n```\n and this:\n" +
      "a selection from an unsaved tab (line 3):\n````\na ```fenced``` note\n````\n`/Users/me/whole.rs`",
  );
  assert.equal(mentionLabel("https://example.com/page"), "https://example.com/page");
});

test("whole files keep their text when the editor's copy differs from disk", () => {
  const block = { type: "resource" as const, resource: { uri: "file:///p/app.ts", text: "// unsaved edit" } };
  assert.equal(
    promptFromBlocks([block], () => "// saved"),
    "`/p/app.ts` (as open in the editor, including unsaved changes):\n```\n// unsaved edit\n```\n",
  );
  assert.match(promptFromBlocks([block]), /unsaved edit/);
  const ranged = { type: "resource" as const, resource: { uri: "file:///p/app.ts?range=1-5", text: "snippet" } };
  assert.match(promptFromBlocks([ranged], () => "snippet"), /snippet\n```/);
});

test("mention paths survive odd names, Windows forms and other range styles", () => {
  assert.equal(mentionLabel("file:///tmp/100%_done.txt"), "`/tmp/100%_done.txt`");
  assert.equal(filePathFromUrl(new URL("file:///C:/project/src/main.rs")), "C:\\project\\src\\main.rs");
  assert.equal(filePathFromUrl(new URL("file://server/share/file.rs")), "\\\\server\\share\\file.rs");
  assert.equal(mentionLabel("file:///tmp/a%60b.rs"), "`` /tmp/a`b.rs ``");
  assert.equal(mentionLabel("file:///tmp/a.rs#L10-L20"), "`/tmp/a.rs` (lines 10-20)");
  assert.equal(mentionLabel("file:///tmp/a.rs#L10-20"), "`/tmp/a.rs` (lines 10-20)");
  const many = promptFromBlocks([{ type: "resource", resource: { uri: "zed:///agent/diagnostics", text: "`a` ".repeat(130000) } }]);
  assert.ok(many.startsWith("zed:///agent/diagnostics:\n```\n"));
});

test("questionForm matches T3's answers: option values, labels, typed text and multi-select", async () => {
  const { questionForm } = await import("../src/t3/map.js");
  const form = questionForm({
    type: "user_input_request",
    requestId: "r",
    questions: [
      { id: "a", header: "A", question: "Pick one", options: [{ label: "One", description: "1", value: "one" }, { label: "Two", description: "2" }] },
      { id: "b", header: "B", question: "Pick some", multiSelect: true, options: [{ label: "X", description: "x" }, { label: "Y", description: "y" }] },
      { id: "c", header: "C", question: "Anything else?", options: [], required: false },
      { id: "d", header: "D", question: "Strict", allowCustomAnswer: false, options: [{ label: "Yes", description: "y" }] },
    ],
  });
  assert.ok(form);
  assert.deepEqual(form.requestedSchema.required, ["q3"]);
  assert.equal(form.requestedSchema.properties?.q3_other, undefined, "no typed answer when T3 forbids it");
  assert.deepEqual(form.answers({ q0: "one", q1: ["X", "nope"], q3: "Yes" }), { a: "one", b: ["X"], c: "", d: "Yes" });
  assert.deepEqual(form.answers({ q0: "Two", q0_other: "  Three ", q1_other: "Z", q3: "Yes" }), { a: "Three", b: "Z", c: "", d: "Yes" });
  assert.equal(form.answers({ q1: ["X"], q3: "Yes" }), undefined, "a required question left empty");
  assert.equal(questionForm({ type: "user_input_request", responseMode: "message", questions: [{ id: "a", question: "Q", options: [] }] }), undefined);
});

test("questionForm for Devin takes a typed answer in the choice field itself, with no extra field", async () => {
  const { questionForm } = await import("../src/t3/map.js");
  const item = {
    type: "user_input_request",
    questions: [
      { id: "fruit", question: "Pick a fruit", options: [{ label: "Apple", description: "a" }, { label: "Pear", description: "p" }] },
      { id: "strict", question: "Strict", allowCustomAnswer: false, options: [{ label: "Yes", description: "y" }] },
      { id: "tags", question: "Tags", multiSelect: true, options: [{ label: "X", description: "x" }] },
    ],
  };
  const devin = questionForm(item, { typedChoices: true });
  assert.ok(devin);
  assert.equal(devin.requestedSchema.properties?.q0_other, undefined, "Devin's panel types into the choice field");
  assert.ok(devin.requestedSchema.properties?.q2_other !== undefined, "a multi-select keeps its typed field");
  assert.deepEqual(devin.requestedSchema.required, ["q0", "q1"]);
  assert.deepEqual(devin.answers({ q0: "  Mango ", q1: "Yes" }), { fruit: "Mango", strict: "Yes", tags: [] });
  assert.deepEqual(devin.answers({ q0: "Pear", q1: "Yes" }), { fruit: "Pear", strict: "Yes", tags: [] });
  assert.equal(devin.answers({ q0: "Mango", q1: "No" }), undefined, "no typed answer where T3 forbids one");
  const suggested = questionForm({ type: "user_input_request", questions: [{ id: "f", question: "Fruit", initialAnswer: "Kiwi", options: [{ label: "Apple", description: "a" }] }] }, { typedChoices: true });
  assert.equal((suggested?.requestedSchema.properties?.q0 as { default?: string } | undefined)?.default, "Kiwi", "T3's suggested answer stays");
  // Other editors keep the separate field, and typed text in the choice still counts.
  const plain = questionForm(item);
  assert.ok(plain?.requestedSchema.properties?.q0_other !== undefined);
  assert.deepEqual(plain.answers({ q0: "Mango", q1: "Yes" }), { fruit: "Mango", strict: "Yes", tags: [] });
});

test("questionForm follows T3 on optional multi-selects and strict minimum counts", async () => {
  const { questionForm } = await import("../src/t3/map.js");
  const loose = questionForm({ type: "user_input_request", questions: [{ id: "tags", question: "Tags?", multiSelect: true, allowCustomAnswer: false, options: [{ label: "A", description: "a" }] }] });
  assert.ok(loose);
  assert.equal(loose.requestedSchema.required, undefined, "a multi-select is optional unless marked required");
  assert.deepEqual(loose.answers({ q0: [] }), { tags: [] });
  const strict = questionForm({
    type: "user_input_request",
    questions: [{ id: "picks", question: "Pick 2", multiSelect: true, required: true, minSelections: 2, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
  });
  assert.ok(strict);
  assert.equal(strict.requestedSchema.properties?.q0_other, undefined, "only checked options count");
  assert.equal(strict.answers({ q0: ["A"] }), undefined);
  assert.deepEqual(strict.answers({ q0: ["A", "B"] }), { picks: ["A", "B"] });
  const optionalMinimum = questionForm({
    type: "user_input_request",
    questions: [{ id: "tags", question: "Two or none", multiSelect: true, minSelections: 2, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
  });
  assert.ok(optionalMinimum);
  assert.equal(optionalMinimum.answers({ q0: ["A"] }), undefined, "too few checked");
  assert.deepEqual(optionalMinimum.answers({ q0: [] }), { tags: [] });
});

test("images become T3 uploads, named after their file or paste, with sizes checked", () => {
  const data = Buffer.from("fake jpeg bytes").toString("base64");
  const blocks = [
    { type: "text" as const, text: "compare " },
    { type: "image" as const, data, mimeType: "image/JPG", uri: "file:///Users/me/shots/before.jpg" },
    { type: "resource" as const, resource: { uri: "file:///Users/me/shots/after", mimeType: "image/webp", blob: data } },
    { type: "resource" as const, resource: { uri: "file:///Users/me/notes.bin", mimeType: "application/octet-stream", blob: data } },
  ];
  assert.deepEqual(
    imagesFromBlocks(blocks).map(({ name, mimeType, sizeBytes }) => ({ name, mimeType, sizeBytes })),
    [
      { name: "before.jpg", mimeType: "image/jpeg", sizeBytes: 15 },
      { name: "after.webp", mimeType: "image/webp", sizeBytes: 15 },
    ],
  );
  // A mentioned image file also names its path in the text, so the agent can open it.
  assert.equal(promptFromBlocks(blocks), "compare `/Users/me/shots/before.jpg``/Users/me/shots/after``/Users/me/notes.bin`");
  assert.equal(promptFromBlocks([{ type: "image", data, mimeType: "image/png" }]), "");

  const big = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64");
  assert.throws(() => imagesFromBlocks([{ type: "image", data: big, mimeType: "image/png" }]), (error) => error instanceof PromptImageError && /10 MB/.test(error.message));
  assert.throws(() => imagesFromBlocks([{ type: "image", data, mimeType: "image/svg+xml" }]), PromptImageError);
  assert.throws(() => imagesFromBlocks([{ type: "image", data, mimeType: "toString" }]), PromptImageError);
});

test("the command catalog falls back to machine-wide lists and keeps skill names for $mentions", () => {
  const catalog = commandCatalog(
    {
      slashCommands: [{ name: "/goal", input: { hint: "Objective" } }, { name: "" }, { name: "goal" }],
      skills: [{ name: "$Deploy", shortDescription: "Ship", description: "Long", enabled: true }],
      workspaceSnapshots: [{ cwd: "/elsewhere", slashCommands: [] }],
    },
    "/p",
  );
  assert.deepEqual(catalog.commands, [
    { name: "goal", description: "", input: { hint: "Objective" } },
    { name: "Deploy", description: "Ship" },
  ]);
  assert.equal(withSkillMention("  /deploy now", catalog), "  $deploy now");
  assert.equal(withSkillMention("/Deploy", catalog), "$Deploy");
  assert.equal(withSkillMention("/deployer", catalog), "/deployer");
  assert.equal(withSkillMention("/goal ship it", catalog), "/goal ship it");
  assert.deepEqual(commandCatalog(undefined, "/p").commands, []);
  assert.deepEqual(commandCatalog({ slashCommands: [{ name: "/" }, { name: "/ compact" }], skills: [{ name: "$", enabled: true }] }, "/p").commands, [{ name: "compact", description: "" }]);
});
