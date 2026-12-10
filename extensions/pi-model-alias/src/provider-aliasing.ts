import type { ModelAliasSettings, ModelLike, ProviderAliasConfig } from "./model-aliasing.ts";

export type ModelSelectorItem = {
    provider: string;
    id: string;
    model: ModelLike;
};

type ProviderAliasIndex = {
    readonly size: number;
    readonly byProvider: ReadonlyMap<string, ProviderAliasConfig>;
};

const providerAliasIndexes = new WeakMap<readonly ProviderAliasConfig[], ProviderAliasIndex>();

function getProviderAliasIndex(
    providerAliases: readonly ProviderAliasConfig[],
): ProviderAliasIndex {
    const cached = providerAliasIndexes.get(providerAliases);
    if (cached?.size === providerAliases.length) return cached;

    const byProvider = new Map<string, ProviderAliasConfig>();
    for (const alias of providerAliases) {
        if (!byProvider.has(alias.provider)) byProvider.set(alias.provider, alias);
    }

    const index = { size: providerAliases.length, byProvider };
    providerAliasIndexes.set(providerAliases, index);

    return index;
}

export function getProviderAlias(
    provider: string,
    settings: ModelAliasSettings,
): ProviderAliasConfig | undefined {
    if (settings.providerAliases.length === 0) return undefined;
    return getProviderAliasIndex(settings.providerAliases).byProvider.get(provider);
}

export function getProviderDisplayName(
    provider: string,
    fallbackName: string,
    settings: ModelAliasSettings,
): string {
    return getProviderAlias(provider, settings)?.name ?? fallbackName;
}

export function applyProviderDisplayName(
    item: ModelSelectorItem,
    settings: ModelAliasSettings,
): ModelSelectorItem {
    const alias = getProviderAlias(item.model.provider, settings);
    if (alias === undefined) return item;

    return { ...item, provider: alias.name };
}

export function applyProviderDisplayNames(
    items: ModelSelectorItem[],
    settings: ModelAliasSettings,
): ModelSelectorItem[] {
    if (settings.providerAliases.length === 0) return items;
    return items.map((item) => applyProviderDisplayName(item, settings));
}
