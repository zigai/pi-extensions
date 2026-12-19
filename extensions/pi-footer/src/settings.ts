import { loadPiExtensionSettings } from "@zigai/pi-extension-settings/pi";

import { Type, type Static } from "typebox";

import { Value } from "typebox/value";

import { definePrevalidatedExtensionSettings } from "@zigai/pi-extension-settings/runtime";
import {
    FOOTER_CUSTOM_SLOT_ID_PATTERN,
    type FooterLayout,
    type FooterSlotId,
} from "./footer-model.ts";
import {
    FOOTER_LAYOUT,
    FOOTER_SHORTCUT_TARGET_PATTERN,
    type FooterConfig,
    type FooterLayoutSettings,
    type FooterLayoutSettingsParseResult,
    type FooterSettings,
    type FooterSettingsParseResult,
    type FooterSettingsSource,
    type FooterShortcutSettings,
    type FooterShortcutSettingsInput,
    type LoadedFooterConfig,
    extensionSettingsInput,
    footerSlotIdSchema,
    optionalFooterShortcutSchema,
} from "./settings-input.ts";
import prevalidatedSettings from "./settings.prevalidated.ts";

export * from "./settings-input.ts";

export const footerSettingsDefinition = definePrevalidatedExtensionSettings(
    extensionSettingsInput,
    prevalidatedSettings,
);

export default footerSettingsDefinition;

const FooterLayoutSchema = Type.Object(
    {
        left: Type.Optional(Type.Array(footerSlotIdSchema, { uniqueItems: true })),
        right: Type.Optional(Type.Array(footerSlotIdSchema, { uniqueItems: true })),
        hidden: Type.Optional(Type.Array(footerSlotIdSchema, { uniqueItems: true })),
    },
    { additionalProperties: false },
);

const FooterShortcutsSchema = Type.Record(
    Type.String({ pattern: FOOTER_SHORTCUT_TARGET_PATTERN }),
    optionalFooterShortcutSchema,
);

const FooterConfigSchema = Type.Object(
    {
        $schema: Type.Optional(Type.String()),
        separator: Type.Optional(Type.String()),
        thinkingStyle: Type.Optional(Type.Union([Type.Literal("squares"), Type.Literal("text")])),
        showGitAheadBehind: Type.Optional(Type.Boolean()),
        interactiveMouse: Type.Optional(Type.Boolean()),
        shortcuts: Type.Optional(FooterShortcutsSchema),
        layout: Type.Optional(FooterLayoutSchema),
    },
    { additionalProperties: false },
);

type ParsedFooterConfig = Static<typeof FooterConfigSchema>;

const BUILTIN_FOOTER_SLOT_IDS = new Set([
    "path",
    "branch",
    "provider",
    "model",
    "thinking",
    "mcp",
    "cost",
    "context",
]);

const FOOTER_CUSTOM_SLOT_ID_REGEX = new RegExp(FOOTER_CUSTOM_SLOT_ID_PATTERN);

export const DEFAULT_FOOTER_SHORTCUTS: FooterShortcutSettings = {
    path: null,
    branch: null,
    provider: null,
    model: null,
    thinking: null,
    context: null,
};

export const DEFAULT_FOOTER_CONFIG: FooterConfig = {
    separator: "·",
    thinkingStyle: "squares",
    showGitAheadBehind: false,
    interactiveMouse: true,
    shortcuts: { ...DEFAULT_FOOTER_SHORTCUTS },
    layout: {
        left: [...FOOTER_LAYOUT.left],
        right: [...FOOTER_LAYOUT.right],
        hidden: [],
    },
};

function formatSchemaPath(instancePath: string): string {
    if (instancePath.length === 0) return "root";
    return instancePath
        .slice(1)
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
        .join(".");
}

function isParsedFooterConfig(value: unknown): value is ParsedFooterConfig {
    return Value.Check(FooterConfigSchema, value);
}

function sanitizeSeparator(value: string): string {
    return value
        .replace(/[\r\n\t]/g, " ")
        .replace(/ +/g, " ")
        .trim();
}

