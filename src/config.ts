import os from "node:os";
import path from "node:path";

/** The adapter's config folder: `$XDG_CONFIG_HOME/t3-acp-adapter` or `~/.config/t3-acp-adapter`. */
export function configFolder(base?: string): string {
  const configHome = base ?? (process.env.XDG_CONFIG_HOME !== undefined && process.env.XDG_CONFIG_HOME.length > 0 ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config"));
  return path.join(configHome, "t3-acp-adapter");
}
