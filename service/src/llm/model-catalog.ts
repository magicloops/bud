import type { MachineId } from "../db/schema.js";
export type ProviderId = "anthropic" | "openai" | "ds4" | "bud_local";

export type ReasoningLevel =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type ReasoningControl =
  | {
      kind: "openai_reasoning_effort";
      levels: readonly ReasoningLevel[];
      defaultLevel: ReasoningLevel;
      requestField: "reasoning.effort";
    }
  | {
      kind: "anthropic_output_effort";
      levels: readonly ReasoningLevel[];
      defaultLevel: ReasoningLevel;
      requestField: "output_config.effort";
      thinking: "adaptive";
      thinkingDisplay: "summarized" | "omitted";
    }
  | {
      kind: "anthropic_thinking_budget";
      levels: readonly ReasoningLevel[];
      defaultLevel: ReasoningLevel;
      budgets: Partial<Record<ReasoningLevel, number>>;
      thinking: "manual";
    }
  | {
      kind: "ds4_responses_reasoning_effort";
      levels: readonly ReasoningLevel[];
      defaultLevel: ReasoningLevel;
      requestField: "reasoning.effort";
      maxRequiresContextWindowTokens: number;
    }
  | {
      kind: "none";
      levels: readonly ["none"];
      defaultLevel: "none";
    };

export type ModelCatalogEntry = {
  id: string;
  provider: ProviderId;
  providerModel: string;
  displayName: string;
  family: "claude" | "gpt" | "deepseek" | "local";
  tier: "frontier" | "balanced" | "fast" | "local";
  sortOrder: number;
  defaultForProvider?: boolean;
  globalDefault?: boolean;
  capabilities: {
    vision: boolean;
    tools: boolean;
    streaming: boolean;
    structuredOutputs: boolean;
    contextWindowTokens: number;
    maxOutputTokens: number;
    usableContextWindowTokens?: number;
    reservedOutputTokens?: number;
  };
  reasoning: ReasoningControl;
};

export type ReasoningLevelOption = {
  value: ReasoningLevel;
  label: string;
};

const OPENAI_REQUIRED_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
// Models that support disabling reasoning as well as the full effort range.
const OPENAI_OPTIONAL_REASONING_LEVELS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const CLAUDE_4_6_REASONING_LEVELS = ["low", "medium", "high", "max"] as const;
const CLAUDE_OPUS_4_7_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_HAIKU_4_5_REASONING_LEVELS = ["none", "low", "medium", "high"] as const;
const DS4_RESPONSES_REASONING_LEVELS = ["none", "low"] as const;
export const DS4_MAX_THINKING_CONTEXT_WINDOW_TOKENS = 393_216;

