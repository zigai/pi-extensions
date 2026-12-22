import { loadPiExtensionSettings, type PiSettingsContext } from "@zigai/pi-extension-settings/pi";
import { definePrevalidatedExtensionSettings } from "@zigai/pi-extension-settings/runtime";
import type { StaticDecode } from "typebox";

import settingsInput, { settingsSchema } from "./settings-input.ts";
import artifact from "./settings.prevalidated.ts";

export type PiMouseSettings = StaticDecode<typeof settingsSchema>;

export const piMouseSettingsDefinition = definePrevalidatedExtensionSettings(
    settingsInput,
    artifact,
);

export function loadPiMouseSettings(ctx: PiSettingsContext) {
    return loadPiExtensionSettings(piMouseSettingsDefinition, ctx, {
        bundledSchema: { kind: "url", url: new URL("../config.schema.json", import.meta.url) },
    });
}
