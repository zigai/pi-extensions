import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LAZY_SEARCH_TOOL_NAME } from "./capability-catalog.ts";
import type { Capability } from "./capability.ts";
import type { EffectiveCapability, PolicyPlan } from "./resolve-capability-policy.ts";

interface ToolReconcilerOptions {
    readonly getPlan: () => PolicyPlan;
    readonly onTransition: () => void;
    readonly isDisposed: () => boolean;
    readonly recordDiagnostics: (...messages: readonly string[]) => void;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    return left.size === right.size && [...left].every((value) => right.has(value));
}

export class ToolReconciler {
    private readonly pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;
    private readonly getPlan: () => PolicyPlan;
    private readonly onTransition: () => void;
    private readonly isDisposed: () => boolean;
    private readonly recordDiagnostics: (...messages: readonly string[]) => void;
    private readonly inheritedToolState = new Map<string, boolean>();
    private readonly lazyActivatedTools = new Set<string>();
    private reconcileTail: Promise<void> = Promise.resolve();
    private reconcilePending: Promise<void> | undefined;
    private reconcileDirty = false;

    constructor(
        pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">,
        options: ToolReconcilerOptions,
    ) {
        this.pi = pi;
        this.getPlan = options.getPlan;
        this.onTransition = options.onTransition;
        this.isDisposed = options.isDisposed;
        this.recordDiagnostics = options.recordDiagnostics;
    }

    get lazyActivated(): ReadonlySet<string> {
        return this.lazyActivatedTools;
    }

    hasLazyActivated(name: string): boolean {
        return this.lazyActivatedTools.has(name);
    }

    activateLazy(names: readonly string[]): string[] {
        const added = names.filter((name) => !this.lazyActivatedTools.has(name));
        for (const name of added) {
            this.lazyActivatedTools.add(name);
        }
        return added;
    }

    async settle(): Promise<void> {
        await this.reconcileTail;
        if (this.reconcilePending !== undefined) {
            await this.reconcilePending;
        }
    }

    reconcile(): Promise<void> {
        this.reconcileDirty = true;
        if (this.reconcilePending !== undefined) {
            return this.reconcilePending;
        }
        const operation = this.reconcileTail.then(async () => {
            while (this.reconcileDirty && !this.isDisposed()) {
                this.reconcileDirty = false;
                // Rebuild observed state only after an actual runtime transition.
                // Explicit refresh/discovery paths still always rescan external tools
                // and dynamic facts, even when every declaration is unchanged.
                if (await this.applyToolPlan()) this.onTransition();
            }
        });
        const handled = operation.catch((cause: unknown) => {
            this.recordDiagnostics(
                `Reconciliation failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
        });
        const pending = handled.finally(() => {
            if (this.reconcilePending === pending) {
                this.reconcilePending = undefined;
            }
        });
        this.reconcilePending = pending;
        this.reconcileTail = pending;
        return pending;
    }

    restoreAndClear(): void {
        const available = new Set(this.pi.getAllTools().map((tool) => tool.name));
        const current = new Set(this.pi.getActiveTools());
        const restored = new Set(current);
        for (const [name, active] of this.inheritedToolState) {
            if (name === LAZY_SEARCH_TOOL_NAME || !available.has(name)) {
                continue;
            }
            if (active) {
                restored.add(name);
            } else {
                restored.delete(name);
            }
        }
        if (!sameStringSet(current, restored)) {
            this.pi.setActiveTools([...restored]);
        }
        this.inheritedToolState.clear();
        this.lazyActivatedTools.clear();
    }

    private async applyToolPlan(): Promise<boolean> {
        const current = new Set(this.pi.getActiveTools());
        const desired = new Set(current);
        const toolEntries = this.getPlan().capabilities.filter(
            (entry): entry is EffectiveCapability & { capability: Capability & { kind: "tool" } } =>
                entry.capability.kind === "tool",
        );
        const lazyExists = toolEntries.some((entry) => entry.effectiveState === "lazy");

        for (const entry of toolEntries) {
            const name = entry.capability.name;
            const managed = entry.desiredState !== "inherit" || name === LAZY_SEARCH_TOOL_NAME;
            if (!managed) {
                const inherited = this.inheritedToolState.get(name);
                if (inherited !== undefined) {
                    if (inherited) {
                        desired.add(name);
                    } else {
                        desired.delete(name);
                    }
                    this.inheritedToolState.delete(name);
                }
                continue;
            }
            if (!this.inheritedToolState.has(name)) {
                this.inheritedToolState.set(name, current.has(name));
            }

            if (name === LAZY_SEARCH_TOOL_NAME) {
                if (lazyExists) {
                    desired.add(name);
                } else {
                    desired.delete(name);
                }
                continue;
            }
            if (entry.effectiveState === "active") {
                desired.add(name);
            } else if (entry.effectiveState === "inactive") {
                desired.delete(name);
                this.lazyActivatedTools.delete(name);
            } else if (entry.effectiveState === "lazy") {
                if (this.lazyActivatedTools.has(name)) {
                    desired.add(name);
                } else {
                    desired.delete(name);
                }
            }
        }

        if (!sameStringSet(current, desired)) {
            this.pi.setActiveTools([...desired]);
        }
        const observed = new Set(this.pi.getActiveTools());
        if (!sameStringSet(observed, desired)) {
            this.recordDiagnostics(
                `Active tool drift after reconciliation. Desired: ${[...desired].sort().join(", ")}; observed: ${[...observed].sort().join(", ")}.`,
            );
        }
        return !sameStringSet(current, observed);
    }
}
