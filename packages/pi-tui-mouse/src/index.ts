export {
    AnchoredPopoverComponent,
    openAnchoredPopover,
    type AnchoredPopoverOptions,
    type PopoverAnchor,
    type PopoverItem,
    type PopoverOverlayUi,
    type PopoverTheme,
} from "./anchored-popover.ts";
export {
    containsPoint,
    hitTest,
    isTerminalFocusOut,
    parseSgrMousePacket,
    type HitRect,
    type ScreenRect,
    type SgrMousePacket,
} from "./hit-zones.ts";
export {
    createHoverController,
    type HoverController,
    type HoverControllerOptions,
    type HoverTui,
} from "./hover-controller.ts";
export { applyRowHoverBackground, styleHoverSegment, type HoverStyleTheme } from "./hover-style.ts";
export {
    installInteractiveListMouse,
    type InteractiveListAdapter,
    type InteractiveListMouseHandle,
    type InteractiveListMouseOptions,
    type InteractiveListRowSpan,
    type PatchableListPrototype,
} from "./interactive-list.ts";
export {
    activateChromeItem,
    hasChromeItemAction,
    openAnchoredOverlay,
    type ChromeItemAction,
    type ChromeItemComponentFactory,
    type ChromeItemOverlayOptions,
    type ChromeItemTriggerContext,
    type ChromeItemTriggerSource,
} from "./chrome-item.ts";
export { isShortcutId, type PiShortcutId } from "./shortcut-id.ts";
export { observeTerminalInput } from "./terminal-input.ts";
