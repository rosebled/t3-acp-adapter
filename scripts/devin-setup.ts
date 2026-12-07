/**
 * Sets the adapter up in Devin Desktop, or removes that setup once Devin is uninstalled; see
 * src/devin/setup.ts. `npm run build` runs it with `--auto` (Devin must be missing on two checks ten
 * minutes apart before anything is removed); `npm run devin-setup` acts at once, and with `-- --remove`
 * also removes where it can't tell whether Devin is installed (Windows, Linux).
 *
 * Set T3_ACP_ADAPTER_NO_DEVIN_SETUP=1 to skip it. It never fails the build.
 */

import { DevinSetup } from "../src/devin/setup.js";

async function main(): Promise<void> {
  if (process.env.T3_ACP_ADAPTER_NO_DEVIN_SETUP === "1") return;
  const auto = process.argv.includes("--auto");
  const remove = process.argv.includes("--remove");
  const report = await new DevinSetup({ removeNow: !auto, forceRemove: remove && !auto }).sync();
  const say = (line: string): void => void process.stdout.write(`[t3-acp-adapter] ${line}\n`);
  for (const change of report.changes) say(`Devin Desktop: ${change}`);
  for (const problem of report.problems) say(`Devin Desktop: ${problem}`);
  if (report.changes.length > 0 && !report.removed) say('If Devin is open, run "Devin: Reload ACP Connections".');
  if (!auto && report.changes.length === 0 && report.problems.length === 0) {
    say(report.devin === "present" ? (remove ? "Devin Desktop is still installed, so its setup stays." : "Devin Desktop is set up.") : report.devin === "absent" ? "Devin Desktop isn't installed; nothing to remove." : "Can't tell whether Devin Desktop is installed here.");
  }
}

main().catch((error: unknown) => {
  process.stdout.write(`[t3-acp-adapter] Devin setup skipped: ${error instanceof Error ? error.message : String(error)}\n`);
});