function cloneSlotIds(values: readonly FooterSlotId[]): FooterSlotId[] {
    return [...values];
}

function isFooterSlotId(value: string): value is FooterSlotId {
    return BUILTIN_FOOTER_SLOT_IDS.has(value) || FOOTER_CUSTOM_SLOT_ID_REGEX.test(value);
}

function parseSlotIds(values: readonly string[]): FooterSlotId[] {
    const slotIds: FooterSlotId[] = [];
    for (const value of values) {
        if (isFooterSlotId(value)) {
            slotIds.push(value);
        }
    }

    return slotIds;
}

function findSharedVisibleSlotId(
    left: readonly FooterSlotId[] | undefined,
    right: readonly FooterSlotId[] | undefined,
    hidden: readonly FooterSlotId[] | undefined,
): FooterSlotId | undefined {
    if (left === undefined || right === undefined) return undefined;

    const hiddenIds = new Set(hidden ?? []);
    const leftIds = new Set<FooterSlotId>();
    for (const slotId of left) {
        if (!hiddenIds.has(slotId)) {
            leftIds.add(slotId);
        }
    }

    for (const slotId of right) {
        if (hiddenIds.has(slotId)) continue;
        if (leftIds.has(slotId)) return slotId;
    }

    return undefined;
}

function parseFooterLayoutSettings(
    layout: NonNullable<ParsedFooterConfig["layout"]>,
    label: string,
): FooterLayoutSettingsParseResult {
    const settings: FooterLayoutSettings = {};

    if (layout.left !== undefined) {
        settings.left = parseSlotIds(layout.left);
    }

    if (layout.right !== undefined) {
        settings.right = parseSlotIds(layout.right);
    }

    if (layout.hidden !== undefined) {
        settings.hidden = parseSlotIds(layout.hidden);
    }

    const sharedSlotId = findSharedVisibleSlotId(settings.left, settings.right, settings.hidden);
    if (sharedSlotId !== undefined) {
        return {
            errors: [`${label}.layout cannot place "${sharedSlotId}" on both left and right.`],
        } satisfies FooterLayoutSettingsParseResult;
    }

    return { layout: settings, errors: [] } satisfies FooterLayoutSettingsParseResult;
}

const BUILTIN_SHORTCUT_KEYS = new Set([
    "path",
    "branch",
    "provider",
    "model",
    "thinking",
    "context",
]);

type FooterShortcutsParseResult = {
    readonly shortcuts: FooterShortcutSettingsInput;
    readonly errors: readonly string[];
};

function parseFooterShortcutsSettings(
    shortcuts: NonNullable<ParsedFooterConfig["shortcuts"]>,
    label: string,
): FooterShortcutsParseResult {
    const parsedShortcuts: FooterShortcutSettingsInput = {};
    const errors: string[] = [];

    for (const [key, value] of Object.entries(shortcuts)) {
        if (BUILTIN_SHORTCUT_KEYS.has(key)) {
            if (key === "path") parsedShortcuts.path = value;
            else if (key === "branch") parsedShortcuts.branch = value;
            else if (key === "provider") parsedShortcuts.provider = value;
            else if (key === "model") parsedShortcuts.model = value;
            else if (key === "thinking") parsedShortcuts.thinking = value;
            else if (key === "context") parsedShortcuts.context = value;
            continue;
        }

        if (!FOOTER_CUSTOM_SLOT_ID_REGEX.test(key)) {
            errors.push(`${label}.shortcuts.${key} is not a valid built-in or namespaced slot ID.`);
            continue;
        }

        const separator = key.indexOf(".");
        const customId: `${string}.${string}` = `${key.slice(0, separator)}.${key.slice(separator + 1)}`;
        parsedShortcuts[customId] = value;
    }

    return { shortcuts: parsedShortcuts, errors };
}

