import { installLinkedMethodPatch } from "@zigai/pi-extension-internals";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
    Loader,
    sliceByColumn,
    visibleWidth,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
    createHoverController,
    hitTest,
    type HitRect,
    type HoverController,
    type HoverTui,
    type PopoverAnchor,
} from "@zigai/pi-tui-mouse";

import { getRightMessageMinGap, renderRightMessage } from "./right-message.ts";
import {
    getStatusBarSnapshot,
    subscribeStatusBarUpdates,
    type StatusBarSnapshot,
} from "./status-bar-api.ts";

const LOADER_TIME_PATCH_CONTROLLER_KEY = Symbol.for(
    "zigai.pi-status-bar.loader-time-patch-controller",
);
const LOADER_TIME_PATCH_VERSION = 8;
const MIN_VISIBLE_RIGHT_MESSAGE_WIDTH = 4;
const STATIC_LOADER_REFRESH_INTERVAL_MS = 1_000;

export type ActiveSegmentClickHandler = (segmentId: string, anchor: PopoverAnchor) => void;

type LoaderMethod = (this: Loader) => void;
type LoaderRenderMethod = (this: Loader, width: number) => string[];
type LoaderMouseMethod = (this: Loader, event: TuiMouseEvent) => TuiMouseEventResult | undefined;

type LoaderPrototype = {
    start: LoaderMethod;
    stop: LoaderMethod;
    updateDisplay: LoaderMethod;
    render: LoaderRenderMethod;
    handleMouse?: LoaderMouseMethod;
};

type LoaderPatchController = {
    readonly version: number;
    acquire(): () => void;
};

type PatchState = typeof globalThis & {
    [LOADER_TIME_PATCH_CONTROLLER_KEY]?: LoaderPatchController;
};

type LoaderDisplay = {
    readonly leftText: string;
    readonly messageColorFn: (text: string) => string;
    readonly startedAt: number;
    readonly runTimer?: LoaderTimer;
};

type LoaderTimer = {
    startedAt: number;
    accumulatedPausedMs: number;
    resetVersion: number;
    pausedAt?: number;
};

type LoaderElapsed = {
    readonly elapsedMs: number;
    readonly startedAt: number;
};

type LoaderOwner = {
    readonly frames: readonly string[];
    readonly currentFrame: number;
    readonly renderIndicatorVerbatim: boolean;
    readonly spinnerColorFn: (text: string) => string;
    readonly message: string;
    readonly messageColorFn: (text: string) => string;
    readonly setText: (text: string) => void;
    readonly updateDisplay: () => void;
    readonly paddingX: number;
};

type LoaderBoundary = Loader | LoaderOwner;
type LoaderPrototypeBoundary = Loader | LoaderPrototype;

function isLoaderOwner(value: unknown): value is LoaderOwner {
    if (typeof value !== "object" || value === null) return false;
    if (!("frames" in value) || !Array.isArray(value.frames)) return false;

    for (const frame of value.frames) {
        if (typeof frame !== "string") return false;
    }

    return (
        "currentFrame" in value &&
        typeof value.currentFrame === "number" &&
        "renderIndicatorVerbatim" in value &&
        typeof value.renderIndicatorVerbatim === "boolean" &&
        "spinnerColorFn" in value &&
        typeof value.spinnerColorFn === "function" &&
        "message" in value &&
        typeof value.message === "string" &&
        "messageColorFn" in value &&
        typeof value.messageColorFn === "function" &&
        "setText" in value &&
        typeof value.setText === "function" &&
        "updateDisplay" in value &&
        typeof value.updateDisplay === "function" &&
        "paddingX" in value &&
        typeof value.paddingX === "number" &&
        Number.isFinite(value.paddingX) &&
        value.paddingX >= 0
    );
}

function parseLoaderOwner(value: LoaderBoundary): LoaderOwner | undefined {
    if (!isLoaderOwner(value)) return undefined;
    return value;
}

function isLoaderPrototype(value: unknown): value is LoaderPrototype {
    return (
        typeof value === "object" &&
        value !== null &&
        "start" in value &&
        typeof value.start === "function" &&
        "stop" in value &&
        typeof value.stop === "function" &&
        "updateDisplay" in value &&
        typeof value.updateDisplay === "function" &&
        "render" in value &&
        typeof value.render === "function"
    );
}

