import { ModelRegistry, ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerExtensionDiagnostics } from "@zigai/pi-extension-internals";
import { installModelSelectorProviderPatch } from "./model-selector-patch.ts";
import { installModelRuntimeAliasPatch } from "./model-runtime-patch.ts";
import {
    installScopedModelsProviderPatchFromPi,
    type ScopedSelectorInterception,
} from "./scoped-model-selector-patch.ts";
import {
    aliasForProviderRequest,
    isProviderPayload,
    rewritePayloadModel,
} from "./provider-payload.ts";
import { installRegistryPatch, getNativeModels } from "./registry-patch.ts";
import { AliasPolicy } from "./alias-policy.ts";
import { ModelAliasSettingsStore } from "./settings.ts";

export default function modelAliasExtension(pi: ExtensionAPI): void {
    const settingsStore = new ModelAliasSettingsStore();
    const policy = new AliasPolicy({ loadSettings: () => settingsStore.load() });
    installRegistryPatch(ModelRegistry.prototype, policy);

    let runtimePatch = installModelRuntimeAliasPatch(ModelRuntime.prototype, policy);
    let scopedInterception: ScopedSelectorInterception | undefined;

    pi.on("session_start", (_event, ctx) => {
        scopedInterception?.dispose();
        scopedInterception = undefined;
        runtimePatch ??= installModelRuntimeAliasPatch(ModelRuntime.prototype, policy);
        installModelSelectorProviderPatch(policy);
        scopedInterception = installScopedModelsProviderPatchFromPi(policy);
        settingsStore.setContext(ctx);

        const registry = ctx.modelRegistry;
        installRegistryPatch(registry, policy);
        settingsStore.reportError(
            ctx,
            policy.load(() => getNativeModels(registry), true),
        );
    });

    pi.on("session_shutdown", () => {
        scopedInterception?.dispose();
        scopedInterception = undefined;
        runtimePatch?.dispose();
        runtimePatch = undefined;
    });

    pi.on("turn_start", (_event, ctx) => {
        settingsStore.setContext(ctx);
        settingsStore.reportError(
            ctx,
            policy.load(() => getNativeModels(ctx.modelRegistry), true),
        );
    });

    pi.on("before_provider_request", (event, ctx) => {
        settingsStore.setContext(ctx);

        const loaded = policy.load(() => getNativeModels(ctx.modelRegistry), true);
        settingsStore.reportError(ctx, loaded);

        if (!isProviderPayload(event.payload)) return undefined;

        const alias = aliasForProviderRequest(event.payload, ctx.model, loaded.settings);
        if (alias === undefined) return undefined;
        return rewritePayloadModel(event.payload, alias.model);
    });
    registerExtensionDiagnostics(pi);
}
