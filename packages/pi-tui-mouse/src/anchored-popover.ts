import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
    decodeKittyPrintable,
    fuzzyFilter,
    getSelectPageIndex,
    matchesKey,
    truncateToWidth,
    visibleWidth,
    type Component,
    type KeybindingsManager,
    type OverlayHandle,
    type OverlayOptions,
    type TUI,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { containsPoint, isTerminalFocusOut, parseSgrMousePacket } from "./hit-zones.ts";
import type { HoverTui } from "./hover-controller.ts";
import { styleHoverSegment, type HoverStyleTheme } from "./hover-style.ts";
import { observeTerminalInput } from "./terminal-input.ts";

export type PopoverTheme = HoverStyleTheme & {
    fg(role: "text" | "muted" | "dim" | "accent" | "borderMuted", text: string): string;
    bg(role: "selectedBg" | "userMessageBg", text: string): string;
};

export type PopoverAnchor = {
    readonly col: number;
    readonly row: number;
    readonly width?: number;
};

export type PopoverItem<Value> = {
    readonly id: string;
    readonly value: Value;
    readonly label: string;
    readonly detail?: string;
    readonly active?: boolean;
    readonly searchText?: string;
};

export type AnchoredPopoverOptions<Value> = {
    readonly title: string;
    readonly items: readonly PopoverItem<Value>[];
    readonly anchor: PopoverAnchor;
    readonly headerLines?: readonly string[];
    readonly searchable?: boolean;
    readonly maxVisible?: number;
    readonly minWidth?: number;
    readonly maxWidth?: number;
    readonly emptyText?: string;
};

export type PopoverOverlayUi = Pick<ExtensionUIContext, "custom">;

const DEFAULT_MAX_VISIBLE = 10;
const DEFAULT_MIN_WIDTH = 24;
const DEFAULT_MAX_WIDTH = 56;
const AUTO_SEARCH_THRESHOLD = 8;

function resolveSearchable<Value>(options: AnchoredPopoverOptions<Value>): boolean {
    if (options.searchable !== undefined) return options.searchable;

    return options.items.length > AUTO_SEARCH_THRESHOLD;
}

function measureDesiredWidth<Value>(options: AnchoredPopoverOptions<Value>): number {
    const minWidth = options.minWidth ?? DEFAULT_MIN_WIDTH;
    const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
    let widest = visibleWidth(options.title) + 6;

    for (const line of options.headerLines ?? []) {
        const headerWidth = 4 + visibleWidth(line);
        if (headerWidth > widest) widest = headerWidth;
    }

    for (const item of options.items) {
        let rowWidth = 6 + visibleWidth(item.label);
        if (item.detail !== undefined && item.detail.length > 0) {
            rowWidth += 2 + visibleWidth(item.detail);
        }

        if (rowWidth > widest) widest = rowWidth;
    }

    return Math.max(minWidth, Math.min(maxWidth, widest));
}

function decodePrintableInput(data: string): string | undefined {
    const kittyChar = decodeKittyPrintable(data);
    if (kittyChar !== undefined) {
        if (kittyChar.length > 0 && kittyChar.charCodeAt(0) >= 0x20) return kittyChar;

        return undefined;
    }

    if (data.length === 0 || data.startsWith("\u001b")) return undefined;

    const code = data.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return undefined;

    return data;
}

function getSearchableText<Value>(item: PopoverItem<Value>): string {
    return item.searchText ?? `${item.label} ${item.detail ?? ""}`;
}

export class AnchoredPopoverComponent<Value> implements Component {
    private readonly tui: HoverTui;
    private readonly theme: PopoverTheme;
    private readonly keybindings: KeybindingsManager;
    private readonly options: AnchoredPopoverOptions<Value>;
    private readonly finish: (value: Value | undefined) => void;
    private readonly searchable: boolean;
    private readonly maxVisible: number;
    private query = "";
    private filteredItems: readonly PopoverItem<Value>[];
    private selectedIndex = 0;
    private scrollOffset = 0;
    private hoveredIndex: number | undefined;
    private pressedIndex: number | undefined;
    private overlayHandle: OverlayHandle | undefined;
    private unsubscribeInput: (() => void) | undefined;
    private closed = false;

