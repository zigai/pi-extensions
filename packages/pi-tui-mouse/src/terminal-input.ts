import type { TuiInputListener } from "@earendil-works/pi-tui";

import type { HoverTui } from "./hover-controller.ts";

function getInputListeners(tui: HoverTui): Set<TuiInputListener> | undefined {
    if (!("inputListeners" in tui)) return undefined;

    const candidate = tui.inputListeners;
    if (candidate instanceof Set) {
        return candidate;
    }

    return undefined;
}

/**
 * Registers an input listener ahead of `TuiAltScreen`'s built-in viewport
 * listener so mouse and focus-out sequences are observed before they are
 * consumed. Falls back to `addInputListener` when the set is unavailable.
 */
export function observeTerminalInput(
    tui: HoverTui | undefined,
    listener: TuiInputListener,
): () => void {
    if (tui === undefined) return () => {};

    const listeners = getInputListeners(tui);
    if (listeners !== undefined) {
        const nextListeners = new Set<TuiInputListener>([listener, ...listeners]);
        if (Reflect.set(tui, "inputListeners", nextListeners)) {
            return () => {
                getInputListeners(tui)?.delete(listener);
            };
        }

        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    }

    const unsubscribe = tui.addInputListener?.(listener);
    if (unsubscribe !== undefined) return unsubscribe;

    return () => {};
}
