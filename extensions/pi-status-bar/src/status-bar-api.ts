import { visibleWidth } from "@earendil-works/pi-tui";
import {
    hasChromeItemAction,
    type ChromeItemAction,
    type ChromeItemComponentFactory,
    type ChromeItemOverlayOptions,
    type ChromeItemTriggerContext,
} from "@zigai/pi-tui-mouse";

const STATUS_BAR_STATE = Symbol.for("zigai.pi-status-bar.status-bar-state.v1");
const CUSTOM_SEGMENT_ID_PATTERN = "^[a-zA-Z0-9_-]+(?:[.][a-zA-Z0-9_-]+)+$";
const CUSTOM_SEGMENT_ID_REGEX = new RegExp(CUSTOM_SEGMENT_ID_PATTERN);

export type StatusBarStateName = "active" | "idle";
export type StatusBarSide = "right";

export type StatusBarSpinnerConfig = {
    readonly frames?: readonly string[];
    readonly intervalMs?: number;
};

export type StatusBarTimerConfig = {
    readonly visible?: boolean;
    readonly paused?: boolean;
};

export type StatusBarActiveConfig = {
    readonly text?: string;
    readonly spinner?: StatusBarSpinnerConfig;
    readonly timer?: StatusBarTimerConfig;
};

export type StatusBarIdleConfig = {
    readonly text?: string;
    readonly visible?: boolean;
    readonly showLastRunSummary?: boolean;
    readonly showTokensPerSecond?: boolean;
};

export type StatusBarConfig = {
    readonly active?: StatusBarActiveConfig;
    readonly idle?: StatusBarIdleConfig;
};

export type StatusBarHandle = {
    /** Replace the active working text. Empty text clears the override. */
    setActiveText(text: string): void;

    /** Replace the idle status text. Empty text clears the override. */
    setIdleText(text: string): void;

    /** Replace active spinner frames and speed. Empty frames clear the frame override. */
    setSpinner(spinner: StatusBarSpinnerConfig): void;

    pauseTimer(): void;
    resumeTimer(): void;
    resetTimer(): void;
    hideTimer(): void;
    showTimer(): void;
    clear(): void;

    /** Remove this status-bar override. Stale handles become inert after disposal. */
    dispose(): void;
};

export type StatusBarSegmentTriggerContext = ChromeItemTriggerContext;
export type StatusBarSegmentComponentFactory = ChromeItemComponentFactory;
export type StatusBarSegmentOverlayOptions = ChromeItemOverlayOptions;
export type StatusBarSegmentAction = ChromeItemAction;

export type StatusBarSegmentRegistration = StatusBarSegmentAction & {
    readonly id: string;

    /** Lifecycle states where the segment should render. Defaults to both states. */
    readonly states?: readonly StatusBarStateName[];

    /** Side where the segment should render. Currently only `right` is supported. */
    readonly side?: StatusBarSide;

    /** Initial visible text. Empty or whitespace-only text hides the segment. */
    readonly text?: string;

    /** Lower values render first. Defaults to 100. */
    readonly priority?: number;

    readonly dimmed?: boolean;
    readonly italic?: boolean;
};

export type StatusBarSegmentHandle = {
    /** Replace this segment's visible text. Empty text hides the segment. */
    setText(text: string): void;

    /** Replace or clear this segment's interactive mouse/keyboard action. */
    setAction(action: StatusBarSegmentAction | undefined): void;

    clear(): void;

    /** Remove this segment registration. Stale handles become inert after disposal. */
    dispose(): void;
};

export type StatusBarSegmentSnapshot = {
    readonly id: string;
    readonly states: readonly StatusBarStateName[];
    readonly side: StatusBarSide;
    readonly text: string;
    readonly priority: number;
    readonly dimmed: boolean;
    readonly italic: boolean;
    readonly action?: StatusBarSegmentAction;
};

export type StatusBarSnapshot = {
    readonly active: {
        readonly text?: string;
        readonly spinnerFrames?: readonly string[];
        readonly spinnerIntervalMs?: number;
        readonly timerVisible: boolean;
        readonly timerPaused: boolean;
        readonly timerResetVersion: number;
    };

    readonly idle: {
        readonly text?: string;
        readonly visible: boolean;
        readonly showLastRunSummary: boolean;
        readonly showTokensPerSecond: boolean;
    };

    readonly segments: readonly StatusBarSegmentSnapshot[];
};

