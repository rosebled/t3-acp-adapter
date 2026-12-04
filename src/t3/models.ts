import type * as acp from "@agentclientprotocol/sdk";

import type { ModelSelection } from "./client.js";

/** One choice of a model option, as T3's server config describes it. */
export interface T3OptionChoice {
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface T3OptionDescriptor {
  readonly id: string;
  readonly label?: string;
  readonly type?: string;
  readonly role?: string;
  readonly options?: ReadonlyArray<T3OptionChoice>;
  readonly currentValue?: unknown;
}

export interface T3Model {
  readonly slug: string;
  readonly name?: string;
  readonly subProvider?: string;
  readonly capabilities?: { readonly optionDescriptors?: ReadonlyArray<T3OptionDescriptor> } | null;
}

/** A provider instance (an account or harness) from T3's `server.getConfig`. */
export interface T3Provider {
  readonly instanceId: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly status?: string;
  readonly supportedRuntimeModes?: ReadonlyArray<string>;
  readonly models?: ReadonlyArray<T3Model>;
}

export const MODEL_CONFIG_ID = "model";
export const MODE_CONFIG_ID = "mode";
export const EFFORT_CONFIG_ID = "effort";

const RUNTIME_MODE_LABELS: ReadonlyArray<readonly [string, string, string]> = [
  ["approval-required", "Supervised", "Asks before commands and file edits"],
  ["auto-accept-edits", "Auto-accept edits", "Edits files without asking; asks before commands"],
  ["auto", "Auto", "Runs without asking, within T3's safety checks"],
  ["full-access", "Full access", "Runs everything without asking"],
];
export const RUNTIME_MODES: ReadonlySet<string> = new Set(RUNTIME_MODE_LABELS.map(([mode]) => mode));

/** Option ids T3's drivers use for reasoning effort when a descriptor carries no `role`. */
const EFFORT_OPTION_IDS = ["effort", "reasoningEffort", "reasoning_effort", "reasoning", "thought_level", "thinking_level", "variant"];

const SEPARATOR = "::";

export function modelValue(instanceId: string, slug: string): string {
  return `${instanceId}${SEPARATOR}${slug}`;
}

export function parseModelValue(value: string): { instanceId: string; slug: string } | undefined {
  const index = value.indexOf(SEPARATOR);
  if (index <= 0 || index + SEPARATOR.length >= value.length) return undefined;
  return { instanceId: value.slice(0, index), slug: value.slice(index + SEPARATOR.length) };
}

/** Providers a thread can run on now: enabled, ready, and with models. */
export function usableProviders(providers: ReadonlyArray<T3Provider>): T3Provider[] {
  return providers.filter(
    (provider) =>
      provider.enabled !== false &&
      (provider.status === undefined || provider.status === "ready") &&
      (provider.models?.length ?? 0) > 0,
  );
}

export function findModel(
  providers: ReadonlyArray<T3Provider>,
  instanceId: string,
  slug: string,
): { provider: T3Provider; model: T3Model } | undefined {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const model = provider?.models?.find((candidate) => candidate.slug === slug);
  return provider !== undefined && model !== undefined ? { provider, model } : undefined;
}

/** The model's reasoning-effort select, if it has one. */
export function effortDescriptor(model: T3Model | undefined): T3OptionDescriptor | undefined {
  const selects = (model?.capabilities?.optionDescriptors ?? []).filter(
    (descriptor) => descriptor.type === "select" && (descriptor.options?.length ?? 0) > 0,
  );
  return (
    selects.find((descriptor) => descriptor.role === "reasoning") ??
    EFFORT_OPTION_IDS.map((id) => selects.find((descriptor) => descriptor.id === id)).find((descriptor) => descriptor !== undefined)
  );
}

function selectionOptions(selection: ModelSelection): Array<{ id: string; value: unknown }> {
  if (!Array.isArray(selection.options)) return [];
  return selection.options.filter(
    (option): option is { id: string; value: unknown } =>
      typeof option === "object" && option !== null && typeof (option as { id?: unknown }).id === "string",
  );
}

function hasChoice(descriptor: T3OptionDescriptor, value: unknown): value is string {
  return typeof value === "string" && (descriptor.options ?? []).some((choice) => choice.id === value);
}

/** The effort the selection runs at: its own value, else the model's current or default choice. */
export function currentEffort(descriptor: T3OptionDescriptor, selection: ModelSelection): string {
  const chosen = selectionOptions(selection).find((option) => option.id === descriptor.id)?.value;
  if (hasChoice(descriptor, chosen)) return chosen;
  if (hasChoice(descriptor, descriptor.currentValue)) return descriptor.currentValue;
  const choices = descriptor.options ?? [];
  return (choices.find((choice) => choice.isDefault) ?? choices[0])!.id;
}

/** The runtime modes the selection's provider accepts. */
export function allowedModes(providers: ReadonlyArray<T3Provider>, selection: ModelSelection): string[] {
  const supported = providers.find((provider) => provider.instanceId === selection.instanceId)?.supportedRuntimeModes;
  const modes = RUNTIME_MODE_LABELS.map(([mode]) => mode);
  if (supported === undefined || supported.length === 0) return modes;
  const filtered = modes.filter((mode) => supported.includes(mode));
  return filtered.length > 0 ? filtered : modes;
}

/** Keeps the mode if the provider accepts it, else the closest less permissive one it does. */
export function normalizeMode(providers: ReadonlyArray<T3Provider>, selection: ModelSelection, mode: string): string {
  const allowed = allowedModes(providers, selection);
  if (allowed.includes(mode)) return mode;
  const order = RUNTIME_MODE_LABELS.map(([candidate]) => candidate);
  const index = order.indexOf(mode);
  for (let i = index - 1; i >= 0; i--) if (allowed.includes(order[i]!)) return order[i]!;
  return allowed[0]!;
}

/** Switches to another model, keeping the effort when the new model offers the same choice. */
export function withModel(providers: ReadonlyArray<T3Provider>, selection: ModelSelection, value: string): ModelSelection | undefined {
  const parsed = parseModelValue(value);
  if (parsed === undefined) return undefined;
  const found = findModel(usableProviders(providers), parsed.instanceId, parsed.slug);
  if (found === undefined) return undefined;
  // Picking the current model again changes nothing, so its other options (e.g. fast mode) stay.
  if (parsed.instanceId === selection.instanceId && parsed.slug === selection.model) return selection;
  const next: ModelSelection = { instanceId: parsed.instanceId, model: parsed.slug };
  const nextDescriptor = effortDescriptor(found.model);
  const previousDescriptor = effortDescriptor(findModel(providers, selection.instanceId, selection.model)?.model);
  if (nextDescriptor === undefined || previousDescriptor === undefined) return next;
  // Only an effort that was chosen carries over; otherwise the new model keeps its own default.
  const chosen = selectionOptions(selection).find((option) => option.id === previousDescriptor.id)?.value;
  return hasChoice(previousDescriptor, chosen) && hasChoice(nextDescriptor, chosen)
    ? { ...next, options: [{ id: nextDescriptor.id, value: chosen }] }
    : next;
}

export function withEffort(providers: ReadonlyArray<T3Provider>, selection: ModelSelection, value: string): ModelSelection | undefined {
  const descriptor = effortDescriptor(findModel(providers, selection.instanceId, selection.model)?.model);
  if (descriptor === undefined || !hasChoice(descriptor, value)) return undefined;
  const others = selectionOptions(selection).filter((option) => option.id !== descriptor.id);
  return { ...selection, options: [...others, { id: descriptor.id, value }] };
}

/** The editor's model, mode and effort menus for a session's current choices. */
export function buildConfigOptions(
  providers: ReadonlyArray<T3Provider>,
  selection: ModelSelection,
  runtimeMode: string,
): acp.SessionConfigOption[] {
  const usable = usableProviders(providers);
  // A model two accounts both offer (Claude and Claude Extra) names its account, since the editor's
  // toolbar shows only the chosen model's name.
  const providerCount = new Map<string, number>();
  for (const provider of usable) {
    for (const name of new Set((provider.models ?? []).map((model) => model.name ?? model.slug))) {
      providerCount.set(name, (providerCount.get(name) ?? 0) + 1);
    }
  }
  const label = (provider: T3Provider, model: T3Model): string => {
    const name = model.name ?? model.slug;
    return (providerCount.get(name) ?? 0) > 1 ? `${name} · ${provider.displayName ?? provider.instanceId}` : name;
  };
  const groups: acp.SessionConfigSelectGroup[] = usable.map((provider) => ({
    group: provider.instanceId,
    name: provider.displayName ?? provider.instanceId,
    options: (provider.models ?? []).map((model) => ({
      value: modelValue(provider.instanceId, model.slug),
      name: label(provider, model),
      ...(model.subProvider === undefined ? {} : { description: model.subProvider }),
    })),
  }));
  const current = modelValue(selection.instanceId, selection.model);
  if (!groups.some((group) => group.options.some((option) => option.value === current))) {
    // The thread's model is not offered right now (e.g. its provider is signed out); still show it.
    const found = findModel(providers, selection.instanceId, selection.model);
    groups.unshift({
      group: "current",
      name: "Current",
      options: [{ value: current, name: found?.model.name ?? selection.model }],
    });
  }
  const options: acp.SessionConfigOption[] = [
    {
      type: "select",
      id: MODEL_CONFIG_ID,
      name: "Model",
      category: "model",
      currentValue: current,
      options: groups,
    },
    {
      type: "select",
      id: MODE_CONFIG_ID,
      name: "Approvals",
      category: "mode",
      currentValue: runtimeMode,
      options: RUNTIME_MODE_LABELS.filter(([mode]) => allowedModes(providers, selection).includes(mode) || mode === runtimeMode).map(
        ([mode, name, description]) => ({ value: mode, name, description }),
      ),
    },
  ];
  const descriptor = effortDescriptor(findModel(providers, selection.instanceId, selection.model)?.model);
  if (descriptor !== undefined) {
    options.push({
      type: "select",
      id: EFFORT_CONFIG_ID,
      name: descriptor.label ?? "Reasoning",
      category: "thought_level",
      currentValue: currentEffort(descriptor, selection),
      options: (descriptor.options ?? []).map((choice) => ({
        value: choice.id,
        name: choice.label ?? choice.id,
        ...(choice.description === undefined ? {} : { description: choice.description }),
      })),
    });
  }
  return options;
}
