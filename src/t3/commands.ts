import type * as acp from "@agentclientprotocol/sdk";

/** A slash command or skill as T3's provider list (or its per-folder snapshot) has it. */
interface T3SlashCommand {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly input?: { readonly hint?: unknown } | null;
}

interface T3Skill {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly shortDescription?: unknown;
  readonly enabled?: unknown;
  readonly userInvocable?: unknown;
}

/** The part of a T3 provider that lists what its composer offers after `/` and `$`. */
export interface T3ProviderCatalog {
  readonly slashCommands?: ReadonlyArray<T3SlashCommand>;
  readonly skills?: ReadonlyArray<T3Skill>;
  readonly workspaceSnapshots?: ReadonlyArray<{
    readonly cwd?: unknown;
    readonly slashCommands?: ReadonlyArray<T3SlashCommand>;
    readonly skills?: ReadonlyArray<T3Skill>;
    readonly slashCommandsPending?: unknown;
  }>;
}

/** What the editor's `/` menu shows for a session, and which of its names are skills. */
export interface CommandCatalog {
  readonly commands: acp.AvailableCommand[];
  /** Lowercased names that T3 invokes as `$name` skill mentions rather than `/name` commands. */
  readonly skills: ReadonlySet<string>;
}

export const EMPTY_CATALOG: CommandCatalog = { commands: [], skills: new Set() };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The commands T3's composer offers for this provider in `cwd`: its slash commands, then the skills
 * a person may invoke, minus any a command already names. Mirrors T3's web composer, which prefers
 * the folder's snapshot over the machine-wide lists.
 */
export function commandCatalog(provider: T3ProviderCatalog | undefined, cwd: string): CommandCatalog {
  if (provider === undefined) return EMPTY_CATALOG;
  const snapshot = provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
  const slashCommands = snapshot?.slashCommands ?? provider.slashCommands ?? [];
  const skills = snapshot?.skills ?? provider.skills ?? [];
  const seen = new Set<string>();
  const commands: acp.AvailableCommand[] = [];
  for (const command of slashCommands) {
    const name = text(text(command.name)?.replace(/^\//, ""));
    if (name === undefined || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const hint = text(command.input?.hint);
    commands.push({ name, description: text(command.description) ?? "", ...(hint === undefined ? {} : { input: { hint } }) });
  }
  const skillNames = new Set<string>();
  for (const skill of skills) {
    const name = text(text(skill.name)?.replace(/^\$/, ""));
    if (name === undefined || skill.enabled !== true || skill.userInvocable === false || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    skillNames.add(name.toLowerCase());
    commands.push({ name, description: text(skill.shortDescription) ?? text(skill.description) ?? "Skill" });
  }
  return { commands, skills: skillNames };
}

/**
 * The editor sends a picked command as `/name rest`. T3 takes skills as `$name` mentions, so a
 * leading skill name is rewritten; commands and other text pass through unchanged.
 */
export function withSkillMention(prompt: string, catalog: CommandCatalog): string {
  const match = /^(\s*)\/(\S+)(?=\s|$)/u.exec(prompt);
  if (match === null || !catalog.skills.has(match[2]!.toLowerCase())) return prompt;
  return `${match[1]}$${match[2]}${prompt.slice(match[0].length)}`;
}

export function sameCommands(left: ReadonlyArray<acp.AvailableCommand>, right: ReadonlyArray<acp.AvailableCommand>): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