function buildParsedFooterSettings(
    parsed: ParsedFooterConfig,
    label: string,
): FooterSettingsParseResult {
    if (
        parsed.separator === undefined &&
        parsed.thinkingStyle === undefined &&
        parsed.showGitAheadBehind === undefined &&
        parsed.interactiveMouse === undefined &&
        parsed.shortcuts === undefined &&
        parsed.layout === undefined
    ) {
        return { settings: {}, errors: [] } satisfies FooterSettingsParseResult;
    }

    const nextSettings: FooterSettings = {};
    const errors: string[] = [];

    if (parsed.separator !== undefined) {
        const sanitized = sanitizeSeparator(parsed.separator);
        if (sanitized.length === 0) {
            errors.push(`${label}.separator must contain a visible character.`);
        } else {
            nextSettings.separator = sanitized;
        }
    }

    if (parsed.thinkingStyle !== undefined) {
        nextSettings.thinkingStyle = parsed.thinkingStyle;
    }

    if (parsed.showGitAheadBehind !== undefined) {
        nextSettings.showGitAheadBehind = parsed.showGitAheadBehind;
    }

    if (parsed.interactiveMouse !== undefined) {
        nextSettings.interactiveMouse = parsed.interactiveMouse;
    }

    if (parsed.shortcuts !== undefined) {
        const parsedShortcuts = parseFooterShortcutsSettings(parsed.shortcuts, label);
        nextSettings.shortcuts = parsedShortcuts.shortcuts;
        errors.push(...parsedShortcuts.errors);
    }

    if (parsed.layout !== undefined) {
        const parsedLayout = parseFooterLayoutSettings(parsed.layout, label);
        if (parsedLayout.layout !== undefined) {
            nextSettings.layout = parsedLayout.layout;
        }

        errors.push(...parsedLayout.errors);
    }

    return { settings: nextSettings, errors } satisfies FooterSettingsParseResult;
}

function buildFooterShortcuts(shortcuts: FooterSettings["shortcuts"]): FooterShortcutSettings {
    const extras: FooterShortcutSettingsInput = {};

    if (shortcuts !== undefined) {
        for (const [key, value] of Object.entries(shortcuts)) {
            if (BUILTIN_SHORTCUT_KEYS.has(key) || value === undefined) continue;
            if (!FOOTER_CUSTOM_SLOT_ID_REGEX.test(key)) continue;

            const separator = key.indexOf(".");
            const customId: `${string}.${string}` = `${key.slice(0, separator)}.${key.slice(separator + 1)}`;
            extras[customId] = value;
        }
    }

    return {
        ...extras,
        path: shortcuts?.path ?? DEFAULT_FOOTER_SHORTCUTS.path,
        branch: shortcuts?.branch ?? DEFAULT_FOOTER_SHORTCUTS.branch,
        provider: shortcuts?.provider ?? DEFAULT_FOOTER_SHORTCUTS.provider,
        model: shortcuts?.model ?? DEFAULT_FOOTER_SHORTCUTS.model,
        thinking: shortcuts?.thinking ?? DEFAULT_FOOTER_SHORTCUTS.thinking,
        context: shortcuts?.context ?? DEFAULT_FOOTER_SHORTCUTS.context,
    };
}

function buildFooterConfig(settings: FooterSettings): FooterConfig {
    return {
        separator: settings.separator ?? DEFAULT_FOOTER_CONFIG.separator,
        thinkingStyle: settings.thinkingStyle ?? DEFAULT_FOOTER_CONFIG.thinkingStyle,
        showGitAheadBehind: settings.showGitAheadBehind ?? DEFAULT_FOOTER_CONFIG.showGitAheadBehind,
        interactiveMouse: settings.interactiveMouse ?? DEFAULT_FOOTER_CONFIG.interactiveMouse,
        shortcuts: buildFooterShortcuts(settings.shortcuts),
        layout: {
            left: cloneSlotIds(settings.layout?.left ?? DEFAULT_FOOTER_CONFIG.layout.left),
            right: cloneSlotIds(settings.layout?.right ?? DEFAULT_FOOTER_CONFIG.layout.right),
            hidden: cloneSlotIds(settings.layout?.hidden ?? DEFAULT_FOOTER_CONFIG.layout.hidden),
        },
    };
}

