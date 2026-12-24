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

type LoaderEntry = {
    timer?: LoaderTimer;
    display?: LoaderDisplay;
    hitZones?: HitRect[];
    hover?: HoverController;
    lastScreenY?: number;
};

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

function formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainingSeconds}s`;
}

function requestLoaderUpdate(loader: Loader): void {
    parseLoaderOwner(loader)?.updateDisplay();
}

class ActiveLoaderRegistry {
    private readonly entries = new WeakMap<object, LoaderEntry>();
    private readonly activeRefs = new Set<WeakRef<Loader>>();
    private readonly activeRefMap = new WeakMap<Loader, WeakRef<Loader>>();
    private runTimer: LoaderTimer | undefined;
    private refreshInterval: ReturnType<typeof setInterval> | undefined;
    private segmentInteractive = false;
    private segmentClickHandler: ActiveSegmentClickHandler | undefined;

    private readonly finalizer = new FinalizationRegistry<WeakRef<Loader>>((ref) => {
        this.activeRefs.delete(ref);

        if (this.activeRefs.size === 0) this.clearRefreshInterval();
    });

    setSegmentInteraction(
        interactive: boolean,
        onSegmentClick: ActiveSegmentClickHandler | undefined,
    ): void {
        this.segmentInteractive = interactive;
        this.segmentClickHandler = onSegmentClick;
    }

    setRunTimer(startedAt: number | undefined): void {
        if (startedAt === undefined) {
            this.runTimer = undefined;
        } else {
            this.runTimer = {
                startedAt,
                accumulatedPausedMs: 0,
                resetVersion: getStatusBarSnapshot().active.timerResetVersion,
            };
        }

        this.requestRenders();
    }

    getSegmentAnchor(segmentId: string): PopoverAnchor | undefined {
        for (const ref of this.activeRefs) {
            const loader = ref.deref();
            if (loader === undefined) continue;

            const entry = this.entries.get(loader);
            const match = entry?.hitZones?.find((zone) => zone.id === segmentId);
            if (match === undefined) continue;

            const row = entry?.lastScreenY ?? 20;
            return { col: match.x, row, width: match.width };
        }

        return undefined;
    }

    getTimer(loader: Loader): LoaderTimer | undefined {
        return this.entries.get(loader)?.timer;
    }

    start(loader: Loader, existingTimer: LoaderTimer | undefined, startedAt: number): void {
        const entry = this.getOrCreateEntry(loader);
        this.addActive(loader);
        entry.timer = existingTimer ?? {
            startedAt,
            accumulatedPausedMs: 0,
            resetVersion: getStatusBarSnapshot().active.timerResetVersion,
        };
        this.updateRefreshInterval();
        requestLoaderUpdate(loader);
    }

    stop(loader: Loader): void {
        this.removeActive(loader);
        this.disposeEntry(loader);
        this.updateRefreshInterval();
    }

    hasActive(loader: Loader): boolean {
        return this.activeRefMap.has(loader);
    }

    clearRefreshInterval(): void {
        if (this.refreshInterval === undefined) return;

        clearInterval(this.refreshInterval);
        this.refreshInterval = undefined;
    }

    collectAndClear(): Loader[] {
        const live: Loader[] = [];
        for (const ref of this.activeRefs) {
            this.finalizer.unregister(ref);

            const loader = ref.deref();
            if (loader !== undefined) {
                this.activeRefMap.delete(loader);
                live.push(loader);
            }
        }

        this.activeRefs.clear();

        for (const loader of live) this.disposeEntry(loader);

        return live;
    }

    applyDisplay(loader: Loader): void {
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
        const elapsed = this.getElapsedMs(loader, now);
        const baseMessage = snapshot.active.text ?? internals.message;
        let message = baseMessage;
        if (snapshot.active.timerVisible) {
            message = `${baseMessage} (${formatElapsed(Math.floor(elapsed.elapsedMs / 1000))})`;
        }

        const leftText = `${indicator}${internals.messageColorFn(message)}`;
        let displayedRunTimer: LoaderTimer | undefined;
        if ("kind" in loader && loader.kind === "working") displayedRunTimer = this.runTimer;

        this.getOrCreateEntry(loader).display = {
            leftText,
            messageColorFn: internals.messageColorFn,
            startedAt: elapsed.startedAt,
            runTimer: displayedRunTimer,
        };

        internals.setText(leftText);
    }

    render(loader: Loader, width: number, predecessor: LoaderRenderMethod): string[] {
        const entry = this.entries.get(loader);
        let display = entry?.display;
        if (
            this.runTimer !== undefined &&
            "kind" in loader &&
            loader.kind === "working" &&
            display?.runTimer !== this.runTimer
        ) {
            this.applyDisplay(loader);
            display = this.entries.get(loader)?.display;
        }

        if (display === undefined) return predecessor.call(loader, width);
        return this.renderDisplay(loader, display, width, predecessor);
    }

    handleMouse(
        loader: Loader,
        event: TuiMouseEvent,
        fallback: LoaderMouseMethod | undefined,
    ): TuiMouseEventResult | undefined {
        if (!this.segmentInteractive) return fallback?.call(loader, event);

        const entry = this.entries.get(loader);
        const zones = entry?.hitZones;
        if (entry === undefined || zones === undefined || zones.length === 0) {
            return fallback?.call(loader, event);
        }

        entry.lastScreenY = event.screenY;

        if (event.type === "move") {
            return this.getOrCreateHover(loader, entry).handleMove(event, zones);
        }

        if (event.type === "click" && event.button === "left") {
            const hit = hitTest(zones, event.x, event.y);
            if (hit === undefined) return fallback?.call(loader, event);

            entry.hover?.clear();
            this.segmentClickHandler?.(hit.id, {
                col: event.screenX - event.x + hit.x,
                row: event.screenY,
                width: hit.width,
            });

            return { handled: true, render: true };
        }

        return fallback?.call(loader, event);
    }

    readonly requestRenders = (): void => {
        if (this.runTimer !== undefined) {
            updateTimer(this.runTimer, getStatusBarSnapshot().active, Date.now());
        }

        for (const ref of this.activeRefs) {
            const loader = ref.deref();
            if (loader === undefined) {
                this.activeRefs.delete(ref);
                continue;
            }

            requestLoaderUpdate(loader);
        }

        if (this.activeRefs.size === 0) this.clearRefreshInterval();
    };

    private getOrCreateEntry(loader: Loader): LoaderEntry {
        let entry = this.entries.get(loader);
        if (entry === undefined) {
            entry = {};
            this.entries.set(loader, entry);
        }

        return entry;
    }

    private disposeEntry(loader: Loader): void {
        this.entries.get(loader)?.hover?.dispose();
        this.entries.delete(loader);
    }

    private getOrCreateHover(loader: Loader, entry: LoaderEntry): HoverController {
        entry.hover ??= createHoverController({
            tui: getLoaderHoverTui(loader),
            clearOnWheel: false,
        });
        return entry.hover;
    }

    private addActive(loader: Loader): void {
        if (this.activeRefMap.has(loader)) return;

        const ref = new WeakRef(loader);
        this.activeRefMap.set(loader, ref);
        this.activeRefs.add(ref);
        this.finalizer.register(loader, ref, ref);
    }

    private removeActive(loader: Loader): void {
        const ref = this.activeRefMap.get(loader);
        if (ref === undefined) return;

        this.activeRefMap.delete(loader);
        this.activeRefs.delete(ref);
        this.finalizer.unregister(ref);
    }

    private getElapsedMs(loader: Loader, now: number): LoaderElapsed {
        if ("kind" in loader && loader.kind === "working" && this.runTimer !== undefined) {
            return updateTimer(this.runTimer, getStatusBarSnapshot().active, now);
        }

        const entry = this.getOrCreateEntry(loader);
        entry.timer ??= {
            startedAt: now,
            accumulatedPausedMs: 0,
            resetVersion: getStatusBarSnapshot().active.timerResetVersion,
        };

        return updateTimer(entry.timer, getStatusBarSnapshot().active, now);
    }

    private renderDisplay(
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
        const leftText = (display.leftText.split(/\r\n|\r|\n/u).at(-1) ?? "").replaceAll(
            "\t",
            "   ",
        );
        const leftWidth = visibleWidth(leftText);
        const minGap = getRightMessageMinGap();
        const availableRightWidth = contentWidth - leftWidth - minGap;
        const entry = this.getOrCreateEntry(loader);
        if (availableRightWidth < MIN_VISIBLE_RIGHT_MESSAGE_WIDTH) {
            entry.hitZones = [];
            return lines;
        }

        const right = renderRightMessage(
            Math.max(0, Date.now() - display.startedAt),
            availableRightWidth,
            display.messageColorFn,
            entry.hover?.hoveredId,
        );
        if (right === undefined) {
            entry.hitZones = [];
            return lines;
        }

        const gapWidth = Math.max(minGap, contentWidth - leftWidth - right.width);
        const left = sliceByColumn(lines.at(-1) ?? "", 0, paddingX + leftWidth);
        const rightStartX = paddingX + leftWidth + gapWidth;
        const hitRow = Math.max(0, lines.length - 1);
        const nextZones: HitRect[] = [];

        if (this.segmentInteractive && right.segments !== undefined) {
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

        entry.hitZones = nextZones;

        const lineWithPadding = `${left}${" ".repeat(gapWidth)}${right.text}`;
        return [
            ...lines.slice(0, -1),
            `${lineWithPadding}${" ".repeat(Math.max(0, width - visibleWidth(lineWithPadding)))}`,
        ];
    }

    private updateRefreshInterval(): void {
        if (this.activeRefs.size === 0) {
            this.clearRefreshInterval();
            return;
        }

        if (this.refreshInterval !== undefined) return;

        this.refreshInterval = setInterval(this.requestRenders, STATIC_LOADER_REFRESH_INTERVAL_MS);
        this.refreshInterval.unref();
    }
}

const activeLoaders = new ActiveLoaderRegistry();

export function setStatusBarActiveSegmentInteraction(
    interactive: boolean,
    onSegmentClick: ActiveSegmentClickHandler | undefined,
): void {
    activeLoaders.setSegmentInteraction(interactive, onSegmentClick);
}

export function getActiveLoaderSegmentAnchor(segmentId: string): PopoverAnchor | undefined {
    return activeLoaders.getSegmentAnchor(segmentId);
}

export function setStatusBarRunTimer(startedAt: number | undefined): void {
    activeLoaders.setRunTimer(startedAt);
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

                const existingTimer = activeLoaders.getTimer(this);
                const startedAt = Date.now();

                predecessor.call(this);
                activeLoaders.start(this, existingTimer, startedAt);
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
                    activeLoaders.stop(this);
                }
            },
    );
    const updatePatch = installLinkedMethodPatch(
        prototype,
        "updateDisplay",
        (predecessor) =>
            function patchedUpdateDisplay(this: Loader): void {
                predecessor.call(this);

                if (active && activeLoaders.hasActive(this)) activeLoaders.applyDisplay(this);
            },
    );
    const renderPatch = installLinkedMethodPatch(
        prototype,
        "render",
        (predecessor) =>
            function patchedRender(this: Loader, width: number): string[] {
                if (!active) return predecessor.call(this, width);
                return activeLoaders.render(this, width, predecessor);
            },
    );

    const previousHandleMouse = prototype.handleMouse;
    const patchedHandleMouse: LoaderMouseMethod = function patchedLoaderHandleMouse(
        this: Loader,
        event: TuiMouseEvent,
    ): TuiMouseEventResult | undefined {
        if (!active) return previousHandleMouse?.call(this, event);
        return activeLoaders.handleMouse(this, event, previousHandleMouse);
    };

    prototype.handleMouse = patchedHandleMouse;

    const controller: LoaderPatchController = {
        version: LOADER_TIME_PATCH_VERSION,
        acquire(): () => void {
            leaseCount += 1;

            if (!active) {
                active = true;
                unsubscribeStatusBarUpdates ??= subscribeStatusBarUpdates(
                    activeLoaders.requestRenders,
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
                activeLoaders.clearRefreshInterval();

                const loaders = activeLoaders.collectAndClear();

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
