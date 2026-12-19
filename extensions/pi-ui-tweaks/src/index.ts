import type {
    ExtensionAPI,
    ExtensionContext,
    SessionShutdownEvent,
    SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
    registerExtensionDiagnostics,
    reportExtensionDiagnostic,
} from "@zigai/pi-extension-internals";

import { installAutocompletePositionPatch } from "./autocomplete-position.ts";
import { installAutocompleteScrollInfoPatch } from "./autocomplete-scroll-info.ts";
import { installAnchorInputToBottomPatch } from "./anchor-input-to-bottom.ts";
import { installBashExecSpacingEditor } from "./bash-exec-spacing.ts";
import { installClearCopiedSelectionPatch } from "./clear-copied-selection.ts";
import { installNeutralBorderColorPatch } from "./border-color.ts";
import { installCompactStartupBootstrap, installCompactStartupPatch } from "./compact-startup.ts";
import { installIdenticalSkillWarningsPatch } from "./identical-skill-warnings.ts";
import { installInputBorderPatch } from "./input-border.ts";
import { installInputPromptPrefixPatch } from "./input-prompt-prefix.ts";
import { installInteractiveMenuListsPatch } from "./interactive-menu-lists.ts";
import { installInteractiveMenuSelectorsPatch } from "./interactive-menu-selectors.ts";
import { installModelSelectorPeakPatch } from "./model-selector-peak.ts";
import { installModelSelectorPinsPatch } from "./model-selector-pins.ts";
import { installModelSelectorHintPatch } from "./model-selector-hint.ts";
import { installModelSelectorProviderBadgePatch } from "./model-selector-provider-badge.ts";
import { installModelStatusPatch } from "./model-status.ts";
import { installMainScreenSynchronizedOutputPatch } from "./main-screen-synchronized-output.ts";
import { installMultiplexerAllMotionMousePatch } from "./multiplexer-all-motion-mouse.ts";
import { installPasteCollapseEditor, installPasteCollapsePatch } from "./paste-collapse.ts";
import { installPreserveCompactionHistoryPatch } from "./preserve-compaction-history.ts";
import {
    installSelectedOptionPrefixSelectListPatch,
    installSelectedOptionPrefixThemePatch,
} from "./selected-option-prefix.ts";
import {
    loadUiTweaksSettings,
    type LoadedUiTweaksConfig,
    type UiTweaksConfig,
} from "./settings.ts";
import { installSlashCommandSourcePatch } from "./slash-command-source.ts";
import { installTerminalHyperlinkRefresh } from "./terminal-hyperlinks.ts";

type UiTweaksHandle = {
    update(config: UiTweaksConfig): void;
    dispose(): void;
};

export type UiTweaksLifecycleContext = Pick<
    ExtensionContext,
    "cwd" | "hasUI" | "isProjectTrusted"
> & {
    readonly ui: Pick<
        ExtensionContext["ui"],
        "getEditorComponent" | "notify" | "setEditorComponent" | "setWidget"
    > & {
        readonly theme?: ExtensionContext["ui"]["theme"];
    };
};

export type UiTweaksLifecycleEvent = SessionStartEvent | SessionShutdownEvent;

export type UiTweaksExtensionApi = {
    onSessionStart(
        handler: (
            event: UiTweaksLifecycleEvent,
            ctx: UiTweaksLifecycleContext,
        ) => void | Promise<void>,
    ): void;

    onSessionShutdown(
        handler: (
            event: UiTweaksLifecycleEvent,
            ctx: UiTweaksLifecycleContext,
        ) => void | Promise<void>,
    ): void;
};

function reportConfigErrors(
    ctx: UiTweaksLifecycleContext,
    loaded: LoadedUiTweaksConfig,
    reportedConfigErrors: Set<string>,
): void {
    for (const error of loaded.errors) {
        if (reportedConfigErrors.has(error)) continue;
        reportedConfigErrors.add(error);

        reportExtensionDiagnostic(`[pi-ui-tweaks] ${error}`, "error", ctx);
    }
}