    constructor(
        tui: HoverTui,
        theme: PopoverTheme,
        keybindings: KeybindingsManager,
        options: AnchoredPopoverOptions<Value>,
        done: (value: Value | undefined) => void,
    ) {
        this.tui = tui;
        this.theme = theme;
        this.keybindings = keybindings;
        this.options = options;
        this.searchable = resolveSearchable(options);
        this.maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
        this.filteredItems = options.items;

        const activeIndex = options.items.findIndex((item) => item.active === true);

        if (activeIndex >= 0) {
            this.selectedIndex = activeIndex;
            this.ensureSelectedVisible();
        }

        this.finish = (value) => {
            if (this.closed) return;

            this.closed = true;
            this.dispose();
            done(value);
        };

        this.unsubscribeInput = observeTerminalInput(this.tui, (data) =>
            this.handleGlobalInput(data),
        );
    }

    setOverlayHandle(handle: OverlayHandle): void {
        this.overlayHandle = handle;
    }

    dispose(): void {
        this.unsubscribeInput?.();
        this.unsubscribeInput = undefined;
    }

    invalidate(): void {}

    private headerRowCount(): number {
        const headerLines = this.options.headerLines;
        if (headerLines === undefined || headerLines.length === 0) return 0;

        return headerLines.length + 1;
    }

    private itemStartRow(): number {
        return 1 + this.headerRowCount();
    }

