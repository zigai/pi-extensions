import { PHYSICAL_MODEL_ID } from "@zigai/pi-extension-internals";

export type ModelLike = {
    provider: string;
    id: string;
    [PHYSICAL_MODEL_ID]?: string;
};

export type FilterRuleConfig = {
    provider: string;
    models: string[];
};

export type NormalizedFilterRule = {
    providerPattern: string;
    providerRegex: RegExp;
    modelPatterns: string[];
    modelRegexes: RegExp[];
};

export type ModelFilterSettings = {
    includeRules: NormalizedFilterRule[];
    excludeRules: NormalizedFilterRule[];
};

function matchesRule(model: ModelLike, modelId: string, rule: NormalizedFilterRule): boolean {
    if (!rule.providerRegex.test(model.provider)) return false;
    return rule.modelRegexes.some((regex) => regex.test(modelId));
}

function isIncluded(
    model: ModelLike,
    modelId: string,
    rules: readonly NormalizedFilterRule[],
): boolean {
    let hasIncludePolicy = false;
    for (const rule of rules) {
        if (!rule.providerRegex.test(model.provider)) continue;

        hasIncludePolicy = true;

        if (rule.modelRegexes.some((regex) => regex.test(modelId))) return true;
    }

    return !hasIncludePolicy;
}

export function globToRegex(pattern: string): RegExp {
    let regex = "";
    for (const character of pattern) {
        if (character === "*") {
            regex += ".*";
        } else if (character === "?") {
            regex += ".";
        } else {
            regex += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
        }
    }

    return new RegExp(`^${regex}$`);
}

export function normalizeRules(rules: readonly FilterRuleConfig[]): NormalizedFilterRule[] {
    return rules.map((rule) => ({
        providerPattern: rule.provider,
        providerRegex: globToRegex(rule.provider),
        modelPatterns: rule.models,
        modelRegexes: rule.models.map((model) => globToRegex(model)),
    }));
}

export function isVisibleModel(model: ModelLike, settings: ModelFilterSettings): boolean {
    if (settings.includeRules.length === 0 && settings.excludeRules.length === 0) return true;

    const modelId = model[PHYSICAL_MODEL_ID] ?? model.id;
    if (!isIncluded(model, modelId, settings.includeRules)) return false;

    return !settings.excludeRules.some((rule) => matchesRule(model, modelId, rule));
}

export function filterModels(
    models: readonly ModelLike[],
    settings: ModelFilterSettings,
): ModelLike[] {
    if (settings.includeRules.length === 0 && settings.excludeRules.length === 0) {
        return [...models];
    }

    return models.filter((model) => isVisibleModel(model, settings));
}