export const MODEL_CATALOG = [
  {
    id: "claude-opus-4-6",
    provider: "anthropic",
    providerModel: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    family: "claude",
    tier: "frontier",
    sortOrder: 10,
    defaultForProvider: true,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    },
    reasoning: {
      kind: "anthropic_output_effort",
      levels: CLAUDE_4_6_REASONING_LEVELS,
      defaultLevel: "high",
      requestField: "output_config.effort",
      thinking: "adaptive",
      thinkingDisplay: "summarized",
    },
  },
  {
    id: "claude-sonnet-4-6",
    provider: "anthropic",
    providerModel: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    family: "claude",
    tier: "balanced",
    sortOrder: 20,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    },
    reasoning: {
      kind: "anthropic_output_effort",
      levels: CLAUDE_4_6_REASONING_LEVELS,
      defaultLevel: "medium",
      requestField: "output_config.effort",
      thinking: "adaptive",
      thinkingDisplay: "summarized",
    },
  },
  {
    id: "claude-haiku-4-5",
    provider: "anthropic",
    providerModel: "claude-haiku-4-5-20251001",
    displayName: "Claude Haiku 4.5",
    family: "claude",
    tier: "fast",
    sortOrder: 30,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: false,
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
    },
    reasoning: {
      kind: "anthropic_thinking_budget",
      levels: CLAUDE_HAIKU_4_5_REASONING_LEVELS,
      defaultLevel: "none",
      thinking: "manual",
      budgets: {
        low: 1_024,
        medium: 4_096,
        high: 16_384,
      },
    },
  },
  {
    id: "claude-opus-4-7",
    provider: "anthropic",
    providerModel: "claude-opus-4-7",
    displayName: "Claude Opus 4.7",
    family: "claude",
    tier: "frontier",
    sortOrder: 40,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    },
    reasoning: {
      kind: "anthropic_output_effort",
      levels: CLAUDE_OPUS_4_7_REASONING_LEVELS,
      defaultLevel: "xhigh",
      requestField: "output_config.effort",
      thinking: "adaptive",
      thinkingDisplay: "omitted",
    },
  },
  {
    id: "gpt-6-astra",
    provider: "openai",
    providerModel: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    family: "gpt",
    tier: "frontier",
    sortOrder: 100,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_REQUIRED_REASONING_LEVELS,
      defaultLevel: "medium",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-6.1-sol",
    provider: "openai",
    providerModel: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    family: "gpt",
    tier: "frontier",
    sortOrder: 101,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_REQUIRED_REASONING_LEVELS,
      defaultLevel: "medium",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-6-sol",
    provider: "openai",
    providerModel: "gpt-6-sol",
    displayName: "GPT-6 Sol",
    family: "gpt",
    tier: "balanced",
    sortOrder: 102,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_OPTIONAL_REASONING_LEVELS,
      defaultLevel: "medium",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-6-luna",
    provider: "openai",
    providerModel: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    family: "gpt",
    tier: "fast",
    sortOrder: 103,
    globalDefault: true,
    defaultForProvider: true,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_OPTIONAL_REASONING_LEVELS,
      defaultLevel: "high",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-5.6-sol",
    provider: "openai",
    providerModel: "gpt-5.6-sol",
    displayName: "GPT-5.6 Sol",
    family: "gpt",
    tier: "frontier",
    sortOrder: 104,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      // Usable window capped at the 272K pricing knee (prompts above it
      // bill 2x input / 1.5x output for the whole request). This caps INPUT
      // directly; the output reserve is applied against the hard window, so
      // the usable input window is the full 272K (Codex's active window).
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_OPTIONAL_REASONING_LEVELS,
      defaultLevel: "low",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-5.6-terra",
    provider: "openai",
    providerModel: "gpt-5.6-terra",
    displayName: "GPT-5.6 Terra",
    family: "gpt",
    tier: "balanced",
    sortOrder: 106,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_OPTIONAL_REASONING_LEVELS,
      defaultLevel: "low",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "gpt-5.6-luna",
    provider: "openai",
    providerModel: "gpt-5.6-luna",
    displayName: "GPT-5.6 Luna",
    family: "gpt",
    tier: "fast",
    sortOrder: 108,
    capabilities: {
      vision: true,
      tools: true,
      streaming: true,
      structuredOutputs: true,
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      usableContextWindowTokens: 272_000,
      reservedOutputTokens: 128_000,
    },
    reasoning: {
      kind: "openai_reasoning_effort",
      levels: OPENAI_OPTIONAL_REASONING_LEVELS,
      defaultLevel: "high",
      requestField: "reasoning.effort",
    },
  },
  {
    id: "ds4-deepseek-v4-flash",
    provider: "ds4",
    providerModel: "deepseek-v4-flash",
    displayName: "ds4 DeepSeek V4",
    family: "deepseek",
    tier: "local",
    sortOrder: 300,
    capabilities: {
      vision: false,
      tools: true,
      streaming: true,
      structuredOutputs: false,
      contextWindowTokens: 100_000,
      maxOutputTokens: 384_000,
      reservedOutputTokens: 20_000,
    },
    reasoning: {
      kind: "ds4_responses_reasoning_effort",
      levels: DS4_RESPONSES_REASONING_LEVELS,
      defaultLevel: "none",
      requestField: "reasoning.effort",
      maxRequiresContextWindowTokens: DS4_MAX_THINKING_CONTEXT_WINDOW_TOKENS,
    },
  },
] as const satisfies readonly ModelCatalogEntry[];

