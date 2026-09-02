import type { RoleConfig } from "./config.js";
import type { ModelSelection, SubagentThinkingLevel, SubagentTier } from "./types.js";

export interface DifficultyFeatures {
  files: number;
  modules: number;
  ambiguity: boolean;
  crossLayer: boolean;
  highRisk: boolean;
  diffLines: number;
  evidenceDepth: number;
}

export interface AvailableSubagentModel {
  reference: string;
}

export interface SelectionInput {
  roleConfig: RoleConfig;
  features?: DifficultyFeatures;
  forcedRoleTier?: SubagentTier;
  userOverride?: { tier?: SubagentTier; model?: string; thinking?: SubagentThinkingLevel };
  parent: { model: string; thinking: SubagentThinkingLevel };
  availableModels: AvailableSubagentModel[];
}

export function classifyDifficulty(features: DifficultyFeatures): SubagentTier {
  const score = Number(features.files > 3)
    + Number(features.modules > 2)
    + Number(features.ambiguity)
    + Number(features.crossLayer)
    + Number(features.diffLines > 200)
    + Number(features.evidenceDepth > 1)
    + (features.highRisk ? 2 : 0);
  if (score <= 1) return "light";
  if (score <= 4) return "standard";
  return "deep";
}

export function selectSubagentModel(input: SelectionInput): ModelSelection {
  const automaticTier = input.features === undefined ? undefined : classifyDifficulty(input.features);
  const tier = input.userOverride?.tier
    ?? input.forcedRoleTier
    ?? automaticTier
    ?? input.roleConfig.defaultTier;
  const configured = input.roleConfig.tiers[tier];
  const model = input.userOverride?.model?.trim() || configured?.model || input.parent.model;
  const thinking = input.userOverride?.thinking ?? configured?.thinking ?? input.parent.thinking;
  if (model !== input.parent.model && !input.availableModels.some((candidate) => candidate.reference === model)) {
    throw new Error(`Configured subagent model is not available: ${model}`);
  }
  const reason = input.userOverride && Object.keys(input.userOverride).length > 0
    ? "user override"
    : input.forcedRoleTier !== undefined
      ? "role policy"
      : automaticTier !== undefined
        ? "automatic difficulty"
        : "role default";
  return { tier, model, thinking, reason };
}
