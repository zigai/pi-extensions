import {
    getAliasModelIdCollision,
    type ModelLike,
    type ModelAliasSettings,
} from "./model-aliasing.ts";
import type { LoadedModelAliasSettings } from "./settings.ts";

function sameModels(left: readonly ModelLike[], right: readonly ModelLike[]): boolean {
    if (left === right) return true;
    if (left.length !== right.length) return false;

    return left.every((model, index) => model === right[index]);
}

/** Settings identity caches registry validation; explicit refresh rechecks native models.
 * Selector snapshots validate independently and never replace the registry cache. */
export class AliasPolicy {
    private validatedConfig?: {
        source: LoadedModelAliasSettings;
        loaded: LoadedModelAliasSettings;
    };

    private selectorSettings?: {
        loaded: LoadedModelAliasSettings;
        models: readonly ModelLike[];
        settings: ModelAliasSettings;
    };

    private readonly source: { loadSettings(): LoadedModelAliasSettings };

    constructor(source: { loadSettings(): LoadedModelAliasSettings }) {
        this.source = source;
    }

    load(
        nativeModels: () => readonly ModelLike[],
        refreshModels = false,
    ): LoadedModelAliasSettings {
        const loaded = this.source.loadSettings();
        if (!refreshModels && this.validatedConfig?.source === loaded) {
            return this.validatedConfig.loaded;
        }

        let validated = loaded;

        if (loaded.diagnostic === undefined && loaded.settings.aliases.length > 0) {
            const models = nativeModels();
            const collision = getAliasModelIdCollision(loaded.settings, models);
            if (collision !== undefined) {
                validated = {
                    ...loaded,
                    settings: {
                        ...loaded.settings,
                        aliases: [],
                        providerAliases: [],
                    },
                    diagnostic: `Failed to load ${loaded.path}: ${collision}`,
                };
            }
        }

        this.validatedConfig = { source: loaded, loaded: validated };
        return validated;
    }

    forModels(models: readonly ModelLike[]): ModelAliasSettings {
        const loaded = this.source.loadSettings();
        const cached = this.selectorSettings;
        if (cached?.loaded === loaded && sameModels(cached.models, models)) return cached.settings;

        let settings = loaded.settings;
        if (
            loaded.diagnostic === undefined &&
            getAliasModelIdCollision(loaded.settings, models) !== undefined
        ) {
            settings = { ...loaded.settings, aliases: [], providerAliases: [] };
        }

        this.selectorSettings = { loaded, models: [...models], settings };
        return settings;
    }
}
