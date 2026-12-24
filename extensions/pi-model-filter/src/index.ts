import { ModelRegistry, ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { installRegistryPatch } from "./model-registry-patch.ts";
import { installModelRuntimePatch } from "./model-runtime-patch.ts";
import { ModelFilterSettingsStore } from "./settings.ts";

export default function providerModelFilterExtension(pi: ExtensionAPI): void {
    const settingsStore = new ModelFilterSettingsStore();
    const getSettings = () => settingsStore.load().settings;
    installModelRuntimePatch(ModelRuntime.prototype, getSettings);
    installRegistryPatch(ModelRegistry.prototype, getSettings);

    pi.on("session_start", async (_event, ctx) => {
        settingsStore.setContext(ctx);
        installRegistryPatch(ctx.modelRegistry, getSettings);
        settingsStore.reportDiagnostic(ctx, settingsStore.load());
    });

    pi.on("turn_start", (_event, ctx) => {
        settingsStore.setContext(ctx);
        settingsStore.reportDiagnostic(ctx, settingsStore.load());
    });
}
