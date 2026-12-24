import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
    getPiGlobalSettingsPath,
    getPiProjectSettingsPath,
    loadPiExtensionSettings,
} from "@zigai/pi-extension-settings/pi";

import { statSync } from "node:fs";

import type { Static } from "typebox";

import { definePrevalidatedExtensionSettings } from "@zigai/pi-extension-settings/runtime";
import { normalizeRules, type FilterRuleConfig, type ModelFilterSettings } from "./model-filter.ts";
import {
    EXTENSION_ID,
    type LoadedModelFilterSettings,
    extensionSettingsInput,
    filterRuleSchema,
} from "./settings-input.ts";
import prevalidatedSettings from "./settings.prevalidated.ts";

export * from "./settings-input.ts";

export const modelFilterSettingsDefinition = definePrevalidatedExtensionSettings(
    extensionSettingsInput,
    prevalidatedSettings,
);

export default modelFilterSettingsDefinition;

type ParsedFilterRuleConfig = Static<typeof filterRuleSchema>;

type ParsedFilterConfig = {
    readonly include?: readonly ParsedFilterRuleConfig[];
    readonly exclude?: readonly ParsedFilterRuleConfig[];
};

function normalizeRule(rule: ParsedFilterRuleConfig): FilterRuleConfig {
    return {
        provider: rule.provider.trim(),
        models: rule.models.map((model) => model.trim()),
    };
}

export function decodeModelFilterSettings(config: ParsedFilterConfig): ModelFilterSettings {
    return {
        includeRules: normalizeRules((config.include ?? []).map(normalizeRule)),
        excludeRules: normalizeRules((config.exclude ?? []).map(normalizeRule)),
    };
}

export function getGlobalConfigPath(): string {
    return getPiGlobalSettingsPath(EXTENSION_ID);
}

export function getProjectConfigPath(cwd: string): string {
    return getPiProjectSettingsPath(EXTENSION_ID, cwd);
}

function settingsMtime(path: string): number {
    try {
        return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? -1;
    } catch {
        return -1;
    }
}

export class ModelFilterSettingsStore {
    private configCache: LoadedModelFilterSettings | undefined;
    private configCacheSignature: string | undefined;
    private configCwd: string | undefined;
    private projectTrusted: boolean | undefined;
    private reportedDiagnosticKey: string | undefined;

    setContext(ctx: ExtensionContext): void {
        const projectTrusted = ctx.isProjectTrusted();
        if (this.configCwd !== ctx.cwd || this.projectTrusted !== projectTrusted) {
            this.configCache = undefined;
        }
        this.configCwd = ctx.cwd;
        this.projectTrusted = projectTrusted;
    }

    reportDiagnostic(ctx: ExtensionContext, loaded: LoadedModelFilterSettings): void {
        if (loaded.diagnostic === undefined) {
            this.reportedDiagnosticKey = undefined;
            return;
        }

        const diagnosticKey = `${loaded.path}:${loaded.mtimeMs}:${loaded.diagnostic}`;
        if (this.reportedDiagnosticKey === diagnosticKey) return;

        this.reportedDiagnosticKey = diagnosticKey;
        ctx.ui.notify(loaded.diagnostic, "error");
    }

    load(): LoadedModelFilterSettings {
        const cwd = this.configCwd ?? process.cwd();
        const globalConfigPath = getGlobalConfigPath();
        const projectConfigPath = getProjectConfigPath(cwd);
        const globalMtime = settingsMtime(globalConfigPath);
        let projectMtime = -1;
        if (this.projectTrusted === true) projectMtime = settingsMtime(projectConfigPath);

        let configPath = globalConfigPath;
        let configMtime = globalMtime;
        let projectSignature = "untrusted";
        if (projectMtime !== -1) {
            configPath = projectConfigPath;
            configMtime = projectMtime;
            projectSignature = String(projectMtime);
        }

        const cacheSignature = `${globalMtime}:${projectSignature}`;
        if (this.configCache !== undefined && this.configCacheSignature === cacheSignature) {
            return this.configCache;
        }

        const loadedLayers = loadPiExtensionSettings(
            modelFilterSettingsDefinition,
            { cwd, isProjectTrusted: () => this.projectTrusted === true },
            {
                bundledSchema: {
                    kind: "url",
                    url: new URL("../config.schema.json", import.meta.url),
                },
            },
        );
        const mtimeMs = configMtime;

        try {
            const diagnostics = loadedLayers.diagnostics.map((diagnostic) => diagnostic.message);
            const loaded: LoadedModelFilterSettings = {
                path: configPath,
                mtimeMs,
                settings: decodeModelFilterSettings(loadedLayers.settings),
            };
            if (diagnostics.length > 0) {
                loaded.diagnostic = `Failed to load ${configPath}: ${diagnostics.join("; ")}`;
            }

            this.configCache = loaded;
            this.configCacheSignature = cacheSignature;
            return loaded;
        } catch (cause: unknown) {
            let message = String(cause);
            if (cause instanceof Error) message = cause.message;

            const loaded: LoadedModelFilterSettings = {
                path: configPath,
                mtimeMs,
                settings: { includeRules: [], excludeRules: [] },
                diagnostic: `Failed to load ${configPath}: ${message}`,
            };
            this.configCache = loaded;
            this.configCacheSignature = cacheSignature;
            return loaded;
        }
    }
}
