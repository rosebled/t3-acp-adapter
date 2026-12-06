import assert from "node:assert/strict";
import { test } from "node:test";

import { cliInvocation } from "../src/t3/auth.js";

const args = ["auth", "pairing", "create", "--label", "T3 ACP Adapter", "--scope", "orchestration:read"];

test("the T3 CLI runs directly outside Windows", () => {
  assert.deepEqual(cliInvocation("/home/me/.t3/bin/t3", args, "linux"), {
    file: "/home/me/.t3/bin/t3",
    args,
    shell: false,
  });
});

test("on Windows a .exe runs directly, and a .cmd or bare name goes through cmd.exe quoted", () => {
  assert.equal(cliInvocation("C:\\t3\\t3.exe", args, "win32").shell, false);
  const viaShell = cliInvocation("C:\\Users\\Jo Smith\\.t3\\bin\\t3.cmd", args, "win32");
  assert.equal(viaShell.shell, true);
  assert.equal(viaShell.file, '"C:\\Users\\Jo Smith\\.t3\\bin\\t3.cmd"');
  assert.deepEqual(viaShell.args, ["auth", "pairing", "create", "--label", '"T3 ACP Adapter"', "--scope", "orchestration:read"]);
  assert.equal(cliInvocation("t3", args, "win32").file, "t3");
  assert.throws(() => cliInvocation("t3", ["a&b"], "win32"), /safely/);
});