function parseLoaderPrototype(value: LoaderPrototypeBoundary): LoaderPrototype | undefined {
    if (!isLoaderPrototype(value)) return undefined;
    return value;
}

function getPatchState(): PatchState {
    return globalThis;
}

const loaderTimers = new WeakMap<object, LoaderTimer>();
let runTimer: LoaderTimer | undefined;
const loaderDisplays = new WeakMap<object, LoaderDisplay>();
const loaderHitZones = new WeakMap<object, HitRect[]>();
const loaderHoverControllers = new WeakMap<object, HoverController>();
const loaderLastScreenY = new WeakMap<object, number>();

let activeSegmentInteractive = false;
let activeSegmentClickHandler: ActiveSegmentClickHandler | undefined;
const activeLoaderRefs = new Set<WeakRef<Loader>>();
const activeLoaderRefMap = new WeakMap<Loader, WeakRef<Loader>>();

export function setStatusBarActiveSegmentInteraction(
    interactive: boolean,
    onSegmentClick: ActiveSegmentClickHandler | undefined,
): void {
    activeSegmentInteractive = interactive;
    activeSegmentClickHandler = onSegmentClick;
}

export function getActiveLoaderSegmentAnchor(segmentId: string): PopoverAnchor | undefined {
    for (const ref of activeLoaderRefs) {
        const loader = ref.deref();
        if (loader === undefined) continue;

        const zones = loaderHitZones.get(loader);
        const match = zones?.find((zone) => zone.id === segmentId);
        if (match === undefined) continue;

        const row = loaderLastScreenY.get(loader) ?? 20;
        return { col: match.x, row, width: match.width };
    }

    return undefined;
}

const loaderWithHoverTuiSchema = Type.Object({
    ui: Type.Object({
        requestRender: Type.Function([], Type.Void()),
        addInputListener: Type.Optional(
            Type.Function([Type.Unknown()], Type.Function([], Type.Void())),
        ),
    }),
});

function getLoaderHoverTui(loader: Loader): HoverTui | undefined {
    const candidate: unknown = loader;
    if (!Value.Check(loaderWithHoverTuiSchema, candidate)) return undefined;

    return candidate.ui;
}

function getOrCreateLoaderHover(loader: Loader): HoverController {
    let controller = loaderHoverControllers.get(loader);
    if (controller === undefined) {
        controller = createHoverController({
            tui: getLoaderHoverTui(loader),
            clearOnWheel: false,
        });
        loaderHoverControllers.set(loader, controller);
    }

    return controller;
}

function disposeLoaderHover(loader: Loader): void {
    loaderHoverControllers.get(loader)?.dispose();
    loaderHoverControllers.delete(loader);
    loaderHitZones.delete(loader);
    loaderLastScreenY.delete(loader);
}

let activeLoaderRefreshInterval: ReturnType<typeof setInterval> | undefined;

function clearActiveLoaderRefreshInterval(): void {
    if (activeLoaderRefreshInterval === undefined) return;

    clearInterval(activeLoaderRefreshInterval);
    activeLoaderRefreshInterval = undefined;
}

const activeLoaderRegistry = new FinalizationRegistry<WeakRef<Loader>>((ref) => {
    activeLoaderRefs.delete(ref);

    if (activeLoaderRefs.size === 0) clearActiveLoaderRefreshInterval();
});

function addActiveLoader(loader: Loader): void {
    if (activeLoaderRefMap.has(loader)) return;

    const ref = new WeakRef(loader);
    activeLoaderRefMap.set(loader, ref);
    activeLoaderRefs.add(ref);
    activeLoaderRegistry.register(loader, ref, ref);
}

function removeActiveLoader(loader: Loader): void {
    const ref = activeLoaderRefMap.get(loader);
    if (ref === undefined) return;

    activeLoaderRefMap.delete(loader);
    activeLoaderRefs.delete(ref);
    activeLoaderRegistry.unregister(ref);
}

function hasActiveLoader(loader: Loader): boolean {
    return activeLoaderRefMap.has(loader);
}

