import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveModelRole, type PresetSelection } from "./preset-selection.ts";

interface PresetSelectionHostOptions {
    readonly isDisposed: () => boolean;
    readonly recordDiagnostics: (...messages: readonly string[]) => void;
}

export class PresetSelectionController {
    private readonly pi: Pick<
        ExtensionAPI,
        "events" | "setModel" | "setThinkingLevel" | "getThinkingLevel"
    >;
    private readonly ctx: Pick<
        ExtensionContext,
        "model" | "modelRegistry" | "sessionManager" | "abort"
    >;
    private readonly isDisposed: () => boolean;
    private readonly recordDiagnostics: (...messages: readonly string[]) => void;
    private readonly presetSelection = new AsyncLocalStorage<boolean>();
    private presetValue: PresetSelection | undefined;
    private appliedPreset: string | undefined;
    private manualModel = false;
    private manualSelectionRevision = 0;
    private manualSelection:
        | {
              model: ExtensionContext["model"];
              thinkingLevel: ReturnType<ExtensionAPI["getThinkingLevel"]>;
          }
        | undefined;
    private modeContextInitialized = false;
    private promptStarted = false;

    constructor(
        pi: Pick<ExtensionAPI, "events" | "setModel" | "setThinkingLevel" | "getThinkingLevel">,
        ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager" | "abort">,
        options: PresetSelectionHostOptions,
    ) {
        this.pi = pi;
        this.ctx = ctx;
        this.isDisposed = options.isDisposed;
        this.recordDiagnostics = options.recordDiagnostics;
    }

    get preset(): PresetSelection | undefined {
        return this.presetValue;
    }

    get isManualModel(): boolean {
        return this.manualModel;
    }

    setPreset(preset: PresetSelection | undefined): void {
        this.presetValue = preset;
    }

    resetSelection(): void {
        this.manualModel = false;
        this.appliedPreset = undefined;
    }

    notePromptStarted(): void {
        this.promptStarted = true;
    }

    noteModeActiveContext(): void {
        if (this.presetSelection.getStore() !== true) {
            if (!this.modeContextInitialized && !this.promptStarted) {
                this.manualModel = false;
            } else {
                this.noteModelSelection();
            }
        }
        this.modeContextInitialized = true;
    }

    getModelRole(role: string): ReturnType<typeof resolveModelRole> {
        if (this.presetValue === undefined)
            return { status: "missing", reason: "No preset is selected." };
        return resolveModelRole(this.presetValue.profile, role);
    }

    noteModelSelection(): void {
        if (this.isDisposed() || this.presetSelection.getStore() === true) return;
        this.manualModel = true;
        this.manualSelectionRevision += 1;
        this.manualSelection = {
            model: this.ctx.model,
            thinkingLevel: this.pi.getThinkingLevel(),
        };
    }

    async applyPreset(): Promise<void> {
        if (this.isDisposed() || this.manualModel || this.presetValue === undefined) return;
        const preset = this.presetValue;
        const signature = JSON.stringify([
            preset.name,
            preset.profile.modelMode,
            preset.profile.modelRoles,
        ]);
        if (signature === this.appliedPreset) return;
        const revision = this.manualSelectionRevision;
        // Pi uses source "set" for both user and extension selections. Async context
        // tags only our operation, including the mode owner's accepted promise and
        // the SDK's awaited authentication and model_select listener chain.
        await this.presetSelection.run(true, async () => {
            try {
                if (preset.profile.modelMode !== undefined) {
                    let operation: Promise<void> | undefined;
                    const accept = (value: Promise<void>): void => {
                        operation = value;
                    };
                    this.pi.events.emit("pi-model-modes:select", {
                        version: 1,
                        sessionId: this.ctx.sessionManager.getSessionId(),
                        mode: preset.profile.modelMode,
                        accept,
                    });
                    if (operation === undefined) {
                        throw new Error("Required model mode owner is unavailable.");
                    }
                    await operation;
                } else if (preset.profile.modelRoles?.main !== undefined) {
                    const role = resolveModelRole(preset.profile, "main");
                    if (role.status !== "resolved") {
                        throw new Error("Required main model role is invalid.");
                    }
                    const model = this.ctx.modelRegistry.find(
                        role.model.provider,
                        role.model.modelId,
                    );
                    if (model === undefined) {
                        throw new Error("Required main model is unavailable.");
                    }
                    if (this.isDisposed()) return;
                    if (!(await this.pi.setModel(model))) {
                        throw new Error("Required main model has no credentials.");
                    }
                    if (this.isDisposed() || revision !== this.manualSelectionRevision) return;
                    if (role.model.thinkingLevel !== undefined)
                        this.pi.setThinkingLevel(role.model.thinkingLevel);
                }
                if (this.isDisposed()) return;
                if (revision === this.manualSelectionRevision) this.appliedPreset = signature;
            } catch {
                if (this.isDisposed() || revision !== this.manualSelectionRevision) return;
                const message = `Preset ${preset.name} model selection failed.`;
                this.recordDiagnostics(message);
                this.ctx.abort();
                throw new Error(message);
            } finally {
                if (revision !== this.manualSelectionRevision) await this.restoreManualSelection();
            }
        });
    }

    private async restoreManualSelection(): Promise<void> {
        // A model switch cannot be cancelled after checkAuth starts. If it commits
        // late, restore the newest manual snapshot; a user can also supersede this
        // restoration while its own authentication is pending.
        while (!this.isDisposed()) {
            const revision = this.manualSelectionRevision;
            const selection = this.manualSelection;
            if (selection === undefined) return;
            if (
                selection.model !== undefined &&
                (selection.model.provider !== this.ctx.model?.provider ||
                    selection.model.id !== this.ctx.model?.id)
            ) {
                if (!(await this.pi.setModel(selection.model))) {
                    throw new Error("Manual model selection could not be restored.");
                }
            }
            if (this.isDisposed()) return;
            if (revision !== this.manualSelectionRevision) continue;
            this.pi.setThinkingLevel(selection.thinkingLevel);
            return;
        }
    }
}
