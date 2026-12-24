import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type {
    Component,
    KeybindingsManager,
    OverlayHandle,
    OverlayOptions,
    SizeValue,
    TUI,
    TuiMouseEvent,
    TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { PopoverAnchor, PopoverOverlayUi } from "./anchored-popover.ts";
import { containsPoint, parseSgrMousePacket } from "./hit-zones.ts";
import { observeTerminalInput } from "./terminal-input.ts";

export type ChromeItemTriggerSource = "click" | "shortcut";

export type ChromeItemTriggerContext = {
    readonly source: ChromeItemTriggerSource;

    /** Screen bounds of the triggered item, ready for anchored popovers or custom overlays. */
    readonly anchor: PopoverAnchor;

    readonly ctx: ExtensionContext;
};

export type ChromeItemOverlayOptions = {
    readonly width?: SizeValue;
    readonly minWidth?: number;
    readonly maxHeight?: SizeValue;

    /** Close the overlay when the user clicks outside its bounds. Defaults to true. */
    readonly dismissOnOutsideClick?: boolean;
};

export type ChromeItemComponentFactory = (
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    close: () => void,
    trigger: ChromeItemTriggerContext,
) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>;

export type ChromeItemAction = {
    /** Called when the user clicks the item or triggers its keyboard shortcut. */
    readonly onActivate?: (trigger: ChromeItemTriggerContext) => void | Promise<void>;

    /** Render a custom TUI component in an overlay anchored directly above this item. */
    readonly component?: ChromeItemComponentFactory;

    /** Optional overlay sizing and outside-click dismissal for `component`. */
    readonly overlay?: ChromeItemOverlayOptions;

    /** Description shown in Pi's `/hotkeys` when a keyboard shortcut is bound. */
    readonly description?: string;

    /** Optional default shortcut (`null` or omitted leaves the item unbound unless configured). */
    readonly defaultShortcut?: string | null;
};

export function hasChromeItemAction(action: ChromeItemAction | undefined): boolean {
    if (action === undefined) return false;

    return action.component !== undefined || action.onActivate !== undefined;
}

class AnchoredOverlay implements Component {
    private readonly inner: Component & { dispose?(): void };
    private readonly unsubscribeInput: () => void;
    private readonly closeOverlay: () => void;
    private overlayHandle: OverlayHandle | undefined;
    private closed = false;
    private disposed = false;

    constructor(
        tui: TUI,
        inner: Component & { dispose?(): void },
        dismissOnOutsideClick: boolean,
        done: () => void,
    ) {
        this.inner = inner;
        this.closeOverlay = () => {
            if (this.closed) return;

            this.closed = true;
            this.dispose();
            done();
        };

        if (dismissOnOutsideClick) {
            this.unsubscribeInput = observeTerminalInput(tui, (data) => {
                if (this.closed) return undefined;

                const bounds = this.overlayHandle?.getBounds();
                if (bounds === undefined) return undefined;

                const packet = parseSgrMousePacket(data);
                if (packet === undefined || !packet.isPress) return undefined;

                const inside = containsPoint(
                    { x: bounds.col, y: bounds.row, width: bounds.width, height: bounds.height },
                    packet.x,
                    packet.y,
                );
                if (inside) return undefined;

                this.closeOverlay();

                return { consume: true };
            });
        } else {
            this.unsubscribeInput = () => {};
        }
    }

    setOverlayHandle(handle: OverlayHandle): void {
        this.overlayHandle = handle;
    }

    close(): void {
        this.closeOverlay();
    }

    render(width: number): readonly string[] {
        if (this.closed || this.disposed) return [];
        return this.inner.render(width);
    }

    handleInput(data: string): void {
        if (this.closed || this.disposed) return;
        this.inner.handleInput?.(data);
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (this.closed || this.disposed) return undefined;
        return this.inner.handleMouse?.(event);
    }

    invalidate(): void {
        if (this.closed || this.disposed) return;
        this.inner.invalidate();
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.closed = true;
        this.unsubscribeInput();
        this.inner.dispose?.();
    }
}

export async function openAnchoredOverlay(
    ui: PopoverOverlayUi,
    anchor: PopoverAnchor,
    factory: ChromeItemComponentFactory,
    options: ChromeItemOverlayOptions | undefined,
    trigger: ChromeItemTriggerContext,
): Promise<void> {
    const dismissOnOutsideClick = options?.dismissOnOutsideClick ?? true;
    let wrapper: AnchoredOverlay | undefined;
    let activeTui: TUI | undefined;

    const resolveOverlayOptions = (): OverlayOptions => {
        const termHeight = activeTui?.terminal.rows ?? 45;
        const marginBottom = Math.max(1, termHeight - anchor.row);
        const overlayOptions: OverlayOptions = {
            anchor: "bottom-left",
            col: Math.max(0, anchor.col),
            margin: {
                top: 1,
                left: 0,
                right: 0,
                bottom: marginBottom,
            },
        };

        if (options?.width !== undefined) overlayOptions.width = options.width;
        if (options?.minWidth !== undefined) overlayOptions.minWidth = options.minWidth;
        if (options?.maxHeight !== undefined) overlayOptions.maxHeight = options.maxHeight;

        return overlayOptions;
    };

    await ui.custom<void>(
        async (tui, theme, keybindings, done) => {
            activeTui = tui;

            const state = { closedBeforeReady: false };
            const close = (): void => {
                if (wrapper !== undefined) {
                    wrapper.close();
                } else {
                    state.closedBeforeReady = true;
                    done();
                }
            };

            const inner = await factory(tui, theme, keybindings, close, trigger);
            if (state.closedBeforeReady) {
                inner.dispose?.();
                return {
                    render: () => [],
                    invalidate() {},
                };
            }

            wrapper = new AnchoredOverlay(tui, inner, dismissOnOutsideClick, () => {
                done();
            });

            return wrapper;
        },
        {
            overlay: true,
            overlayOptions: resolveOverlayOptions,
            onHandle: (handle) => {
                wrapper?.setOverlayHandle(handle);
            },
        },
    );
}

export async function activateChromeItem(
    action: ChromeItemAction,
    trigger: ChromeItemTriggerContext,
): Promise<void> {
    if (action.component !== undefined) {
        await openAnchoredOverlay(
            trigger.ctx.ui,
            trigger.anchor,
            action.component,
            action.overlay,
            trigger,
        );

        return;
    }

    if (action.onActivate !== undefined) {
        await action.onActivate(trigger);
    }
}