type MutableStatusBarOverride = {
    readonly owner: symbol;
    activeText?: string;
    spinnerFrames?: readonly string[];
    spinnerIntervalMs?: number;
    timerVisible?: boolean;
    timerPaused?: boolean;
    idleText?: string;
    idleVisible?: boolean;
    idleShowLastRunSummary?: boolean;
    idleShowTokensPerSecond?: boolean;
};

type MutableStatusBarSegment = {
    readonly id: string;
    readonly owner: symbol;
    readonly states: readonly StatusBarStateName[];
    readonly side: StatusBarSide;
    readonly priority: number;
    readonly dimmed: boolean;
    readonly italic: boolean;
    text?: string;
    action?: StatusBarSegmentAction;
};

type StatusBarState = {
    base: MutableStatusBarOverride;
    override?: MutableStatusBarOverride;
    readonly segments: Map<string, MutableStatusBarSegment>;
    readonly listeners: Set<() => void>;
    timerResetVersion: number;

    // Optional because older installed copies of this module create the state without it.
    snapshotRevision?: number;
};

type CachedStatusBarSnapshot = {
    readonly revision: number;
    readonly snapshot: StatusBarSnapshot;
};

type StatusBarGlobal = typeof globalThis & {
    [STATUS_BAR_STATE]?: StatusBarState;
};

const statusBarGlobal: StatusBarGlobal = globalThis;
const statusBarSnapshots = new WeakMap<StatusBarState, CachedStatusBarSnapshot>();
const snapshotInvalidatedStates = new WeakSet<StatusBarState>();

function getStatusBarState(): StatusBarState {
    let state = statusBarGlobal[STATUS_BAR_STATE];
    if (state === undefined) {
        state = {
            base: { owner: Symbol("status-bar-base") },
            segments: new Map(),
            listeners: new Set(),
            timerResetVersion: 0,
            snapshotRevision: 0,
        };
        statusBarGlobal[STATUS_BAR_STATE] = state;
    }

    // Older installed copies of this module mutate the shared state without bumping its snapshot
    // revision and only notify listeners; this invalidator covers them.
    if (!snapshotInvalidatedStates.has(state)) {
        snapshotInvalidatedStates.add(state);
        state.listeners.add(() => {
            statusBarSnapshots.delete(state);
        });
    }

    return state;
}

function sanitizeText(text: string): string | undefined {
    const sanitized = text
        .replace(/[\r\n\t]/g, " ")
        .replace(/ +/g, " ")
        .trim();
    if (sanitized.length === 0) return undefined;
    return sanitized;
}

function sanitizeFrames(frames: readonly string[] | undefined): readonly string[] | undefined {
    if (frames === undefined) return undefined;

    const sanitizedFrames: string[] = [];
    for (const frame of frames) {
        const sanitized = sanitizeText(frame);
        if (sanitized === undefined) continue;
        if (visibleWidth(sanitized) === 0) continue;
        sanitizedFrames.push(sanitized);
    }

    if (sanitizedFrames.length === 0) return undefined;
    return sanitizedFrames;
}

function parseSegmentId(id: string): string {
    if (CUSTOM_SEGMENT_ID_REGEX.test(id)) return id;
    throw new Error(
        `[pi-status-bar] Status bar segment id "${id}" must be namespaced, for example "my-extension.status".`,
    );
}

function parseStates(states: readonly string[] | undefined): readonly StatusBarStateName[] {
    if (states === undefined) return ["active", "idle"];

    const parsed: StatusBarStateName[] = [];
    for (const state of states) {
        if (state !== "active" && state !== "idle") {
            throw new Error(
                `[pi-status-bar] Status bar segment states must be "active" or "idle".`,
            );
        }

        if (!parsed.includes(state)) {
            parsed.push(state);
        }
    }

    if (parsed.length === 0) return ["active", "idle"];
    return parsed;
}