    private ensureSelectedVisible(): void {
        if (this.filteredItems.length === 0) {
            this.selectedIndex = 0;
            this.scrollOffset = 0;
            return;
        }

        if (this.selectedIndex < this.scrollOffset) {
            this.scrollOffset = this.selectedIndex;
        } else if (this.selectedIndex >= this.scrollOffset + this.maxVisible) {
            this.scrollOffset = this.selectedIndex - this.maxVisible + 1;
        }

        const maxScroll = Math.max(0, this.filteredItems.length - this.maxVisible);
        this.scrollOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset));
    }

    private applyFilter(nextQuery: string): void {
        this.query = nextQuery;

        const trimmed = nextQuery.trim();
        if (trimmed.length === 0) {
            this.filteredItems = this.options.items;
        } else {
            this.filteredItems = fuzzyFilter([...this.options.items], trimmed, getSearchableText);
        }
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.hoveredIndex = undefined;
        this.pressedIndex = undefined;
    }

    private handleGlobalInput(data: string): { consume?: boolean } | undefined {
        if (this.closed) return undefined;

        if (isTerminalFocusOut(data)) {
            if (this.hoveredIndex !== undefined) {
                this.hoveredIndex = undefined;
                this.tui.requestRender();
            }

            return undefined;
        }

        const bounds = this.overlayHandle?.getBounds();
        if (bounds === undefined) return undefined;

        const packet = parseSgrMousePacket(data);
        if (packet === undefined) return undefined;

        const inside = containsPoint(
            { x: bounds.col, y: bounds.row, width: bounds.width, height: bounds.height },
            packet.x,
            packet.y,
        );
        if (inside) return undefined;

        if (packet.isMove) {
            if (this.hoveredIndex !== undefined) {
                this.hoveredIndex = undefined;
                this.tui.requestRender();
            }

            return undefined;
        }

        if (packet.isPress) {
            this.finish(undefined);
            return { consume: true };
        }

        return undefined;
    }

    private itemIndexAtRow(row: number): number | undefined {
        const startRow = this.itemStartRow();
        const visibleCount = Math.min(this.maxVisible, this.filteredItems.length);
        if (row < startRow || row >= startRow + visibleCount) return undefined;

        const index = this.scrollOffset + (row - startRow);
        if (index < 0 || index >= this.filteredItems.length) return undefined;

        return index;
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (this.closed) return undefined;

        if (event.type === "wheel" && event.wheelDelta !== undefined && event.wheelDelta !== 0) {
            const maxScroll = Math.max(0, this.filteredItems.length - this.maxVisible);
            if (maxScroll === 0) return { handled: true, render: false };

            let step = 1;
            if (event.wheelDelta < 0) step = -1;

            const nextOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset + step));
            if (nextOffset === this.scrollOffset) return { handled: true, render: false };

            this.scrollOffset = nextOffset;
            this.hoveredIndex = this.itemIndexAtRow(event.y);
            return { handled: true, render: true };
        }

        if (event.type === "move") {
            const nextHovered = this.itemIndexAtRow(event.y);
            if (nextHovered === this.hoveredIndex) return { handled: true, render: false };

            this.hoveredIndex = nextHovered;
            return { handled: true, render: true };
        }

        if (event.type === "press" && event.button === "left") {
            this.pressedIndex = this.itemIndexAtRow(event.y);
            return { handled: true, focus: true, render: false };
        }

        if (event.type === "click" && event.button === "left") {
            const targetIndex = this.pressedIndex ?? this.itemIndexAtRow(event.y);
            this.pressedIndex = undefined;

            if (targetIndex === undefined) return { handled: true, render: false };

            const item = this.filteredItems.at(targetIndex);
            if (item !== undefined) this.finish(item.value);

            return { handled: true };
        }

        return { handled: true, render: false };
    }

    handleInput(data: string): void {
        if (this.closed) return;

        if (this.keybindings.matches(data, "tui.select.cancel")) {
            this.finish(undefined);
            return;
        }

        if (this.keybindings.matches(data, "tui.select.confirm")) {
            const item = this.filteredItems.at(this.selectedIndex);
            if (item !== undefined) this.finish(item.value);

            return;
        }

        const count = this.filteredItems.length;
        if (this.keybindings.matches(data, "tui.select.up")) {
            if (count === 0) return;

            if (this.selectedIndex === 0) {
                this.selectedIndex = count - 1;
            } else {
                this.selectedIndex -= 1;
            }

            this.ensureSelectedVisible();

            return;
        }

        if (this.keybindings.matches(data, "tui.select.down")) {
            if (count === 0) return;

            this.selectedIndex = (this.selectedIndex + 1) % count;
            this.ensureSelectedVisible();

            return;
        }

        const pageIndex = getSelectPageIndex(
            this.keybindings,
            data,
            this.selectedIndex,
            count,
            this.maxVisible,
        );
        if (pageIndex !== undefined) {
            if (count === 0 || pageIndex === this.selectedIndex) return;

            this.selectedIndex = pageIndex;
            this.ensureSelectedVisible();

            return;
        }

        if (!this.searchable) return;

        if (matchesKey(data, "backspace")) {
            if (this.query.length === 0) return;

            const chars = Array.from(this.query);
            chars.pop();
            this.applyFilter(chars.join(""));

            return;
        }

        const printable = decodePrintableInput(data);
        if (printable !== undefined) {
            this.applyFilter(this.query + printable);
        }
    }

    private renderBorder(text: string): string {
        return this.theme.fg("borderMuted", text);
    }

    private renderRowLine(innerWidth: number, content: string): string {
        const truncated = truncateToWidth(content, innerWidth, "");
        const pad = Math.max(0, innerWidth - visibleWidth(truncated));
        return `${this.renderBorder("│")}${truncated}${" ".repeat(pad)}${this.renderBorder("│")}`;
    }

    private renderItemRow(item: PopoverItem<Value>, index: number, innerWidth: number): string {
        let marker = " ";
        if (item.active === true) marker = "●";

        const prefix = ` ${marker} `;
        const prefixWidth = visibleWidth(prefix);
        const rightPad = 1;
        const available = Math.max(1, innerWidth - prefixWidth - rightPad);
        let rawDetail = "";
        if (item.detail !== undefined && item.detail.length > 0) {
            rawDetail = item.detail;
        }

        const detailWidth = visibleWidth(rawDetail);
        let labelText = truncateToWidth(item.label, available, "…");
        let detailText = "";
        let gapWidth = 0;

        if (detailWidth > 0 && available > detailWidth + 4) {
            const maxLabelWidth = available - detailWidth - 2;
            labelText = truncateToWidth(item.label, maxLabelWidth, "…");
            detailText = rawDetail;
            gapWidth = Math.max(2, available - visibleWidth(labelText) - detailWidth);
        }

        const plainRow = `${prefix}${labelText}${" ".repeat(gapWidth)}${detailText}`;
        const trailingPad = Math.max(0, innerWidth - visibleWidth(plainRow));
        const fullPlainRow = `${plainRow}${" ".repeat(trailingPad)}`;

        if (index === this.selectedIndex) {
            const styled = this.theme.bg("selectedBg", this.theme.fg("text", fullPlainRow));
            return `${this.renderBorder("│")}${styled}${this.renderBorder("│")}`;
        }

        if (index === this.hoveredIndex) {
            const styled = styleHoverSegment(fullPlainRow, this.theme);
            return `${this.renderBorder("│")}${styled}${this.renderBorder("│")}`;
        }

        let styledMarker = " ";
        if (item.active === true) {
            styledMarker = this.theme.fg("accent", "●");
        }

        const styledLabel = this.theme.fg("text", labelText);
        let styledDetail = "";
        if (detailText.length > 0) {
            styledDetail = this.theme.fg("dim", detailText);
        }

        const styledRow = ` ${styledMarker} ${styledLabel}${" ".repeat(gapWidth)}${styledDetail}${" ".repeat(trailingPad)}`;
        return `${this.renderBorder("│")}${styledRow}${this.renderBorder("│")}`;
    }

    render(width: number): string[] {
        const safeWidth = Math.max(6, width);
        const innerWidth = safeWidth - 2;
        const lines: string[] = [];
        const titleText = truncateToWidth(
            ` ${this.options.title} `,
            Math.max(0, innerWidth - 2),
            "…",
        );
        const topDashCount = Math.max(0, innerWidth - 1 - visibleWidth(titleText));

        lines.push(
            `${this.renderBorder("╭─")}${this.theme.fg("accent", titleText)}${this.renderBorder(`${"─".repeat(topDashCount)}╮`)}`,
        );

        const headerLines = this.options.headerLines;
        if (headerLines !== undefined && headerLines.length > 0) {
            for (const headerLine of headerLines) {
                lines.push(this.renderRowLine(innerWidth, ` ${this.theme.fg("dim", headerLine)}`));
            }

            lines.push(this.renderBorder(`├${"─".repeat(innerWidth)}┤`));
        }

        if (this.filteredItems.length === 0) {
            const empty = this.options.emptyText ?? "No matches";
            lines.push(this.renderRowLine(innerWidth, ` ${this.theme.fg("dim", empty)}`));
        } else {
            const endIndex = Math.min(
                this.filteredItems.length,
                this.scrollOffset + this.maxVisible,
            );
            for (let index = this.scrollOffset; index < endIndex; index += 1) {
                const item = this.filteredItems.at(index);
                if (item !== undefined) {
                    lines.push(this.renderItemRow(item, index, innerWidth));
                }
            }
        }

        let footerHint = "";
        if (this.filteredItems.length > this.maxVisible) {
            footerHint = ` ${this.scrollOffset + 1}-${Math.min(this.filteredItems.length, this.scrollOffset + this.maxVisible)}/${this.filteredItems.length} `;
        }

        const clampedHint = truncateToWidth(footerHint, Math.max(0, innerWidth - 2), "");
        const bottomLeftCount = Math.max(0, innerWidth - visibleWidth(clampedHint) - 1);
        const bottomRightCount = Math.max(
            0,
            innerWidth - bottomLeftCount - visibleWidth(clampedHint),
        );

        lines.push(
            `${this.renderBorder(`╰${"─".repeat(bottomLeftCount)}`)}${this.theme.fg("dim", clampedHint)}${this.renderBorder(`${"─".repeat(bottomRightCount)}╯`)}`,
        );

        return lines;
    }
}

