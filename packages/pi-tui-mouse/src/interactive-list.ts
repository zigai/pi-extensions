import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { hitTest, type HitRect } from "./hit-zones.ts";
import {
    createHoverController,
    type HoverController,
    type HoverControllerOptions,
    type HoverTui,
} from "./hover-controller.ts";
import { applyRowHoverBackground, type HoverStyleTheme } from "./hover-style.ts";

export type InteractiveListRowSpan = {
    readonly itemIndex: number;
    readonly startRow: number;
    readonly height: number;
    readonly maxWidth?: number;
};

export type InteractiveListAdapter<Instance extends object> = {
    getItemCount(instance: Instance): number;
    getSelectedIndex(instance: Instance): number;
    setSelectedIndex(instance: Instance, index: number): void;
    getVisibleRowSpans(instance: Instance): readonly InteractiveListRowSpan[];
    onSelectionChanged?(instance: Instance): void;
    onConfirm?(instance: Instance): void;
    isActive?(instance: Instance): boolean;
    shouldHighlightHover?(instance: Instance, itemIndex: number): boolean;
};

export type InteractiveListMouseOptions = {
    readonly isEnabled: () => boolean;
    readonly getTui: () => HoverTui | undefined;
    readonly getTheme: () => HoverStyleTheme | undefined;
    readonly hoverOnly?: boolean;
    readonly patchKey: symbol;
};

export type InteractiveListMouseHandle = {
    dispose(): void;
};

export type PatchableListPrototype<Instance extends object> = {
    render: (this: Instance, width: number) => readonly string[];
    handleMouse?: (this: Instance, event: TuiMouseEvent) => TuiMouseEventResult | undefined;
    handleInput?: (this: Instance, data: string) => void;
};

type InstanceMouseState = {
    hoverController: HoverController | undefined;
    pressedItemIndex: number | undefined;
};

type ListPolicy<Instance extends object> = {
    readonly adapter: InteractiveListAdapter<Instance>;
    readonly options: InteractiveListMouseOptions;
};

type PatchRecord<Instance extends object> = {
    readonly update: (policy: ListPolicy<Instance>) => void;
    readonly handle: InteractiveListMouseHandle;
};

type MethodKey = "render" | "handleMouse";

function isPatchRecord<Instance extends object>(value: unknown): value is PatchRecord<Instance> {
    if (typeof value !== "object" || value === null) return false;

    return (
        "update" in value &&
        typeof value.update === "function" &&
        "handle" in value &&
        typeof value.handle === "object" &&
        value.handle !== null
    );
}

function findSpanAt(
    spans: readonly InteractiveListRowSpan[],
    column: number,
    row: number,
): InteractiveListRowSpan | undefined {
    for (const span of spans) {
        if (row < span.startRow || row >= span.startRow + span.height) continue;
        if (span.maxWidth !== undefined && (column < 0 || column >= span.maxWidth)) continue;

        return span;
    }

    return undefined;
}

function buildHitZones(spans: readonly InteractiveListRowSpan[], event: TuiMouseEvent): HitRect[] {
    return spans.map((span) => ({
        x: 0,
        y: span.startRow,
        width: span.maxWidth ?? event.width,
        height: span.height,
        id: String(span.itemIndex),
    }));
}

function restoreMethod<Instance extends object>(
    prototype: PatchableListPrototype<Instance>,
    key: MethodKey,
    descriptor: PropertyDescriptor | undefined,
    stillInstalled: boolean,
): void {
    if (!stillInstalled) return;

    if (descriptor === undefined) {
        Reflect.deleteProperty(prototype, key);
        return;
    }

    Reflect.defineProperty(prototype, key, descriptor);
}

function hasHandleInput<Instance extends object>(
    value: Instance,
): value is Instance & { handleInput(data: string): void } {
    return "handleInput" in value && typeof value.handleInput === "function";
}

