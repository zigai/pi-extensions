import { reportExtensionDiagnostic } from "@zigai/pi-extension-internals";
import {
    loadPiExtensionSettings,
    updatePiExtensionSettings,
    type LoadedPiExtensionSettings,
} from "@zigai/pi-extension-settings/pi";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { definePrevalidatedExtensionSettings } from "@zigai/pi-extension-settings/runtime";
import {
    MAX_VISIBLE_LINES_SETTINGS_KEY,
    MIN_VISIBLE_LINES,
    PREVIEW_FULL_HEIGHT_SETTINGS_KEY,
    PREVIEW_SETTINGS_KEY,
    SETTINGS_KEY,
    type SettingsObject,
    extensionSettingsInput,
} from "./settings-input.ts";
import prevalidatedSettings from "./settings.prevalidated.ts";
import { DEFAULT_MODE, type TreeTimestampMode } from "./timestamps.ts";

export * from "./settings-input.ts";

export const treeSettingsDefinition = definePrevalidatedExtensionSettings(
    extensionSettingsInput,
    prevalidatedSettings,
);

export default treeSettingsDefinition;

type SettingsReadContext = {
    cwd: string;
    projectTrusted: boolean;
};

export type TreeSettingsContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;

function isProjectTrusted(ctx: TreeSettingsContext): boolean {
    return ctx.isProjectTrusted();
}

export function isTreeTimestampMode(value: unknown): value is TreeTimestampMode {
    return value === "off" || value === "relative" || value === "absolute";
}

function warnSettingsWriteFailed(cause: unknown): void {
    let suffix = "";
    if (cause instanceof Error && cause.message.length > 0) {
        suffix = `: ${cause.message}`;
    }

    reportExtensionDiagnostic(`[pi-tree] settings update was not saved${suffix}`, "warning");
}

class TreeSettingsStore {
    private generation = 0;
    private readContext: SettingsReadContext | undefined;
    private cachedSettings:
        | LoadedPiExtensionSettings<typeof extensionSettingsInput.schema>
        | undefined;
    private cachedMode: TreeTimestampMode | null = null;
    private cachedPreviewEnabled: boolean | null = null;
    private cachedMaxVisibleLines: number | null | undefined;
    private cachedPreviewFullHeight: boolean | undefined;
    private previewWriteSeq = 0;
    private modeWriteSeq = 0;
    private readonly pendingWrites = new Set<Promise<void>>();

    setContext(ctx: TreeSettingsContext): void {
        this.generation += 1;
        this.readContext = {
            cwd: ctx.cwd,
            projectTrusted: isProjectTrusted(ctx),
        };
        this.clearReadCaches();
    }

    load(): LoadedPiExtensionSettings<typeof extensionSettingsInput.schema> {
        const context = this.readContext ?? { cwd: process.cwd(), projectTrusted: false };

        this.cachedSettings ??= loadPiExtensionSettings(
            treeSettingsDefinition,
            {
                cwd: context.cwd,
                isProjectTrusted: () => context.projectTrusted,
            },
            {
                bundledSchema: {
                    kind: "url",
                    url: new URL("../config.schema.json", import.meta.url),
                },
            },
        );

        return this.cachedSettings;
    }

    getMode(): TreeTimestampMode {
        if (this.cachedMode !== null) return this.cachedMode;

        const settings = this.readMergedSettingsObject();
        this.cachedMode = settings[SETTINGS_KEY] ?? DEFAULT_MODE;
        return this.cachedMode;
    }

    getPreviewEnabled(): boolean {
        if (this.cachedPreviewEnabled !== null) return this.cachedPreviewEnabled;

        const settings = this.readMergedSettingsObject();
        this.cachedPreviewEnabled = settings[PREVIEW_SETTINGS_KEY] ?? false;
        return this.cachedPreviewEnabled;
    }

    getMaxVisibleLines(): number | null {
        if (this.cachedMaxVisibleLines !== undefined) return this.cachedMaxVisibleLines;

        const settings = this.readMergedSettingsObject();
        const configured = settings[MAX_VISIBLE_LINES_SETTINGS_KEY];
        this.cachedMaxVisibleLines = null;
        if (configured !== undefined && Number.isFinite(configured)) {
            this.cachedMaxVisibleLines = Math.max(MIN_VISIBLE_LINES, Math.floor(configured));
        }

        return this.cachedMaxVisibleLines;
    }

