import {
    ModelRuntime,
    ModelSelectorComponent,
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

import { isThinkingLevel } from "./thinking-levels.ts";
import type { ModeController } from "./mode-controller.ts";
import {
    CUSTOM_MODE_NAME,
    isDefaultModeName,
    getModeThinkingLevels,
    modeSpec,
    normalizeModeNameInput,
    orderedModeNames,
    type ModeSpec,
} from "./modes.ts";
import {
    setShowThinkingLevelStatus,
    setUseThinkingBorderColors,
    shouldShowThinkingLevelStatus,
    shouldUseThinkingBorderColors,
} from "./settings.ts";

const MODE_UI_CONFIGURE = "Configure modes…";
const MODE_UI_ADD = "Add mode…";
const MODE_UI_MOVE_FIRST = "Move to first / use on startup";
const MODE_UI_THINKING_COLORS_ON = "Thinking border colors: on";
const MODE_UI_THINKING_COLORS_OFF = "Thinking border colors: off";
const MODE_UI_THINKING_STATUS_ON = "Thinking level status: on";
const MODE_UI_THINKING_STATUS_OFF = "Thinking level status: off";
const MODE_UI_BACK = "Back";
const THINKING_UNSET_LABEL = "(don't change)";

function modeLabels(names: readonly string[], configured: boolean): Map<string, string> {
    const labels = new Map<string, string>();
    for (const [index, name] of names.entries()) {
        let label = name;

        if (configured && index === 0) {
            label = `${name} (startup)`;
            while (names.includes(label)) label += " (startup)";
        }

        labels.set(label, name);
    }

    return labels;
}

function isReservedModeName(name: string): boolean {
    return (
        name === CUSTOM_MODE_NAME ||
        name === "__proto__" ||
        name === "constructor" ||
        name === "prototype" ||
        name === MODE_UI_CONFIGURE ||
        name === MODE_UI_ADD ||
        name === MODE_UI_BACK
    );
}

function validateModeNameOrError(
    name: string,
    existing: Record<string, ModeSpec>,
    options?: { allowExisting?: boolean },
): string | null {
    if (name.length === 0) return "Mode name cannot be empty";
    if (/\s/.test(name)) return "Mode name cannot contain whitespace";
    if (isReservedModeName(name)) return `Mode name "${name}" is reserved`;

    if (options?.allowExisting !== true && modeSpec(existing, name) !== undefined) {
        return `Mode "${name}" already exists`;
    }

    return null;
}

const MODE_SELECTOR_SHORTCUTS = ["ctrl+shift+m"] as const;

type ShortcutRegistrar = Pick<ExtensionAPI, "registerShortcut">;
type ShortcutHandler = Parameters<ExtensionAPI["registerShortcut"]>[1]["handler"];

export function registerModeSelectorShortcuts(
    pi: ShortcutRegistrar,
    handler: ShortcutHandler,
): void {
    for (const shortcut of MODE_SELECTOR_SHORTCUTS) {
        pi.registerShortcut(shortcut, {
            description: "Select prompt mode",
            handler,
        });
    }
}

function readModelRuntime(registry: ExtensionContext["modelRegistry"]): ModelRuntime | undefined {
    const descriptor = Object.getOwnPropertyDescriptor(registry, "runtime");
    const candidate: unknown = descriptor?.value;
    if (candidate instanceof ModelRuntime) return candidate;
    return undefined;
}

function errorMessage(cause: unknown): string {
    if (cause instanceof Error) return cause.message;
    return String(cause);
}

export class ModePicker {
    private readonly controller: ModeController;

    constructor(controller: ModeController) {
        this.controller = controller;
    }

    async select(ctx: ExtensionContext): Promise<void> {
        if (!ctx.hasUI) return;

        for (;;) {
            await this.controller.ensure(ctx);

            const names = orderedModeNames(this.controller.modes.modes);
            const labels = modeLabels(names, this.controller.modes.hasConfiguredModes !== false);
            const choice = await ctx.ui.select(`Mode (current: ${this.controller.currentMode})`, [
                ...labels.keys(),
                MODE_UI_CONFIGURE,
            ]);
            if (choice === undefined || choice.length === 0) return;

            if (choice === MODE_UI_CONFIGURE) {
                await this.configure(ctx);
                continue;
            }

            await this.handleChoice(ctx, labels.get(choice) ?? choice);

            return;
        }
    }

    private async handleChoice(ctx: ExtensionContext, choice: string): Promise<void> {
        if (this.controller.currentMode === CUSTOM_MODE_NAME && choice !== CUSTOM_MODE_NAME) {
            const action = await ctx.ui.select(`Mode "${choice}"`, ["use", "store"]);
            if (action === undefined || action.length === 0) return;

            if (action === "store") {
                await this.controller.storeSelection(
                    ctx,
                    choice,
                    this.controller.getOverlaySelection(),
                );
                await this.controller.applyMode(ctx, choice);
                ctx.ui.notify(`Stored ${CUSTOM_MODE_NAME} into "${choice}"`, "info");
                return;
            }
        }

        await this.controller.applyMode(ctx, choice);
    }

    private async configure(ctx: ExtensionContext): Promise<void> {
        for (;;) {
            await this.controller.ensure(ctx);
            const settingsContext = this.controller.getSettingsContext(ctx);
            const colorsEnabled = this.controller.thinkingBorderColorsEnabled;
            const statusEnabled = this.controller.thinkingLevelStatusEnabled;
            let thinkingColorsChoice = MODE_UI_THINKING_COLORS_OFF;
            if (colorsEnabled) thinkingColorsChoice = MODE_UI_THINKING_COLORS_ON;

            let thinkingStatusChoice = MODE_UI_THINKING_STATUS_OFF;
            if (statusEnabled) thinkingStatusChoice = MODE_UI_THINKING_STATUS_ON;

            const labels = modeLabels(
                orderedModeNames(this.controller.modes.modes),
                this.controller.modes.hasConfiguredModes !== false,
            );
            const choice = await ctx.ui.select("Configure modes", [
                ...labels.keys(),
                MODE_UI_ADD,
                thinkingColorsChoice,
                thinkingStatusChoice,
                MODE_UI_BACK,
            ]);
            if (choice === undefined || choice.length === 0 || choice === MODE_UI_BACK) return;

            if (choice === MODE_UI_ADD) {
                const created = await this.add(ctx);
                if (created !== undefined) await this.edit(ctx, created);
                continue;
            }

            if (choice === MODE_UI_THINKING_COLORS_ON || choice === MODE_UI_THINKING_COLORS_OFF) {
                const next = !colorsEnabled;
                try {
                    await setUseThinkingBorderColors(settingsContext, next);
                } catch (cause: unknown) {
                    ctx.ui.notify(
                        `Thinking border colors were not saved: ${errorMessage(cause)}`,
                        "error",
                    );
                    continue;
                }

                this.controller.setUseThinkingBorderColors(
                    shouldUseThinkingBorderColors(settingsContext),
                );
                this.controller.requestRender();

                let stateLabel = "disabled";
                if (next) stateLabel = "enabled";
                ctx.ui.notify(`Thinking border colors ${stateLabel}`, "info");
                continue;
            }

            if (choice === MODE_UI_THINKING_STATUS_ON || choice === MODE_UI_THINKING_STATUS_OFF) {
                const next = !statusEnabled;
                try {
                    await setShowThinkingLevelStatus(settingsContext, next);
                } catch (cause: unknown) {
                    ctx.ui.notify(
                        `Thinking level status was not saved: ${errorMessage(cause)}`,
                        "error",
                    );
                    continue;
                }

                this.controller.setShowThinkingLevelStatus(
                    shouldShowThinkingLevelStatus(settingsContext),
                );

                let stateLabel = "disabled";
                if (next) stateLabel = "enabled";
                ctx.ui.notify(`Thinking level status ${stateLabel}`, "info");
                continue;
            }

            await this.edit(ctx, labels.get(choice) ?? choice);
        }
    }

    private async add(ctx: ExtensionContext): Promise<string | undefined> {
        await this.controller.ensure(ctx);

        for (;;) {
            const raw = await ctx.ui.input("New mode name", "e.g. docs, review, planning");
            if (raw === undefined) return undefined;

            const name = normalizeModeNameInput(raw);
            const error = validateModeNameOrError(name, this.controller.modes.modes);
            if (error !== null) {
                ctx.ui.notify(error, "warning");
                continue;
            }

            await this.controller.addMode(ctx, name);
            ctx.ui.notify(`Added mode "${name}"`, "info");

            return name;
        }
    }

    private async rename(ctx: ExtensionContext, oldName: string): Promise<string | undefined> {
        if (isDefaultModeName(oldName)) {
            ctx.ui.notify(`Cannot rename default mode "${oldName}"`, "warning");
            return oldName;
        }

        await this.controller.ensure(ctx);

        for (;;) {
            const raw = await ctx.ui.input(`Rename mode "${oldName}"`, oldName);
            if (raw === undefined) return undefined;

            const newName = normalizeModeNameInput(raw);
            if (newName.length === 0 || newName === oldName) return oldName;

            const error = validateModeNameOrError(newName, this.controller.modes.modes);
            if (error !== null) {
                ctx.ui.notify(error, "warning");
                continue;
            }

            await this.controller.renameMode(ctx, oldName, newName);
            ctx.ui.notify(`Renamed "${oldName}" → "${newName}"`, "info");

            return newName;
        }
    }

    private async edit(ctx: ExtensionContext, initialName: string): Promise<void> {
        let name = initialName;

        for (;;) {
            await this.controller.ensure(ctx);

            const spec = modeSpec(this.controller.modes.modes, name);
            if (spec === undefined) return;

            let modelLabel = "(no model)";
            if (spec.provider !== undefined && spec.modelId !== undefined) {
                modelLabel = `${spec.provider}/${spec.modelId}`;
            }

            const actions = ["Change name", "Change model", "Change thinking level"];
            if (orderedModeNames(this.controller.modes.modes)[0] !== name) {
                actions.push(MODE_UI_MOVE_FIRST);
            }

            if (!isDefaultModeName(name)) actions.push("Delete mode");
            actions.push(MODE_UI_BACK);

            const action = await ctx.ui.select(
                `Edit mode "${name}"  model: ${modelLabel}  thinking: ${spec.thinkingLevel ?? THINKING_UNSET_LABEL}`,
                actions,
            );
            if (action === undefined || action.length === 0 || action === MODE_UI_BACK) return;

            if (action === MODE_UI_MOVE_FIRST) {
                try {
                    await this.controller.moveModeToFirst(ctx, name);
                    ctx.ui.notify(
                        `Mode "${name}" is first and will be used for fresh sessions.`,
                        "info",
                    );
                } catch (cause: unknown) {
                    ctx.ui.notify(`Mode order was not saved: ${errorMessage(cause)}`, "error");
                }
                continue;
            }

            if (action === "Change name") {
                const renamed = await this.rename(ctx, name);
                if (renamed !== undefined) name = renamed;
                continue;
            }

            if (action === "Change model") {
                const selected = await this.pickModel(ctx, spec);
                if (selected === undefined) continue;
                await this.controller.updateMode(ctx, name, { ...spec, ...selected });
                ctx.ui.notify(`Updated model for "${name}"`, "info");

                if (this.controller.currentMode === name)
                    await this.controller.applyMode(ctx, name);
                continue;
            }

            if (action === "Change thinking level") {
                let model = ctx.model;
                if (spec.provider !== undefined && spec.modelId !== undefined) {
                    model = ctx.modelRegistry.find(spec.provider, spec.modelId) ?? ctx.model;
                }

                const level = await this.pickThinkingLevel(ctx, spec.thinkingLevel, model);
                if (level === undefined) continue;

                const next = { ...spec };
                if (level === null) delete next.thinkingLevel;
                else next.thinkingLevel = level;

                await this.controller.updateMode(ctx, name, next);
                ctx.ui.notify(`Updated thinking level for "${name}"`, "info");

                if (this.controller.currentMode === name)
                    await this.controller.applyMode(ctx, name);
                continue;
            }

            if (action === "Delete mode") {
                if (!(await ctx.ui.confirm("Delete mode", `Delete mode "${name}"?`))) continue;
                await this.controller.deleteMode(ctx, name);
                ctx.ui.notify(`Deleted mode "${name}"`, "info");

                return;
            }
        }
    }

    private async pickThinkingLevel(
        ctx: ExtensionContext,
        current: ThinkingLevel | undefined,
        model: Model<Api> | undefined,
    ): Promise<ThinkingLevel | null | undefined> {
        const supported = getModeThinkingLevels(model);
        let initial: ThinkingLevel = supported[0] ?? "off";
        if (current !== undefined && supported.includes(current)) {
            initial = current;
        }

        const options = [...supported, THINKING_UNSET_LABEL];
        const choice = await ctx.ui.select("Thinking level", [
            initial,
            ...options.filter((value) => value !== initial),
        ]);
        if (choice === undefined || choice.length === 0) return undefined;
        if (choice === THINKING_UNSET_LABEL) return null;
        if (isThinkingLevel(choice)) return choice;
        return undefined;
    }

    private async pickModel(
        ctx: ExtensionContext,
        spec: ModeSpec,
    ): Promise<{ provider: string; modelId: string } | undefined> {
        const runtime = readModelRuntime(ctx.modelRegistry);
        if (runtime === undefined) {
            ctx.ui.notify("Model picker unavailable: Pi model runtime was not found.", "error");
            return undefined;
        }

        let current = ctx.model;
        if (spec.provider !== undefined && spec.modelId !== undefined) {
            current = ctx.modelRegistry.find(spec.provider, spec.modelId) ?? ctx.model;
        }

        return ctx.ui.custom(
            (tui, _theme, _keybindings, done) =>
                new ModelSelectorComponent(
                    tui,
                    current,
                    runtime,
                    [],
                    (model) => {
                        done({ provider: model.provider, modelId: model.id });
                    },
                    () => done(undefined),
                ),
        );
    }
}