function parseSide(side: string | undefined): StatusBarSide {
    if (side === undefined || side === "right") return "right";
    throw new Error(`[pi-status-bar] Status bar segment side must be "right".`);
}

function parsePriority(priority: number | undefined): number {
    if (priority === undefined) return 100;
    if (Number.isFinite(priority)) return priority;
    throw new Error(`[pi-status-bar] Status bar segment priority must be a finite number.`);
}

function emitStatusBarUpdates(state: StatusBarState): void {
    // Bump before notifying so every installed copy sees its cached snapshot as stale.
    state.snapshotRevision = (state.snapshotRevision ?? 0) + 1;
    statusBarSnapshots.delete(state);

    const listeners = Array.from(state.listeners);
    const causes: unknown[] = [];

    for (const listener of listeners) {
        try {
            listener();
        } catch (cause: unknown) {
            causes.push(cause);
        }
    }

    if (causes.length === 1) {
        throw causes[0];
    }

    if (causes.length > 1) {
        throw new AggregateError(causes, "Status bar update listeners failed.");
    }
}

function applySpinnerConfig(
    target: MutableStatusBarOverride,
    spinner: StatusBarSpinnerConfig | undefined,
): boolean {
    const frames = sanitizeFrames(spinner?.frames);
    let intervalMs = spinner?.intervalMs;
    if (intervalMs !== undefined && (!Number.isInteger(intervalMs) || intervalMs <= 0)) {
        intervalMs = undefined;
    }

    const changed = target.spinnerFrames !== frames || target.spinnerIntervalMs !== intervalMs;

    if (frames === undefined) {
        delete target.spinnerFrames;
    } else {
        target.spinnerFrames = frames;
    }

    if (intervalMs === undefined) {
        delete target.spinnerIntervalMs;
    } else {
        target.spinnerIntervalMs = intervalMs;
    }

    return changed;
}

function applyStatusBarConfig(target: MutableStatusBarOverride, config: StatusBarConfig): boolean {
    let changed = false;
    let activeText: string | undefined;
    if (config.active?.text !== undefined) {
        activeText = sanitizeText(config.active.text);
    }

    if (target.activeText !== activeText) {
        changed = true;

        if (activeText === undefined) {
            delete target.activeText;
        } else {
            target.activeText = activeText;
        }
    }

    if (applySpinnerConfig(target, config.active?.spinner)) changed = true;

    const timerVisible = config.active?.timer?.visible;
    if (target.timerVisible !== timerVisible) {
        changed = true;

        if (timerVisible === undefined) {
            delete target.timerVisible;
        } else {
            target.timerVisible = timerVisible;
        }
    }

    const timerPaused = config.active?.timer?.paused;
    if (target.timerPaused !== timerPaused) {
        changed = true;

        if (timerPaused === undefined) {
            delete target.timerPaused;
        } else {
            target.timerPaused = timerPaused;
        }
    }

    let idleText: string | undefined;
    if (config.idle?.text !== undefined) {
        idleText = sanitizeText(config.idle.text);
    }

    if (target.idleText !== idleText) {
        changed = true;

        if (idleText === undefined) {
            delete target.idleText;
        } else {
            target.idleText = idleText;
        }
    }

    const idleVisible = config.idle?.visible;
    if (target.idleVisible !== idleVisible) {
        changed = true;

        if (idleVisible === undefined) {
            delete target.idleVisible;
        } else {
            target.idleVisible = idleVisible;
        }
    }

    const idleShowLastRunSummary = config.idle?.showLastRunSummary;
    if (target.idleShowLastRunSummary !== idleShowLastRunSummary) {
        changed = true;

        if (idleShowLastRunSummary === undefined) {
            delete target.idleShowLastRunSummary;
        } else {
            target.idleShowLastRunSummary = idleShowLastRunSummary;
        }
    }

    const idleShowTokensPerSecond = config.idle?.showTokensPerSecond;
    if (target.idleShowTokensPerSecond !== idleShowTokensPerSecond) {
        changed = true;

        if (idleShowTokensPerSecond === undefined) {
            delete target.idleShowTokensPerSecond;
        } else {
            target.idleShowTokensPerSecond = idleShowTokensPerSecond;
        }
    }

    return changed;
}

