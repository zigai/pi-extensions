import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
    activateChromeItem,
    isShortcutId,
    type ChromeItemTriggerSource,
    type PopoverAnchor,
} from "@zigai/pi-tui-mouse";

import { FOOTER_CUSTOM_SLOT_ID_PATTERN, type FooterSlotId } from "./footer-model.ts";
import {
    createFooterPickerController,
    isInteractiveFooterSlot,
    type InteractiveFooterSlot,
} from "./footer-pickers.ts";
import { getFooterSlotAction } from "./footer-slot-api.ts";
import {
    installLiveFooter,
    patchFooterReset,
    rememberFooterForTransition,
    type LiveFooterHandle,
} from "./footer-transition.ts";
import {
    DEFAULT_FOOTER_CONFIG,
    loadFooterSettings,
    type FooterShortcutSettings,
    type LoadedFooterConfig,
} from "./settings.ts";
import { installFooterShrinkPaddingPatch } from "./tui-footer-shrink-padding.ts";
import { createLiveFooterContext } from "./footer-session-status.ts";

const reportedConfigErrors = new Set<string>();
const CUSTOM_SLOT_ID_REGEX = new RegExp(FOOTER_CUSTOM_SLOT_ID_PATTERN);

const FOOTER_SHORTCUT_DESCRIPTIONS = {
    path: "Open footer path actions menu",
    branch: "Open footer git branch picker",
    provider: "Open footer provider picker",
    model: "Open footer model picker",
    thinking: "Open footer thinking level picker",
    context: "Open footer context usage menu",
} satisfies Record<InteractiveFooterSlot, string>;

function reportConfigErrors(ctx: ExtensionContext, loaded: LoadedFooterConfig): void {
    for (const error of loaded.errors) {
        if (reportedConfigErrors.has(error)) {
            continue;
        }

        reportedConfigErrors.add(error);
        ctx.ui.notify(`[pi-footer] ${error}`, "error");
    }
}

function loadAndReportFooterSettings(ctx: ExtensionContext): LoadedFooterConfig {
    const loaded = loadFooterSettings(ctx.cwd, ctx.isProjectTrusted());
    reportConfigErrors(ctx, loaded);
    return loaded;
}

function parseShortcutSlotId(key: string): FooterSlotId | undefined {
    if (
        key === "path" ||
        key === "branch" ||
        key === "provider" ||
        key === "model" ||
        key === "thinking" ||
        key === "context"
    ) {
        return key;
    }

    if (!CUSTOM_SLOT_ID_REGEX.test(key)) return undefined;

    const separator = key.indexOf(".");
    return `${key.slice(0, separator)}.${key.slice(separator + 1)}`;
}

export function registerFooterPickerShortcuts(
    pi: Pick<ExtensionAPI, "registerShortcut">,
    shortcuts: FooterShortcutSettings,
    onTrigger: (slot: FooterSlotId, ctx: ExtensionContext) => void,
): void {
    for (const [rawSlot, key] of Object.entries(shortcuts)) {
        if (key === null || key === undefined || !isShortcutId(key)) continue;

        const slot = parseShortcutSlotId(rawSlot);
        if (slot === undefined) continue;

        let description: string;
        if (isInteractiveFooterSlot(slot)) {
            description = FOOTER_SHORTCUT_DESCRIPTIONS[slot];
        } else {
            description = getFooterSlotAction(slot)?.description ?? `Open footer slot ${slot}`;
        }

        pi.registerShortcut(key, {
            description,
            handler(ctx) {
                onTrigger(slot, ctx);
            },
        });
    }
}

export default function uiEnhancements(
    pi: Pick<
        ExtensionAPI,
        | "on"
        | "registerShortcut"
        | "getThinkingLevel"
        | "setThinkingLevel"
        | "setModel"
        | "getAllTools"
    >,
) {
    patchFooterReset();

    let shrinkPaddingHandle = installFooterShrinkPaddingPatch();
    const getThinkingLevel = () => pi.getThinkingLevel();
    let activeFooterConfig = DEFAULT_FOOTER_CONFIG;
    let activeFooterHandle: LiveFooterHandle | undefined;
    let customOverlayOpen = false;

    const activateCustomSlot = async (
        slot: FooterSlotId,
        source: ChromeItemTriggerSource,
        anchor: PopoverAnchor,
        ctx: ExtensionContext,
        requestRender: () => void,
    ): Promise<void> => {
        if (customOverlayOpen || !ctx.hasUI) return;

        const action = getFooterSlotAction(slot);
        if (action === undefined) return;

        customOverlayOpen = true;

        try {
            await activateChromeItem(action, { source, anchor, ctx });
            requestRender();
        } finally {
            customOverlayOpen = false;
        }
    };

    const initialShortcuts = loadFooterSettings(process.cwd(), false).config.shortcuts;

    registerFooterPickerShortcuts(pi, initialShortcuts, (slot, ctx) => {
        if (activeFooterHandle !== undefined) {
            activeFooterHandle.openSlotFromKeyboard(slot);
            return;
        }

        if (!ctx.hasUI) return;

        if (isInteractiveFooterSlot(slot)) {
            const fallbackPickers = createFooterPickerController(ctx, pi, () => {});
            void fallbackPickers.openSlotPicker(slot, { col: 1, row: 23 });
            return;
        }

        void activateCustomSlot(slot, "shortcut", { col: 1, row: 23 }, ctx, () => {});
    });

    const installFooter = (ctx: ExtensionContext) => {
        const loaded = loadAndReportFooterSettings(ctx);
        activeFooterConfig = loaded.config;

        let currentRequestRender = () => {};
        const pickers = createFooterPickerController(ctx, pi, () => {
            currentRequestRender();
        });
        let triggerSource: ChromeItemTriggerSource = "click";
        const handle = installLiveFooter(
            createLiveFooterContext(ctx, pi),
            getThinkingLevel,
            activeFooterConfig,
            (slot, anchor, onAfterBranchSwitch, requestRender) => {
                currentRequestRender = requestRender;

                const source = triggerSource;
                triggerSource = "click";

                if (isInteractiveFooterSlot(slot)) {
                    void pickers.openSlotPicker(slot, anchor, onAfterBranchSwitch);
                    return;
                }

                void activateCustomSlot(slot, source, anchor, ctx, requestRender);
            },
        );

        activeFooterHandle = {
            openSlotFromKeyboard(slot: FooterSlotId): void {
                triggerSource = "shortcut";
                try {
                    handle.openSlotFromKeyboard(slot);
                } finally {
                    triggerSource = "click";
                }
            },
        };
    };

    pi.on("session_start", async (_event, ctx) => {
        shrinkPaddingHandle ??= installFooterShrinkPaddingPatch();
        installFooter(ctx);
    });

    pi.on("session_shutdown", async (event, ctx) => {
        activeFooterHandle = undefined;
        rememberFooterForTransition(
            createLiveFooterContext(ctx, pi),
            event.reason,
            getThinkingLevel(),
            activeFooterConfig,
        );

        shrinkPaddingHandle?.dispose();
        shrinkPaddingHandle = undefined;
    });
}