const MODEL_CATALOG_BY_ID = new Map<string, ModelCatalogEntry>(
  MODEL_CATALOG.map((entry): [string, ModelCatalogEntry] => [entry.id, entry]),
);
const MODEL_CATALOG_BY_PROVIDER_MODEL = new Map<string, ModelCatalogEntry>(
  MODEL_CATALOG.map((entry): [string, ModelCatalogEntry] => [entry.providerModel, entry]),
);

export function listCatalogEntries(): ModelCatalogEntry[] {
  return [...MODEL_CATALOG].sort((left, right) => left.sortOrder - right.sortOrder);
}

export function listCatalogEntriesForProviders(providers: Iterable<string>): ModelCatalogEntry[] {
  const providerSet = new Set(providers);
  return listCatalogEntries().filter((entry) => providerSet.has(entry.provider));
}

// Dynamically synthesized entries for bud-local models
// (design/generic-local-llm-support.md): keyed by owning bud so capability
// refreshes replace that bud's set atomically. Static catalog always wins on
// id collisions; the global catalog listing never includes dynamic entries.
const DYNAMIC_CATALOG_BY_MACHINE = new Map<string, Map<string, ModelCatalogEntry>>();

export function registerDynamicCatalogEntries(
  machineId: MachineId,
  entries: ModelCatalogEntry[],
): void {
  DYNAMIC_CATALOG_BY_MACHINE.set(
    machineId,
    new Map(entries.map((entry) => [entry.id, entry])),
  );
}

export function clearDynamicCatalogEntries(machineId: MachineId): void {
  DYNAMIC_CATALOG_BY_MACHINE.delete(machineId);
}

export function getDynamicCatalogEntry(modelId: string): ModelCatalogEntry | null {
  for (const entries of DYNAMIC_CATALOG_BY_MACHINE.values()) {
    const entry = entries.get(modelId);
    if (entry) {
      return entry;
    }
  }
  return null;
}

export function getCatalogEntry(modelId: string): ModelCatalogEntry | null {
  return (
    MODEL_CATALOG_BY_ID.get(modelId) ??
    MODEL_CATALOG_BY_PROVIDER_MODEL.get(modelId) ??
    getDynamicCatalogEntry(modelId)
  );
}

export function isRetiredOpenAIModel(model: string): boolean {
  return /^gpt-5\.(?:4|5)(?:$|-)/.test(model);
}

export function resolveProviderModel(modelId: string): string {
  return getCatalogEntry(modelId)?.providerModel ?? modelId;
}

export function getGlobalDefaultModelEntry(): ModelCatalogEntry {
  const globalDefaults = listCatalogEntries().filter((entry) => entry.globalDefault);
  if (globalDefaults.length !== 1) {
    throw new Error(`Expected exactly one global default model, found ${globalDefaults.length}`);
  }
  return globalDefaults[0];
}

export function getDefaultModelEntryForProviders(providers: Iterable<string>): ModelCatalogEntry | null {
  const entries = listCatalogEntriesForProviders(providers);
  const globalDefault = entries.find((entry) => entry.globalDefault);
  if (globalDefault) {
    return globalDefault;
  }
  return entries.find((entry) => entry.defaultForProvider) ?? entries[0] ?? null;
}

export function formatReasoningLevel(level: ReasoningLevel): string {
  switch (level) {
    case "none":
      return "Fast";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra high";
    case "max":
      return "Max";
  }
}

export function getReasoningLevelOptions(entry: ModelCatalogEntry): ReasoningLevelOption[] {
  return entry.reasoning.levels.map((level) => ({
    value: level,
    label: formatReasoningLevelForEntry(entry, level),
  }));
}

function formatReasoningLevelForEntry(
  entry: ModelCatalogEntry,
  level: ReasoningLevel,
): string {
  if (entry.reasoning.kind === "ds4_responses_reasoning_effort") {
    switch (level) {
      case "low":
        return "Thinking";
      case "max":
        return "Max thinking";
      default:
        return formatReasoningLevel(level);
    }
  }

  return formatReasoningLevel(level);
}