function getOwnedOverride(
    state: StatusBarState,
    owner: symbol,
    disposed: () => boolean,
): MutableStatusBarOverride | undefined {
    if (disposed()) return undefined;
    if (state.override?.owner !== owner) return undefined;
    return state.override;
}

export function configureStatusBar(config: StatusBarConfig): StatusBarHandle {
    const state = getStatusBarState();
    const owner = Symbol("status-bar-override");
    const override: MutableStatusBarOverride = { owner };
    applyStatusBarConfig(override, config);
    state.override = override;
    emitStatusBarUpdates(state);

    let disposed = false;
    const isDisposed = (): boolean => disposed;

    function updateOwned(mutator: (override: MutableStatusBarOverride) => boolean): void {
        const current = getOwnedOverride(state, owner, isDisposed);
        if (current === undefined) {
            disposed = true;
            return;
        }

        if (!mutator(current)) return;

        emitStatusBarUpdates(state);
    }

    return {
        setActiveText(text: string): void {
            updateOwned((current) => {
                const nextText = sanitizeText(text);
                if (current.activeText === nextText) return false;

                if (nextText === undefined) {
                    delete current.activeText;
                } else {
                    current.activeText = nextText;
                }

                return true;
            });
        },
        setIdleText(text: string): void {
            updateOwned((current) => {
                const nextText = sanitizeText(text);
                if (current.idleText === nextText) return false;

                if (nextText === undefined) {
                    delete current.idleText;
                } else {
                    current.idleText = nextText;
                }

                return true;
            });
        },
        setSpinner(spinner: StatusBarSpinnerConfig): void {
            updateOwned((current) => applySpinnerConfig(current, spinner));
        },
        pauseTimer(): void {
            updateOwned((current) => {
                if (current.timerPaused === true) return false;

                current.timerPaused = true;
                return true;
            });
        },
        resumeTimer(): void {
            updateOwned((current) => {
                if (current.timerPaused === false) return false;

                current.timerPaused = false;
                return true;
            });
        },
        resetTimer(): void {
            const current = getOwnedOverride(state, owner, isDisposed);
            if (current === undefined) {
                disposed = true;
                return;
            }

            state.timerResetVersion += 1;
            emitStatusBarUpdates(state);
        },
        hideTimer(): void {
            updateOwned((current) => {
                if (current.timerVisible === false) return false;

                current.timerVisible = false;
                return true;
            });
        },
        showTimer(): void {
            updateOwned((current) => {
                if (current.timerVisible === true) return false;

                current.timerVisible = true;
                return true;
            });
        },
        clear(): void {
            updateOwned((current) => applyStatusBarConfig(current, {}));
        },
        dispose(): void {
            const current = getOwnedOverride(state, owner, isDisposed);
            disposed = true;

            if (current === undefined) return;

            delete state.override;
            emitStatusBarUpdates(state);
        },
    };
}

export function setStatusBarBaseConfig(config: StatusBarConfig): void {
    const state = getStatusBarState();
    if (!applyStatusBarConfig(state.base, config)) return;

    emitStatusBarUpdates(state);
}

function extractSegmentAction(
    source: StatusBarSegmentAction | undefined,
): StatusBarSegmentAction | undefined {
    if (source === undefined || !hasChromeItemAction(source)) return undefined;

    return {
        onActivate: source.onActivate,
        component: source.component,
        overlay: source.overlay,
        description: source.description,
        defaultShortcut: source.defaultShortcut,
    };
}