function buildDefaultFooterLayout(): FooterLayout {
    return {
        left: cloneSlotIds(DEFAULT_FOOTER_CONFIG.layout.left),
        right: cloneSlotIds(DEFAULT_FOOTER_CONFIG.layout.right),
        hidden: cloneSlotIds(DEFAULT_FOOTER_CONFIG.layout.hidden),
    };
}

function getFooterLayoutError(layout: FooterLayout): string | undefined {
    const sharedSlotId = findSharedVisibleSlotId(layout.left, layout.right, layout.hidden);
    if (sharedSlotId === undefined) return undefined;
    return `footer layout cannot place "${sharedSlotId}" on both left and right.`;
}

function mergeFooterSettings(current: FooterSettings, next: FooterSettings): FooterSettings {
    const merged: FooterSettings = { ...current, ...next };
    if (current.shortcuts !== undefined || next.shortcuts !== undefined) {
        merged.shortcuts = { ...current.shortcuts, ...next.shortcuts };
    }

    if (current.layout === undefined && next.layout === undefined) {
        return merged;
    }

    merged.layout = { ...current.layout, ...next.layout };
    return merged;
}

export function resolveFooterConfig(
    settingsSources: readonly FooterSettingsSource[],
): LoadedFooterConfig {
    let mergedSettings: FooterSettings = {};
    const errors: string[] = [];

    for (const source of settingsSources) {
        try {
            const settings = source.settings;
            if (!isParsedFooterConfig(settings)) {
                const schemaErrors = [...Value.Errors(FooterConfigSchema, settings)];
                const messages = schemaErrors
                    .slice(0, 5)
                    .map((error) => `${formatSchemaPath(error.instancePath)} ${error.message}`);
                let suffix = "";
                if (schemaErrors.length > messages.length) {
                    suffix = `; and ${schemaErrors.length - messages.length} more`;
                }

                errors.push(`${source.label} is invalid: ${messages.join("; ")}${suffix}`);
                continue;
            }

            const parsed = buildParsedFooterSettings(settings, source.label);
            mergedSettings = mergeFooterSettings(mergedSettings, parsed.settings);
            errors.push(...parsed.errors);
        } catch (error: unknown) {
            let message: string;
            if (error instanceof Error) {
                message = error.message;
            } else {
                message = String(error);
            }

            errors.push(message);
        }
    }

    const config = buildFooterConfig(mergedSettings);
    const layoutError = getFooterLayoutError(config.layout);
    if (layoutError !== undefined) {
        return {
            config: {
                separator: config.separator,
                thinkingStyle: config.thinkingStyle,
                showGitAheadBehind: config.showGitAheadBehind,
                interactiveMouse: config.interactiveMouse,
                shortcuts: { ...config.shortcuts },
                layout: buildDefaultFooterLayout(),
            },
            errors: [...errors, layoutError],
        };
    }

    return { config, errors };
}

export function loadFooterSettings(cwd: string, projectTrusted: boolean): LoadedFooterConfig {
    const settings = loadPiExtensionSettings(
        footerSettingsDefinition,
        { cwd, isProjectTrusted: () => projectTrusted },
        {
            bundledSchema: {
                kind: "url",
                url: new URL("../config.schema.json", import.meta.url),
            },
        },
    );
    const settingsSources: FooterSettingsSource[] = [];
    if (settings.globalSettingsLayer !== undefined) {
        settingsSources.push({
            label: settings.globalConfigPath,
            settings: settings.globalSettingsLayer,
        });
    }

    if (settings.projectSettingsLayer !== undefined && settings.projectConfigPath !== undefined) {
        settingsSources.push({
            label: settings.projectConfigPath,
            settings: settings.projectSettingsLayer,
        });
    }

    const loaded = resolveFooterConfig(settingsSources);
    return {
        config: loaded.config,
        errors: [...settings.diagnostics.map((diagnostic) => diagnostic.message), ...loaded.errors],
    };
}