export function installInteractiveListMouse<Instance extends object>(
    prototype: PatchableListPrototype<Instance>,
    adapter: InteractiveListAdapter<Instance>,
    options: InteractiveListMouseOptions,
): InteractiveListMouseHandle {
    const existing: unknown = Object.getOwnPropertyDescriptor(prototype, options.patchKey)?.value;
    if (isPatchRecord<Instance>(existing)) {
        existing.update({ adapter, options });
        return existing.handle;
    }

    let policy: ListPolicy<Instance> = { adapter, options };
    let disposed = false;
    const states = new WeakMap<Instance, InstanceMouseState>();
    const trackedInstances = new Set<WeakRef<Instance>>();
    const predecessorRender = prototype.render;
    const predecessorHandleMouse = prototype.handleMouse;
    const renderDescriptor = Object.getOwnPropertyDescriptor(prototype, "render");
    const handleMouseDescriptor = Object.getOwnPropertyDescriptor(prototype, "handleMouse");

    const getState = (instance: Instance): InstanceMouseState => {
        const known = states.get(instance);
        if (known !== undefined) return known;

        for (const ref of trackedInstances) {
            if (ref.deref() === undefined) trackedInstances.delete(ref);
        }

        const created: InstanceMouseState = {
            hoverController: undefined,
            pressedItemIndex: undefined,
        };
        states.set(instance, created);
        trackedInstances.add(new WeakRef(instance));

        return created;
    };

    const isHandling = (instance: Instance): boolean => {
        if (disposed) return false;
        if (!policy.options.isEnabled()) return false;

        return policy.adapter.isActive?.(instance) !== false;
    };

    const delegate = (instance: Instance, event: TuiMouseEvent): TuiMouseEventResult | undefined =>
        predecessorHandleMouse?.call(instance, event);

    const ensureHoverController = (state: InstanceMouseState): HoverController => {
        if (state.hoverController !== undefined) return state.hoverController;

        let controllerOptions: HoverControllerOptions = { clearOnWheel: false };
        const tui = policy.options.getTui();
        if (tui !== undefined) controllerOptions = { clearOnWheel: false, tui };

        const created = createHoverController(controllerOptions);
        state.hoverController = created;
        return created;
    };

    const refreshHoverAfterWheel = (
        instance: Instance,
        state: InstanceMouseState,
        event: TuiMouseEvent,
    ): boolean => {
        if (state.hoverController === undefined) return false;

        const zones = buildHitZones(policy.adapter.getVisibleRowSpans(instance), event);
        const result = state.hoverController.handleMove(
            { ...event, type: "move", button: "none" },
            zones,
        );
        return result?.render === true;
    };

    const handleMove = (
        instance: Instance,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined => {
        const state = getState(instance);
        const controller = ensureHoverController(state);
        const zones = buildHitZones(policy.adapter.getVisibleRowSpans(instance), event);
        const moved = controller.handleMove(event, zones);
        if (moved?.handled === true && moved.render === true) return moved;

        if (policy.options.hoverOnly === true) return delegate(instance, event);

        if (hitTest(zones, event.x, event.y) !== undefined) {
            return { handled: true, render: false };
        }

        return delegate(instance, event);
    };

    const handleHoverOnlyEvent = (
        instance: Instance,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined => {
        const state = getState(instance);
        if (event.type === "click") {
            state.hoverController?.clear();
            return delegate(instance, event);
        }

        const result = delegate(instance, event);
        if (event.type !== "wheel") return result;
        if (!refreshHoverAfterWheel(instance, state, event)) return result;

        return { ...result, handled: true, render: true };
    };

    const handleWheel = (
        instance: Instance,
        event: TuiMouseEvent,
        wheelDelta: number,
    ): TuiMouseEventResult => {
        const state = getState(instance);
        const count = policy.adapter.getItemCount(instance);
        if (count === 0) return { handled: true, render: false };

        let delta = 1;
        if (wheelDelta < 0) delta = -1;

        const currentIndex = policy.adapter.getSelectedIndex(instance);
        const nextIndex = Math.max(0, Math.min(count - 1, currentIndex + delta));
        const selectionChanged = nextIndex !== currentIndex;
        if (selectionChanged) {
            policy.adapter.setSelectedIndex(instance, nextIndex);
            policy.adapter.onSelectionChanged?.(instance);
        }

        const hoverChanged = refreshHoverAfterWheel(instance, state, event);
        return { handled: true, render: selectionChanged || hoverChanged };
    };

    const handlePress = (
        instance: Instance,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined => {
        const state = getState(instance);
        const span = findSpanAt(policy.adapter.getVisibleRowSpans(instance), event.x, event.y);
        if (span === undefined) {
            state.pressedItemIndex = undefined;
            return delegate(instance, event);
        }

        state.pressedItemIndex = span.itemIndex;
        return { handled: true, focus: true, render: false };
    };

    const confirmViaInput = (instance: Instance): void => {
        if (hasHandleInput(instance)) instance.handleInput("\r");
    };

    const handleClick = (
        instance: Instance,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined => {
        const state = getState(instance);
        const span = findSpanAt(policy.adapter.getVisibleRowSpans(instance), event.x, event.y);
        const targetIndex = state.pressedItemIndex ?? span?.itemIndex;

        state.pressedItemIndex = undefined;

        if (targetIndex === undefined) return delegate(instance, event);
        if (targetIndex < 0 || targetIndex >= policy.adapter.getItemCount(instance)) {
            return { handled: true, render: false };
        }

        state.hoverController?.clear();
        policy.adapter.setSelectedIndex(instance, targetIndex);
        policy.adapter.onSelectionChanged?.(instance);

        if (policy.adapter.onConfirm === undefined) {
            confirmViaInput(instance);
        } else {
            policy.adapter.onConfirm(instance);
        }

        return { handled: true, render: true };
    };

    const patchedRender = function (this: Instance, width: number): readonly string[] {
        const lines = predecessorRender.call(this, width);
        if (!isHandling(this)) return lines;

        const hoveredId = states.get(this)?.hoverController?.hoveredId;
        if (hoveredId === undefined) return lines;

        const hoveredIndex = Number.parseInt(hoveredId, 10);
        const { adapter: currentAdapter } = policy;
        let highlight = hoveredIndex !== currentAdapter.getSelectedIndex(this);
        if (currentAdapter.shouldHighlightHover !== undefined) {
            highlight = currentAdapter.shouldHighlightHover(this, hoveredIndex);
        }

        if (!highlight) return lines;

        const theme = policy.options.getTheme();
        let output: string[] | undefined;
        for (const span of currentAdapter.getVisibleRowSpans(this)) {
            if (span.itemIndex !== hoveredIndex) continue;

            const end = Math.min(span.startRow + span.height, lines.length);
            for (let row = Math.max(span.startRow, 0); row < end; row += 1) {
                output ??= [...lines];
                output[row] = applyRowHoverBackground(
                    lines[row] ?? "",
                    width,
                    theme,
                    span.maxWidth,
                );
            }
        }

        return output ?? lines;
    };

    const clearPressedItem = (instance: Instance): void => {
        const state = states.get(instance);
        if (state !== undefined) state.pressedItemIndex = undefined;
    };

    const patchedHandleMouse = function (
        this: Instance,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined {
        if (!isHandling(this)) {
            clearPressedItem(this);
            return delegate(this, event);
        }

        if (event.type === "move") return handleMove(this, event);
        if (policy.options.hoverOnly === true) {
            clearPressedItem(this);
            return handleHoverOnlyEvent(this, event);
        }

        if (event.type === "wheel" && event.wheelDelta !== undefined && event.wheelDelta !== 0) {
            return handleWheel(this, event, event.wheelDelta);
        }

        if (event.type === "press" && event.button === "left") return handlePress(this, event);
        if (event.type === "click" && event.button === "left") return handleClick(this, event);
        if (event.type === "press" || event.type === "click") clearPressedItem(this);

        return delegate(this, event);
    };

    const handle: InteractiveListMouseHandle = {
        dispose(): void {
            if (disposed) return;

            disposed = true;

            for (const ref of trackedInstances) {
                const instance = ref.deref();
                if (instance === undefined) continue;

                states.get(instance)?.hoverController?.dispose();
                states.delete(instance);
            }

            trackedInstances.clear();
            restoreMethod(
                prototype,
                "render",
                renderDescriptor,
                prototype.render === patchedRender,
            );

            restoreMethod(
                prototype,
                "handleMouse",
                handleMouseDescriptor,
                prototype.handleMouse === patchedHandleMouse,
            );

            const current: unknown = Object.getOwnPropertyDescriptor(
                prototype,
                options.patchKey,
            )?.value;
            if (isPatchRecord(current) && current.handle === handle) {
                Reflect.deleteProperty(prototype, options.patchKey);
            }
        },
    };

    const record: PatchRecord<Instance> = {
        update(nextPolicy): void {
            if (!disposed) policy = nextPolicy;
        },
        handle,
    };

    prototype.render = patchedRender;
    prototype.handleMouse = patchedHandleMouse;
    Reflect.defineProperty(prototype, options.patchKey, {
        configurable: true,
        value: record,
    });

    return handle;
}