    getPreviewFullHeight(): boolean {
        if (this.cachedPreviewFullHeight !== undefined) return this.cachedPreviewFullHeight;

        const settings = this.readMergedSettingsObject();
        this.cachedPreviewFullHeight = settings[PREVIEW_FULL_HEIGHT_SETTINGS_KEY] ?? true;
        return this.cachedPreviewFullHeight;
    }

    persistPreviewEnabled(enabled: boolean): void {
        const current = this.generation;
        const previous = this.getPreviewEnabled();
        const sequence = ++this.previewWriteSeq;
        this.cachedPreviewEnabled = enabled;

        const write = this.updateSettingsObject((settings) => {
            settings[PREVIEW_SETTINGS_KEY] = enabled;
        }).catch((cause: unknown) => {
            if (current === this.generation) {
                if (sequence === this.previewWriteSeq) this.cachedPreviewEnabled = previous;
                warnSettingsWriteFailed(cause);
            }
        });

        this.trackWrite(write);
    }

    persistMode(mode: TreeTimestampMode): void {
        const current = this.generation;
        const previous = this.getMode();
        const sequence = ++this.modeWriteSeq;
        this.cachedMode = mode;

        const write = this.updateSettingsObject((settings) => {
            settings[SETTINGS_KEY] = mode;
        }).catch((cause: unknown) => {
            if (current === this.generation) {
                if (sequence === this.modeWriteSeq) this.cachedMode = previous;
                warnSettingsWriteFailed(cause);
            }
        });

        this.trackWrite(write);
    }

    async flushWrites(): Promise<void> {
        await Promise.allSettled(this.pendingWrites);
    }

    private clearReadCaches(): void {
        this.cachedSettings = undefined;
        this.cachedMode = null;
        this.cachedPreviewEnabled = null;
        this.cachedMaxVisibleLines = undefined;
        this.cachedPreviewFullHeight = undefined;
    }

    private readMergedSettingsObject(): SettingsObject {
        const settings = this.load().settings;
        return {
            [SETTINGS_KEY]: settings[SETTINGS_KEY],
            [PREVIEW_SETTINGS_KEY]: settings[PREVIEW_SETTINGS_KEY],
            [MAX_VISIBLE_LINES_SETTINGS_KEY]: settings[MAX_VISIBLE_LINES_SETTINGS_KEY],
            [PREVIEW_FULL_HEIGHT_SETTINGS_KEY]: settings[PREVIEW_FULL_HEIGHT_SETTINGS_KEY],
        };
    }

    private async updateSettingsObject(update: (settings: SettingsObject) => void): Promise<void> {
        const context = this.readContext ?? { cwd: process.cwd(), projectTrusted: false };
        this.load();

        const result = await updatePiExtensionSettings(
            treeSettingsDefinition,
            { cwd: context.cwd, isProjectTrusted: () => context.projectTrusted },
            {
                scope: "global",
                update: (settings) => {
                    update(settings);
                    return settings;
                },
            },
        );
        switch (result.status) {
            case "updated":
            case "unchanged":
                return;
            case "blocked":
            case "conflict":
            case "failed":
            case "invalid-existing":
            case "invalid-update":
                throw new Error(result.message);
        }
    }

    private trackWrite(write: Promise<void>): void {
        this.pendingWrites.add(write);
        void write.then(
            () => this.pendingWrites.delete(write),
            () => this.pendingWrites.delete(write),
        );
    }
}

const settingsStore = new TreeSettingsStore();

export function setSettingsContext(ctx: TreeSettingsContext): void {
    settingsStore.setContext(ctx);
}

export function loadTreeSettings(): LoadedPiExtensionSettings<
    typeof extensionSettingsInput.schema
> {
    return settingsStore.load();
}

export function getPersistedMode(): TreeTimestampMode {
    return settingsStore.getMode();
}

export function getPersistedPreviewEnabled(): boolean {
    return settingsStore.getPreviewEnabled();
}

export function getPersistedMaxVisibleLines(): number | null {
    return settingsStore.getMaxVisibleLines();
}

export function getPersistedPreviewFullHeight(): boolean {
    return settingsStore.getPreviewFullHeight();
}

export async function flushSettingsWrites(): Promise<void> {
    return settingsStore.flushWrites();
}

export function persistPreviewEnabled(enabled: boolean): void {
    settingsStore.persistPreviewEnabled(enabled);
}

export function persistMode(mode: TreeTimestampMode): void {
    settingsStore.persistMode(mode);
}