export function registerStatusBarSegment(
    registration: StatusBarSegmentRegistration,
): StatusBarSegmentHandle {
    const state = getStatusBarState();
    const id = parseSegmentId(registration.id);
    const owner = Symbol(id);
    const segment: MutableStatusBarSegment = {
        id,
        owner,
        states: parseStates(registration.states),
        side: parseSide(registration.side),
        priority: parsePriority(registration.priority),
        dimmed: registration.dimmed ?? false,
        italic: registration.italic ?? false,
    };

    let text: string | undefined;
    if (registration.text !== undefined) {
        text = sanitizeText(registration.text);
    }

    if (text !== undefined) {
        segment.text = text;
    }

    const action = extractSegmentAction(registration);
    if (action !== undefined) {
        segment.action = action;
    }

    state.segments.delete(id);
    state.segments.set(id, segment);
    emitStatusBarUpdates(state);

    let disposed = false;

    function getOwnedSegment(): MutableStatusBarSegment | undefined {
        if (disposed) return undefined;

        const current = state.segments.get(id);
        if (current?.owner !== owner) {
            disposed = true;
            return undefined;
        }

        return current;
    }

    return {
        setText(text: string): void {
            const current = getOwnedSegment();
            if (current === undefined) return;

            const nextText = sanitizeText(text);
            if (current.text === nextText) return;

            if (nextText === undefined) {
                delete current.text;
            } else {
                current.text = nextText;
            }

            emitStatusBarUpdates(state);
        },
        setAction(nextAction: StatusBarSegmentAction | undefined): void {
            const current = getOwnedSegment();
            if (current === undefined) return;

            const normalized = extractSegmentAction(nextAction);
            if (normalized === undefined) {
                if (current.action === undefined) return;

                delete current.action;
            } else {
                current.action = normalized;
            }

            emitStatusBarUpdates(state);
        },
        clear(): void {
            const current = getOwnedSegment();
            if (current === undefined) return;
            if (current.text === undefined) return;

            delete current.text;
            emitStatusBarUpdates(state);
        },
        dispose(): void {
            const current = getOwnedSegment();
            disposed = true;

            if (current === undefined) return;

            state.segments.delete(id);
            emitStatusBarUpdates(state);
        },
    };
}

export function subscribeStatusBarUpdates(listener: () => void): () => void {
    const state = getStatusBarState();
    state.listeners.add(listener);

    return () => {
        state.listeners.delete(listener);
    };
}

function buildStatusBarSnapshot(state: StatusBarState): StatusBarSnapshot {
    const base = state.base;
    const override = state.override;
    const segments: StatusBarSegmentSnapshot[] = [];

    for (const segment of state.segments.values()) {
        if (segment.text === undefined) continue;

        let snapshot: StatusBarSegmentSnapshot = {
            id: segment.id,
            states: segment.states,
            side: segment.side,
            text: segment.text,
            priority: segment.priority,
            dimmed: segment.dimmed,
            italic: segment.italic,
        };
        if (segment.action !== undefined) {
            snapshot = { ...snapshot, action: segment.action };
        }

        segments.push(snapshot);
    }

    segments.sort((left, right) => {
        if (left.priority !== right.priority) return left.priority - right.priority;
        return left.id.localeCompare(right.id);
    });

    return {
        active: {
            text: override?.activeText ?? base.activeText,
            spinnerFrames: override?.spinnerFrames ?? base.spinnerFrames,
            spinnerIntervalMs: override?.spinnerIntervalMs ?? base.spinnerIntervalMs,
            timerVisible: override?.timerVisible ?? base.timerVisible ?? true,
            timerPaused: override?.timerPaused ?? base.timerPaused ?? false,
            timerResetVersion: state.timerResetVersion,
        },
        idle: {
            text: override?.idleText ?? base.idleText,
            visible: override?.idleVisible ?? base.idleVisible ?? true,
            showLastRunSummary:
                override?.idleShowLastRunSummary ?? base.idleShowLastRunSummary ?? true,
            showTokensPerSecond:
                override?.idleShowTokensPerSecond ?? base.idleShowTokensPerSecond ?? true,
        },
        segments,
    };
}

/** Return the current status-bar snapshot. Intended for pi-status-bar internals and tests. */
export function getStatusBarSnapshot(): StatusBarSnapshot {
    const state = getStatusBarState();
    const revision = state.snapshotRevision ?? 0;
    const cached = statusBarSnapshots.get(state);
    if (cached?.revision === revision) return cached.snapshot;

    const snapshot = buildStatusBarSnapshot(state);
    statusBarSnapshots.set(state, { revision, snapshot });

    return snapshot;
}

export function getStatusBarSegmentAction(id: string): StatusBarSegmentAction | undefined {
    return getStatusBarState().segments.get(id)?.action;
}

export function resetStatusBarStateForTests(): void {
    delete statusBarGlobal[STATUS_BAR_STATE];
}