export async function openAnchoredPopover<Value>(
    ui: PopoverOverlayUi,
    options: AnchoredPopoverOptions<Value>,
): Promise<Value | undefined> {
    const desiredWidth = measureDesiredWidth(options);
    const maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
    let popover: AnchoredPopoverComponent<Value> | undefined;
    let activeTui: TUI | undefined;

    const resolveHeaderRows = (): number => {
        if (options.headerLines !== undefined && options.headerLines.length > 0) {
            return options.headerLines.length + 1;
        }

        return 0;
    };

    const resolveAvailHeight = (): number => {
        const termHeight = activeTui?.terminal.rows ?? 45;
        const marginBottom = Math.max(1, termHeight - options.anchor.row);
        return Math.max(1, termHeight - 1 - marginBottom);
    };

    const resolveOverlayOptions = (): OverlayOptions => {
        const termHeight = activeTui?.terminal.rows ?? 45;
        const marginBottom = Math.max(1, termHeight - options.anchor.row);
        const headerRows = resolveHeaderRows();
        const availHeight = Math.max(1, termHeight - 1 - marginBottom);
        const maxHeight = Math.max(
            1,
            Math.min(maxVisible + 2 + headerRows, termHeight - 2, availHeight),
        );

        return {
            anchor: "bottom-left",
            col: Math.max(0, options.anchor.col),
            margin: {
                top: 1,
                left: 0,
                right: 0,
                bottom: marginBottom,
            },
            width: desiredWidth,
            maxHeight,
        };
    };

    return ui.custom<Value | undefined>(
        (tui, theme, keybindings, done) => {
            activeTui = tui;
            const availVisible = Math.max(1, resolveAvailHeight() - 2 - resolveHeaderRows());
            const effectiveOptions = {
                ...options,
                maxVisible: Math.min(maxVisible, availVisible),
            };
            popover = new AnchoredPopoverComponent(tui, theme, keybindings, effectiveOptions, done);
            return popover;
        },
        {
            overlay: true,
            overlayOptions: resolveOverlayOptions,
            onHandle: (handle) => {
                popover?.setOverlayHandle(handle);
            },
        },
    );
}
