import type { TuiInputListener, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import {
    containsPoint,
    hitTest,
    isTerminalFocusOut,
    parseSgrMousePacket,
    type HitRect,
    type ScreenRect,
} from "./hit-zones.ts";
import { observeTerminalInput } from "./terminal-input.ts";

export type HoverTui = {
    addInputListener?(listener: TuiInputListener): () => void;
    requestRender(): void;
};

export type HoverControllerOptions<TId extends string = string> = {
    readonly tui?: HoverTui;
    readonly clearOnWheel?: boolean;
    readonly onChange?: (nextId: TId | undefined, previousId: TId | undefined) => void;
};

export type HoverController<TId extends string = string> = {
    readonly hoveredId: TId | undefined;

    handleMove(
        event: TuiMouseEvent,
        zones: readonly HitRect<TId>[],
    ): TuiMouseEventResult | undefined;

    clear(): boolean;
    dispose(): void;
};

export function createHoverController<TId extends string = string>(
    options: HoverControllerOptions<TId> = {},
): HoverController<TId> {
    const clearOnWheel = options.clearOnWheel ?? true;
    const tui = options.tui;
    let currentHovered: TId | undefined;
    let lastScreenBounds: ScreenRect | undefined;
    let disposed = false;

    const updateHovered = (nextId: TId | undefined): boolean => {
        if (nextId === currentHovered) return false;

        const previousId = currentHovered;
        currentHovered = nextId;
        options.onChange?.(nextId, previousId);

        return true;
    };

    const unsubscribeInput = observeTerminalInput(tui, (data) => {
        if (disposed || currentHovered === undefined) return undefined;

        if (isTerminalFocusOut(data)) {
            if (updateHovered(undefined)) tui?.requestRender();

            return undefined;
        }

        const packet = parseSgrMousePacket(data);
        if (packet === undefined) return undefined;

        if (packet.isWheel && clearOnWheel) {
            if (updateHovered(undefined)) tui?.requestRender();

            return undefined;
        }

        if (
            packet.isMove &&
            lastScreenBounds !== undefined &&
            !containsPoint(lastScreenBounds, packet.x, packet.y)
        ) {
            if (updateHovered(undefined)) tui?.requestRender();
        }

        return undefined;
    });

    return {
        get hoveredId(): TId | undefined {
            return currentHovered;
        },

        handleMove(
            event: TuiMouseEvent,
            zones: readonly HitRect<TId>[],
        ): TuiMouseEventResult | undefined {
            if (disposed || event.type !== "move") return undefined;

            lastScreenBounds = {
                x: event.screenX - event.x,
                y: event.screenY - event.y,
                width: event.width,
                height: event.height,
            };

            const nextId = hitTest(zones, event.x, event.y)?.id;
            if (!updateHovered(nextId)) return undefined;

            return { handled: true, render: true };
        },

        clear(): boolean {
            if (disposed) return false;

            return updateHovered(undefined);
        },

        dispose(): void {
            if (disposed) return;

            disposed = true;
            unsubscribeInput();
            currentHovered = undefined;
            lastScreenBounds = undefined;
        },
    };
}