async function installUiTweaks(
    ctx: UiTweaksLifecycleContext,
    config: UiTweaksConfig,
): Promise<UiTweaksHandle[]> {
    const installed: UiTweaksHandle[] = [];
    const collect = (handle: UiTweaksHandle): void => {
        installed.push(handle);
    };
    let liveTui: TUI | undefined;
    const menuMouseDeps = {
        getTui: () => liveTui,
        getTheme: () => ctx.ui.theme,
    };

    try {
        if (config.mainScreenSynchronizedOutput) {
            collect(installMainScreenSynchronizedOutputPatch(config));
        }

        if (config.fullscreenMultiplexerAllMotionMouse) {
            collect(installMultiplexerAllMotionMousePatch(ctx, config));
        }

        if (config.autocompleteAboveInput || config.restoreContentAfterAutocompleteClose) {
            collect(installAutocompletePositionPatch(config));
        }

        if (config.hideAutocompleteScrollInfo) {
            collect(installAutocompleteScrollInfoPatch(config));
        }

        if (config.anchorInputToBottom) {
            collect(installAnchorInputToBottomPatch(config));
        }

        if (config.clearSelectionAfterCopy) {
            collect(installClearCopiedSelectionPatch(config));
        }

        if (config.bashExecPromptSpacing) {
            collect(installBashExecSpacingEditor(ctx, config));
        }

        if (config.dimInputBorder) {
            collect(installInputBorderPatch(config));
        }

        collect(installInputPromptPrefixPatch(config));

        if (config.hideModelProviderHint) {
            collect(installModelSelectorHintPatch(config));
        }

        if (config.pinnedModels.length > 0 || config.compactModelSelector) {
            collect(installModelSelectorPinsPatch(config, () => ctx.ui.theme));
        }

        if (config.offPeakRules.length > 0) {
            collect(installModelSelectorPeakPatch(config, () => ctx.ui.theme));
        }

        if (config.hideModelChangeStatus) {
            collect(installModelStatusPatch(config));
        }

        if (ctx.hasUI) {
            if (config.hideIdenticalSkillWarnings) {
                collect(installIdenticalSkillWarningsPatch(config));
            }

            if (config.compactStartup) {
                collect(installCompactStartupPatch(config));
            }
        }

        if (config.pasteCollapseEnabled) {
            collect(installPasteCollapsePatch(config));
            collect(installPasteCollapseEditor(ctx, config));
        }

        if (config.preserveCompactionHistory) {
            collect(installPreserveCompactionHistoryPatch(config));
        }

        collect(installSelectedOptionPrefixSelectListPatch(config));

        if (config.hideSlashCommandSourceTags) {
            collect(installSlashCommandSourcePatch(config));
        }

        const asyncPatches: Array<Promise<void>> = [];
        if (config.interactiveMenuMouse) {
            if (ctx.hasUI) {
                ctx.ui.setWidget("pi-ui-tweaks-menu-mouse-tui", (instance) => {
                    liveTui = instance;

                    return { render: () => [], invalidate: () => {} };
                });
                ctx.ui.setWidget("pi-ui-tweaks-menu-mouse-tui", undefined);
            }

            collect(installInteractiveMenuListsPatch(config, menuMouseDeps));
            asyncPatches.push(
                installInteractiveMenuSelectorsPatch(config, menuMouseDeps).then(collect),
            );
        }

        if (config.neutralBorderColor) {
            asyncPatches.push(installNeutralBorderColorPatch(config).then(collect));
        }

        if (config.highlightSelectedModelProvider) {
            asyncPatches.push(
                installModelSelectorProviderBadgePatch(config, undefined, () => ctx.ui.theme).then(
                    collect,
                ),
            );
        }

        asyncPatches.push(installSelectedOptionPrefixThemePatch(config).then(collect));

        const results = await Promise.allSettled(asyncPatches);
        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
        }

        if (config.refreshTmuxHyperlinks) {
            const hyperlinks = installTerminalHyperlinkRefresh(ctx, config.refreshTmuxHyperlinks);

            collect({
                update: (next) => hyperlinks.update(next.refreshTmuxHyperlinks),
                dispose: () => hyperlinks.dispose(),
            });
        }

        return installed;
    } catch (cause) {
        for (const handle of installed.reverse()) handle.dispose();

        throw cause;
    }
}

export function registerUiTweaksLifecycle(
    pi: UiTweaksExtensionApi,
    readSettings = loadUiTweaksSettings,
): void {
    const reportedConfigErrors = new Set<string>();
    let handles: UiTweaksHandle[] = [];
    let generation = 0;
    let inFlight: Promise<void> = Promise.resolve();
    const reset = (): void => {
        generation += 1;

        for (const handle of handles.reverse()) handle.dispose();
        handles = [];
        reportedConfigErrors.clear();
    };

    pi.onSessionStart(async (_event, ctx) => {
        reset();

        const current = generation;

        inFlight = inFlight
            .catch(() => {})
            .then(async () => {
                if (current !== generation) return;

                const loaded = readSettings(ctx.cwd, ctx.isProjectTrusted());
                reportConfigErrors(ctx, loaded, reportedConfigErrors);

                const installed = await installUiTweaks(ctx, loaded.config);
                if (current !== generation) {
                    for (const handle of installed.reverse()) handle.dispose();

                    return;
                }

                handles = installed;
            });

        return inFlight;
    });
    pi.onSessionShutdown(async () => {
        reset();
        await inFlight;
    });
}

export default function uiTweaksExtension(pi: ExtensionAPI): void {
    const startup = installCompactStartupBootstrap(loadUiTweaksSettings);

    pi.on("session_shutdown", () => startup.dispose());
    registerUiTweaksLifecycle(
        {
            onSessionStart(handler): void {
                pi.on("session_start", handler);
            },
            onSessionShutdown(handler): void {
                pi.on("session_shutdown", handler);
            },
        },
        startup.readSettings,
    );

    registerExtensionDiagnostics(pi);
}
