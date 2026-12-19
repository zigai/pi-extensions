import {
    hasChromeItemAction,
    type ChromeItemAction,
    type ChromeItemComponentFactory,
    type ChromeItemOverlayOptions,
    type ChromeItemTriggerContext,
} from "@zigai/pi-tui-mouse";

import {
    FOOTER_CUSTOM_SLOT_ID_PATTERN,
    type FooterCustomSlotId,
    type FooterSide,
    type FooterSlotId,
    type FooterSlotSnapshot,
} from "./footer-model.ts";

const FOOTER_SLOT_STATE = Symbol.for("zigai.pi-footer.slot-state.v1");
const CUSTOM_SLOT_ID_REGEX = new RegExp(FOOTER_CUSTOM_SLOT_ID_PATTERN);

export type FooterSlotTriggerContext = ChromeItemTriggerContext;
export type FooterSlotComponentFactory = ChromeItemComponentFactory;
export type FooterSlotOverlayOptions = ChromeItemOverlayOptions;
export type FooterSlotAction = ChromeItemAction;

export type FooterSlotRegistration = FooterSlotAction & {
    readonly id: string;

    /** Side used when the user has not placed or hidden this slot in config. */
    readonly defaultSide?: FooterSide;

    /** Initial visible text. Empty or whitespace-only text hides the slot. */
    readonly text?: string;
};

export type FooterSlotHandle = {
    /** Replace this slot's visible text. Empty or whitespace-only text hides the slot. */
    setText(text: string): void;

    /** Replace or clear this slot's interactive mouse/keyboard action. */
    setAction(action: FooterSlotAction | undefined): void;

    clear(): void;

    /** Remove this slot registration. Stale handles become inert after disposal. */
    dispose(): void;
};

type MutableFooterSlot = {
    readonly id: FooterCustomSlotId;
    readonly owner: symbol;
    defaultSide?: FooterSide;
    text?: string;
    action?: FooterSlotAction;
};

type FooterSlotState = {
    readonly slots: Map<FooterCustomSlotId, MutableFooterSlot>;
    readonly listeners: Set<() => void>;
};

type FooterSlotGlobal = typeof globalThis & {
    [FOOTER_SLOT_STATE]?: FooterSlotState;
};

function getFooterSlotState(): FooterSlotState {
    const globalState: FooterSlotGlobal = globalThis;
    let state = globalState[FOOTER_SLOT_STATE];
    if (state === undefined) {
        state = {
            slots: new Map(),
            listeners: new Set(),
        };
        globalState[FOOTER_SLOT_STATE] = state;
    }

    return state;
}

function parseFooterCustomSlotId(value: string): FooterCustomSlotId {
    if (!CUSTOM_SLOT_ID_REGEX.test(value)) {
        throw new Error(
            `[pi-footer] Custom footer slot id "${value}" must be namespaced, for example "my-extension.status".`,
        );
    }

    const separator = value.indexOf(".");
    return `${value.slice(0, separator)}.${value.slice(separator + 1)}`;
}

function parseFooterSide(value: string | undefined): FooterSide | undefined {
    if (value === undefined) return undefined;
    if (value === "left" || value === "right") return value;
    throw new Error(`[pi-footer] Custom footer slot defaultSide must be "left" or "right".`);
}

function extractSlotAction(source: FooterSlotAction | undefined): FooterSlotAction | undefined {
    if (source === undefined || !hasChromeItemAction(source)) return undefined;

    return {
        onActivate: source.onActivate,
        component: source.component,
        overlay: source.overlay,
        description: source.description,
        defaultShortcut: source.defaultShortcut,
    };
}

function sanitizeSlotText(text: string): string {
    return text
        .replace(/[\r\n\t]/g, " ")
        .replace(/ +/g, " ")
        .trim();
}

function getVisibleSlotText(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;

    const sanitized = sanitizeSlotText(text);
    if (sanitized.length === 0) return undefined;
    return sanitized;
}

function emitFooterSlotUpdates(state: FooterSlotState): void {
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
        throw new AggregateError(causes, "Footer slot update listeners failed.");
    }
}

export function registerFooterSlot(registration: FooterSlotRegistration): FooterSlotHandle {
    const state = getFooterSlotState();
    const id = parseFooterCustomSlotId(registration.id);
    const owner = Symbol(id);
    const slot: MutableFooterSlot = {
        id,
        owner,
    };

    const defaultSide = parseFooterSide(registration.defaultSide);
    if (defaultSide !== undefined) {
        slot.defaultSide = defaultSide;
    }

    const text = getVisibleSlotText(registration.text);
    if (text !== undefined) {
        slot.text = text;
    }

    const action = extractSlotAction(registration);
    if (action !== undefined) {
        slot.action = action;
    }

    state.slots.delete(id);
    state.slots.set(id, slot);
    emitFooterSlotUpdates(state);

    let disposed = false;

    function getOwnedSlot(): MutableFooterSlot | undefined {
        if (disposed) return undefined;

        const current = state.slots.get(id);
        if (current?.owner !== owner) {
            disposed = true;
            return undefined;
        }

        return current;
    }

    return {
        setText(nextText: string): void {
            const current = getOwnedSlot();
            if (current === undefined) return;

            const nextVisibleText = getVisibleSlotText(nextText);
            if (current.text === nextVisibleText) return;

            if (nextVisibleText === undefined) {
                delete current.text;
            } else {
                current.text = nextVisibleText;
            }

            emitFooterSlotUpdates(state);
        },
        setAction(nextAction: FooterSlotAction | undefined): void {
            const current = getOwnedSlot();
            if (current === undefined) return;

            const normalized = extractSlotAction(nextAction);
            if (normalized === undefined) {
                if (current.action === undefined) return;

                delete current.action;
            } else {
                current.action = normalized;
            }

            emitFooterSlotUpdates(state);
        },
        clear(): void {
            const current = getOwnedSlot();
            if (current === undefined) return;
            if (current.text === undefined) return;

            delete current.text;
            emitFooterSlotUpdates(state);
        },
        dispose(): void {
            const current = getOwnedSlot();
            disposed = true;

            if (current === undefined) return;

            state.slots.delete(id);
            emitFooterSlotUpdates(state);
        },
    };
}

export function subscribeFooterSlotUpdates(listener: () => void): () => void {
    const state = getFooterSlotState();
    state.listeners.add(listener);

    return () => {
        state.listeners.delete(listener);
    };
}

export function getFooterSlotAction(slotId: FooterSlotId): FooterSlotAction | undefined {
    for (const slot of getFooterSlotState().slots.values()) {
        if (slot.id === slotId) return slot.action;
    }

    return undefined;
}

export function getFooterSlotSnapshots(): FooterSlotSnapshot[] {
    const snapshots: FooterSlotSnapshot[] = [];
    for (const slot of getFooterSlotState().slots.values()) {
        if (slot.text === undefined) continue;

        let snapshot: FooterSlotSnapshot = {
            id: slot.id,
            text: slot.text,
        };
        if (slot.defaultSide !== undefined) {
            snapshot = { ...snapshot, defaultSide: slot.defaultSide };
        }

        if (slot.action !== undefined) {
            snapshot = { ...snapshot, action: slot.action };
        }

        snapshots.push(snapshot);
    }

    return snapshots;
}
