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
        const existing = Array.from(listeners);
        listeners.clear();
        listeners.add(listener);

        for (const entry of existing) {
            listeners.add(entry);
        }

        return () => {
            listeners.delete(listener);
        };
    }

    const unsubscribe = tui.addInputListener?.(listener);
    if (unsubscribe !== undefined) return unsubscribe;

    return () => {};
}
