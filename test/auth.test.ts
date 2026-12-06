import assert from "node:assert/strict";
import { test } from "node:test";

import { cliInvocation } from "../src/t3/auth.js";

const args = ["auth", "pairing", "create", "--label", "T3 ACP Adapter", "--scope", "orchestration:read"];

test("the T3 CLI runs directly outside Windows", () => {
  assert.deepEqual(cliInvocation("/home/me/.t3/bin/t3", args, "linux"), {
    file: "/home/me/.t3/bin/t3",
    args,
    windowsVerbatimArguments: false,
  });
});

test("on Windows a .exe runs directly, and a .cmd or bare name goes through cmd.exe quoted", () => {
  assert.equal(cliInvocation("C:\\t3\\t3.exe", args, "win32").windowsVerbatimArguments, false);
  const viaShell = cliInvocation("C:\\Users\\Jo Smith\\.t3\\bin\\t3.cmd", args, "win32", "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(viaShell, {
    file: "C:\\Windows\\system32\\cmd.exe",
    args: ["/d", "/s", "/c", '""C:\\Users\\Jo Smith\\.t3\\bin\\t3.cmd" "auth" "pairing" "create" "--label" "T3 ACP Adapter" "--scope" "orchestration:read""'],
    windowsVerbatimArguments: true,
  });
  assert.equal(cliInvocation("C:/Tools(x86)/Doe,John;=/t3.cmd", ["x"], "win32", "cmd.exe").args[3], '""C:/Tools(x86)/Doe,John;=/t3.cmd" "x""');
  assert.throws(() => cliInvocation("t3", ["a&b"], "win32"), /safely/);
  assert.throws(() => cliInvocation("t3", ["C:\\dir\\"], "win32"), /safely/);
});