function collectAndClearActiveLoaders(): Loader[] {
    const live: Loader[] = [];
    for (const ref of activeLoaderRefs) {
        activeLoaderRegistry.unregister(ref);

        const loader = ref.deref();
        if (loader !== undefined) {
            activeLoaderRefMap.delete(loader);
            live.push(loader);
        }
    }

    activeLoaderRefs.clear();

    return live;
}

function getLoaderTimer(loader: Loader, now: number): LoaderTimer {
    let timer = loaderTimers.get(loader);
    if (timer === undefined) {
        timer = {
            startedAt: now,
            accumulatedPausedMs: 0,
            resetVersion: getStatusBarSnapshot().active.timerResetVersion,
        };
        loaderTimers.set(loader, timer);
    }

    return timer;
}

function updateTimer(
    timer: LoaderTimer,
    active: StatusBarSnapshot["active"],
    now: number,
): LoaderElapsed {
    if (timer.resetVersion !== active.timerResetVersion) {
        timer.startedAt = now;
        timer.accumulatedPausedMs = 0;
        delete timer.pausedAt;
        timer.resetVersion = active.timerResetVersion;
    }

    if (active.timerPaused) {
        timer.pausedAt ??= now;
    } else if (timer.pausedAt !== undefined) {
        timer.accumulatedPausedMs += Math.max(0, now - timer.pausedAt);
        delete timer.pausedAt;
    }

    const effectiveNow = timer.pausedAt ?? now;
    return {
        elapsedMs: Math.max(0, effectiveNow - timer.startedAt - timer.accumulatedPausedMs),
        startedAt: timer.startedAt + timer.accumulatedPausedMs,
    };
}

function getElapsedMs(loader: Loader, now: number): LoaderElapsed {
    if ("kind" in loader && loader.kind === "working" && runTimer !== undefined) {
        return updateTimer(runTimer, getStatusBarSnapshot().active, now);
    }

    return updateTimer(getLoaderTimer(loader, now), getStatusBarSnapshot().active, now);
}

function formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainingSeconds}s`;
}

function applyStatusBarDisplay(loader: Loader): void {
    const internals = parseLoaderOwner(loader);
    if (internals === undefined) return;

    const snapshot = getStatusBarSnapshot();
    const frames = snapshot.active.spinnerFrames ?? internals.frames;
    const frame = frames[internals.currentFrame % Math.max(1, frames.length)] ?? "";
    let renderedFrame = internals.spinnerColorFn(frame);
    if (internals.renderIndicatorVerbatim) renderedFrame = frame;

    let indicator = "";
    if (frame.length > 0) indicator = `${renderedFrame} `;

    const now = Date.now();
    const elapsed = getElapsedMs(loader, now);
    const baseMessage = snapshot.active.text ?? internals.message;
    let message = baseMessage;
    if (snapshot.active.timerVisible) {
        message = `${baseMessage} (${formatElapsed(Math.floor(elapsed.elapsedMs / 1000))})`;
    }

    const leftText = `${indicator}${internals.messageColorFn(message)}`;
    let displayedRunTimer: LoaderTimer | undefined;
    if ("kind" in loader && loader.kind === "working") displayedRunTimer = runTimer;

    loaderDisplays.set(loader, {
        leftText,
        messageColorFn: internals.messageColorFn,
        startedAt: elapsed.startedAt,
        runTimer: displayedRunTimer,
    });

    internals.setText(leftText);
}

function renderDisplay(
    loader: Loader,
    display: LoaderDisplay,
    width: number,
    predecessor: LoaderRenderMethod,
): string[] {
    if (width <= 0) return predecessor.call(loader, width);

    const internals = parseLoaderOwner(loader);
    if (internals === undefined) return predecessor.call(loader, width);

    let paddingX = Math.floor(internals.paddingX);
    paddingX = Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2)));

    const contentWidth = Math.max(1, width - paddingX * 2);

    // Indicators can contain multiline dashboards (for example pi-subagents).
    // Let Text render and wrap those rows, then compose only the final working
    // row. Embedded newlines in one returned row break TUI layout and diffing.
    const lines = predecessor.call(loader, width);
    const leftText = (display.leftText.split(/\r\n|\r|\n/u).at(-1) ?? "").replaceAll("\t", "   ");
    const leftWidth = visibleWidth(leftText);
    const minGap = getRightMessageMinGap();
    const availableRightWidth = contentWidth - leftWidth - minGap;
    if (availableRightWidth < MIN_VISIBLE_RIGHT_MESSAGE_WIDTH) {
        loaderHitZones.set(loader, []);
        return lines;
    }

    const hoveredId = loaderHoverControllers.get(loader)?.hoveredId;
    const right = renderRightMessage(
        Math.max(0, Date.now() - display.startedAt),
        availableRightWidth,
        display.messageColorFn,
        hoveredId,
    );
    if (right === undefined) {
        loaderHitZones.set(loader, []);
        return lines;
    }

    const gapWidth = Math.max(minGap, contentWidth - leftWidth - right.width);
    const left = sliceByColumn(lines.at(-1) ?? "", 0, paddingX + leftWidth);
    const rightStartX = paddingX + leftWidth + gapWidth;
    const hitRow = Math.max(0, lines.length - 1);
    const nextZones: HitRect[] = [];

    if (activeSegmentInteractive && right.segments !== undefined) {
        for (const span of right.segments) {
            if (!span.interactive) continue;

            nextZones.push({
                id: span.id,
                x: rightStartX + span.offset,
                y: hitRow,
                width: span.width,
                height: 1,
            });
        }
    }

    loaderHitZones.set(loader, nextZones);

    const lineWithPadding = `${left}${" ".repeat(gapWidth)}${right.text}`;
    return [
        ...lines.slice(0, -1),
        `${lineWithPadding}${" ".repeat(Math.max(0, width - visibleWidth(lineWithPadding)))}`,
    ];
}

function requestLoaderUpdate(loader: Loader): void {
    parseLoaderOwner(loader)?.updateDisplay();
}

function requestActiveLoaderRenders(): void {
    if (runTimer !== undefined) {
        updateTimer(runTimer, getStatusBarSnapshot().active, Date.now());
    }

    for (const ref of activeLoaderRefs) {
        const loader = ref.deref();
        if (loader === undefined) {
            activeLoaderRefs.delete(ref);
            continue;
        }

        requestLoaderUpdate(loader);
    }

    if (activeLoaderRefs.size === 0) {
        clearActiveLoaderRefreshInterval();
    }
}

export function setStatusBarRunTimer(startedAt: number | undefined): void {
    if (startedAt === undefined) {
        runTimer = undefined;
    } else {
        runTimer = {
            startedAt,
            accumulatedPausedMs: 0,
            resetVersion: getStatusBarSnapshot().active.timerResetVersion,
        };
    }

    requestActiveLoaderRenders();
}

function updateActiveLoaderRefreshInterval(): void {
    if (activeLoaderRefs.size === 0) {
        clearActiveLoaderRefreshInterval();
        return;
    }

    if (activeLoaderRefreshInterval !== undefined) return;

    activeLoaderRefreshInterval = setInterval(
        requestActiveLoaderRenders,
        STATIC_LOADER_REFRESH_INTERVAL_MS,
    );
    activeLoaderRefreshInterval.unref();
}

export function installLoaderPatch(): () => void {
    const state = getPatchState();
    const existingController = state[LOADER_TIME_PATCH_CONTROLLER_KEY];
    if (existingController?.version === LOADER_TIME_PATCH_VERSION) {
        return existingController.acquire();
    }

    const prototype = parseLoaderPrototype(Loader.prototype);
    if (prototype === undefined) return () => {};

    let active = false;
    let leaseCount = 0;
    let unsubscribeStatusBarUpdates: (() => void) | undefined;

    const startPatch = installLinkedMethodPatch(
        prototype,
        "start",
        (predecessor) =>
            function patchedStart(this: Loader): void {
                if (!active) {
                    predecessor.call(this);
                    return;
                }

                const existingTimer = loaderTimers.get(this);
                const startedAt = Date.now();

                predecessor.call(this);
                addActiveLoader(this);
                loaderTimers.set(
                    this,
                    existingTimer ?? {
                        startedAt,
                        accumulatedPausedMs: 0,
                        resetVersion: getStatusBarSnapshot().active.timerResetVersion,
                    },
                );

                updateActiveLoaderRefreshInterval();
                requestLoaderUpdate(this);
            },
    );
    const stopPatch = installLinkedMethodPatch(
        prototype,
        "stop",
        (predecessor) =>
            function patchedStop(this: Loader): void {
                try {
                    predecessor.call(this);
                } finally {
                    removeActiveLoader(this);
                    loaderTimers.delete(this);
                    loaderDisplays.delete(this);
                    disposeLoaderHover(this);
                    updateActiveLoaderRefreshInterval();
                }
            },
    );
    const updatePatch = installLinkedMethodPatch(
        prototype,
        "updateDisplay",
        (predecessor) =>
            function patchedUpdateDisplay(this: Loader): void {
                predecessor.call(this);

                if (active && hasActiveLoader(this)) applyStatusBarDisplay(this);
            },
    );
    const renderPatch = installLinkedMethodPatch(
        prototype,
        "render",
        (predecessor) =>
            function patchedRender(this: Loader, width: number): string[] {
                if (!active) return predecessor.call(this, width);

                let display = loaderDisplays.get(this);
                if (
                    runTimer !== undefined &&
                    "kind" in this &&
                    this.kind === "working" &&
                    display?.runTimer !== runTimer
                ) {
                    applyStatusBarDisplay(this);
                    display = loaderDisplays.get(this);
                }

                if (display === undefined) return predecessor.call(this, width);
                return renderDisplay(this, display, width, predecessor);
            },
    );

    const previousHandleMouse = prototype.handleMouse;
    const patchedHandleMouse: LoaderMouseMethod = function patchedLoaderHandleMouse(
        this: Loader,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined {
        if (!active || !activeSegmentInteractive) {
            return previousHandleMouse?.call(this, event);
        }

        const zones = loaderHitZones.get(this);
        if (zones === undefined || zones.length === 0) {
            return previousHandleMouse?.call(this, event);
        }

        loaderLastScreenY.set(this, event.screenY);

        if (event.type === "move") {
            return getOrCreateLoaderHover(this).handleMove(event, zones);
        }

        if (event.type === "click" && event.button === "left") {
            const hit = hitTest(zones, event.x, event.y);
            if (hit === undefined) return previousHandleMouse?.call(this, event);

            loaderHoverControllers.get(this)?.clear();
            activeSegmentClickHandler?.(hit.id, {
                col: event.screenX - event.x + hit.x,
                row: event.screenY,
                width: hit.width,
            });

            return { handled: true, render: true };
        }

        return previousHandleMouse?.call(this, event);
    };

    prototype.handleMouse = patchedHandleMouse;

    const controller: LoaderPatchController = {
        version: LOADER_TIME_PATCH_VERSION,
        acquire(): () => void {
            leaseCount += 1;

            if (!active) {
                active = true;
                unsubscribeStatusBarUpdates ??= subscribeStatusBarUpdates(
                    requestActiveLoaderRenders,
                );
            }

            let released = false;
            return () => {
                if (released) return;

                released = true;
                leaseCount = Math.max(0, leaseCount - 1);
                if (leaseCount > 0 || !active) return;

                active = false;
                unsubscribeStatusBarUpdates?.();
                unsubscribeStatusBarUpdates = undefined;
                clearActiveLoaderRefreshInterval();

                const loaders = collectAndClearActiveLoaders();
                for (const loader of loaders) {
                    loaderTimers.delete(loader);
                    loaderDisplays.delete(loader);
                    disposeLoaderHover(loader);
                }

                if (prototype.handleMouse === patchedHandleMouse) {
                    if (previousHandleMouse === undefined) {
                        delete prototype.handleMouse;
                    } else {
                        prototype.handleMouse = previousHandleMouse;
                    }
                }

                renderPatch.dispose();
                updatePatch.dispose();
                stopPatch.dispose();
                startPatch.dispose();

                for (const loader of loaders) requestLoaderUpdate(loader);

                if (state[LOADER_TIME_PATCH_CONTROLLER_KEY] === controller) {
                    delete state[LOADER_TIME_PATCH_CONTROLLER_KEY];
                }
            };
        },
    };

    state[LOADER_TIME_PATCH_CONTROLLER_KEY] = controller;
    return controller.acquire();
}
