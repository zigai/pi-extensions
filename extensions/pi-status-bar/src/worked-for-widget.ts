import type {
    CustomEntry,
    ExtensionContext,
    SessionEntry,
    Theme,
} from "@earendil-works/pi-coding-agent";
import {
    truncateToWidth,
    visibleWidth,
    type Component,
    type TUI,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
    createHoverController,
    hasChromeItemAction,
    hitTest,
    styleHoverSegment,
    type HitRect,
    type HoverController,
    type HoverStyleTheme,
    type PopoverAnchor,
} from "@zigai/pi-tui-mouse";

import { getStatusBarSnapshot, type StatusBarSegmentSnapshot } from "./status-bar-api.ts";

export const WIDGET_KEY = "pi-status-bar.worked-for";
export const WORKED_FOR_STATE_ENTRY = "pi-status-bar.worked-for";

export type WorkedForSegmentClickHandler = (segmentId: string, anchor: PopoverAnchor) => void;

export type WorkedForWidgetInteraction = {
    readonly interactiveMouse: boolean;
    readonly onSegmentClick?: WorkedForSegmentClickHandler;
};

type WorkedForWidgetAnchorLookup = {
    getSegmentAnchor(segmentId: string): PopoverAnchor | undefined;
};

type StatusBarWidgetTheme = HoverStyleTheme & Pick<Theme, "fg">;

type StatusBarWidgetFactory = (
    tui: TUI,
    theme: StatusBarWidgetTheme,
) => Component & { dispose?(): void };

export type WorkedForState = {
    readonly durationMs: number;
    readonly tokensPerSecond?: number;
};

export type WorkedForWidgetContext = Pick<ExtensionContext, "hasUI"> & {
    ui: {
        setWidget(key: string, content: StatusBarWidgetFactory | undefined): void;
    };
};

export class WorkedForWidgetController {
    private static readonly owners = new WeakMap<object, WorkedForWidgetController>();
    private signatures = new WeakMap<object, string>();
    private anchors = new WeakMap<object, WorkedForWidgetAnchorLookup>();

    resetCache(): void {
        this.signatures = new WeakMap<object, string>();
        this.anchors = new WeakMap<object, WorkedForWidgetAnchorLookup>();
    }

    getSegmentAnchor(ctx: WorkedForWidgetContext, segmentId: string): PopoverAnchor | undefined {
        return this.anchors.get(ctx.ui)?.getSegmentAnchor(segmentId);
    }

    clear(ctx: WorkedForWidgetContext): void {
        if (!ctx.hasUI) return;

        this.signatures.delete(ctx.ui);
        this.anchors.delete(ctx.ui);

        const owner = WorkedForWidgetController.owners.get(ctx.ui);
        if (owner !== undefined && owner !== this) return;

        WorkedForWidgetController.owners.delete(ctx.ui);
        ctx.ui.setWidget(WIDGET_KEY, undefined);
    }

    set(
        ctx: WorkedForWidgetContext,
        workedForText?: string,
        tokensPerSecond?: number,
        interaction?: WorkedForWidgetInteraction,
    ): void {
        if (!ctx.hasUI) return;

        const snapshot = getStatusBarSnapshot();
        if (!snapshot.idle.visible) {
            this.clear(ctx);
            return;
        }

        const interactiveMouse = interaction?.interactiveMouse ?? false;
        const idleSegments: readonly StatusBarSegmentSnapshot[] = snapshot.segments.filter(
            (segment) => segment.states.includes("idle"),
        );
        const idleSegmentSignature = idleSegments
            .map(
                (segment) =>
                    `${segment.id}:${segment.text}:${String(hasChromeItemAction(segment.action))}`,
            )
            .join("\0");

        let nextSignature: string | undefined;

        if (
            snapshot.idle.text !== undefined ||
            idleSegments.length > 0 ||
            (workedForText !== undefined &&
                workedForText.length > 0 &&
                snapshot.idle.showLastRunSummary)
        ) {
            nextSignature = `${snapshot.idle.text ?? ""}\0${idleSegmentSignature}\0${workedForText ?? ""}\0${tokensPerSecond ?? ""}\0${String(snapshot.idle.showLastRunSummary)}\0${String(snapshot.idle.showTokensPerSecond)}\0${String(interactiveMouse)}`;
        }

        if (
            nextSignature === this.signatures.get(ctx.ui) &&
            (nextSignature === undefined || WorkedForWidgetController.owners.get(ctx.ui) === this)
        ) {
            return;
        }

        if (nextSignature === undefined) {
            this.clear(ctx);
            return;
        }

        WorkedForWidgetController.owners.set(ctx.ui, this);
        this.signatures.set(ctx.ui, nextSignature);

        ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
            const hasAnyInteractiveSegment =
                interactiveMouse &&
                idleSegments.some((segment) => hasChromeItemAction(segment.action));
            let hoverController: HoverController | undefined;
            if (hasAnyInteractiveSegment) {
                hoverController = createHoverController({
                    tui,
                    clearOnWheel: false,
                });
            }

            let lastHitZones: HitRect[] = [];
            let lastScreenY: number | undefined;

            this.anchors.set(ctx.ui, {
                getSegmentAnchor(segmentId: string): PopoverAnchor | undefined {
                    const match = lastHitZones.find((zone) => zone.id === segmentId);
                    if (match === undefined) return undefined;

                    const row = lastScreenY ?? Math.max(0, tui.terminal.rows - 4);
                    return { col: match.x, row, width: match.width };
                },
            });

            return {
                dispose() {
                    hoverController?.dispose();
                },
                handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
                    if (!hasAnyInteractiveSegment || hoverController === undefined)
                        return undefined;

                    lastScreenY = event.screenY;

                    if (event.type === "move") {
                        return hoverController.handleMove(event, lastHitZones);
                    }

                    if (event.type === "click" && event.button === "left") {
                        const hit = hitTest(lastHitZones, event.x, event.y);
                        if (hit === undefined) return undefined;

                        hoverController.clear();
                        interaction?.onSegmentClick?.(hit.id, {
                            col: event.screenX - event.x + hit.x,
                            row: event.screenY,
                            width: hit.width,
                        });

                        return { handled: true, render: true };
                    }

                    return undefined;
                },
                render(width: number): string[] {
                    if (width <= 0) {
                        lastHitZones = [];
                        return [""];
                    }

                    const parts: string[] = [];
                    if (snapshot.idle.text !== undefined) {
                        parts.push(snapshot.idle.text);
                    }

                    if (snapshot.idle.showLastRunSummary && workedForText !== undefined) {
                        let summary = `Worked for ${workedForText}.`;
                        if (
                            snapshot.idle.showTokensPerSecond &&
                            tokensPerSecond !== undefined &&
                            Number.isFinite(tokensPerSecond) &&
                            tokensPerSecond > 0
                        ) {
                            summary = `${summary} [${tokensPerSecond.toFixed(1)} tok/s]`;
                        }

                        parts.push(summary);
                    }

                    const text = parts.join(" · ");
                    if (idleSegments.length === 0) {
                        lastHitZones = [];

                        const truncated = truncateToWidth(text, Math.max(0, width - 1), "");
                        return [theme.fg("dim", ` ${truncated}`)];
                    }

                    const available = Math.max(0, width - 2);
                    const hoveredId = hoverController?.hoveredId;
                    const separator = " · ";
                    const separatorWidth = visibleWidth(separator);
                    const plainRight = idleSegments.map((segment) => segment.text).join(separator);
                    const clampedRightWidth = Math.min(available, visibleWidth(plainRight));
                    const left = truncateToWidth(
                        text,
                        Math.max(0, available - clampedRightWidth - 2),
                        "",
                    );
                    const leftWidth = visibleWidth(left);
                    const gap = Math.max(0, available - leftWidth - clampedRightWidth);
                    const rightStartX = 1 + leftWidth + gap;
                    const renderedRightParts: string[] = [];
                    const nextHitZones: HitRect[] = [];
                    let remaining = available;
                    let cursorX = rightStartX;

                    for (let index = 0; index < idleSegments.length; index += 1) {
                        const segment = idleSegments.at(index);
                        if (segment === undefined || remaining <= 0) break;

                        const needsSeparator = renderedRightParts.length > 0;
                        let segmentBudget = remaining;
                        if (needsSeparator) {
                            if (remaining <= separatorWidth) break;
                            segmentBudget = remaining - separatorWidth;
                        }

                        const clampedText = truncateToWidth(segment.text, segmentBudget, "");
                        const segWidth = visibleWidth(clampedText);
                        if (segWidth === 0) continue;

                        if (needsSeparator) {
                            renderedRightParts.push(theme.fg("dim", separator));
                            remaining -= separatorWidth;
                            cursorX += separatorWidth;
                        }

                        if (hasAnyInteractiveSegment && hasChromeItemAction(segment.action)) {
                            nextHitZones.push({
                                id: segment.id,
                                x: cursorX,
                                y: 0,
                                width: segWidth,
                                height: 1,
                            });
                        }

                        if (hoveredId === segment.id) {
                            renderedRightParts.push(styleHoverSegment(clampedText, theme));
                        } else {
                            renderedRightParts.push(theme.fg("dim", clampedText));
                        }

                        remaining -= segWidth;
                        cursorX += segWidth;
                    }

                    lastHitZones = nextHitZones;
                    return [
                        `${theme.fg("dim", ` ${left}${" ".repeat(gap)}`)}${renderedRightParts.join("")}`,
                    ];
                },
                invalidate() {},
            };
        });
    }
}

type WorkedForEntryData = CustomEntry["data"];

function isWorkedForState(data: WorkedForEntryData): data is WorkedForState {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
        return false;
    }

    if (
        !("durationMs" in data) ||
        typeof data.durationMs !== "number" ||
        !Number.isFinite(data.durationMs) ||
        data.durationMs < 0
    ) {
        return false;
    }

    if (!("tokensPerSecond" in data) || data.tokensPerSecond === undefined) {
        return true;
    }

    return (
        typeof data.tokensPerSecond === "number" &&
        Number.isFinite(data.tokensPerSecond) &&
        data.tokensPerSecond > 0
    );
}

function parseWorkedForState(data: WorkedForEntryData): WorkedForState | undefined {
    if (!isWorkedForState(data)) return undefined;

    if (data.tokensPerSecond === undefined) {
        return { durationMs: data.durationMs };
    }

    return { durationMs: data.durationMs, tokensPerSecond: data.tokensPerSecond };
}

export function getWorkedForStateFromBranch(context: {
    readonly sessionManager: { getBranch(): readonly SessionEntry[] };
}): WorkedForState | undefined {
    const branch = context.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = branch[index];
        if (entry.type !== "custom" || entry.customType !== WORKED_FOR_STATE_ENTRY) {
            continue;
        }

        const parsed = parseWorkedForState(entry.data);
        if (parsed !== undefined) return parsed;
    }

    return undefined;
}

export function formatDuration(ms: number): string {
    const wholeSeconds = Math.max(0, Math.round(ms / 1000));
    if (wholeSeconds < 60) return `${wholeSeconds}s`;

    const minutes = Math.floor(wholeSeconds / 60);
    const remainingSeconds = wholeSeconds % 60;
    if (minutes < 60) return `${minutes}m ${remainingSeconds.toString().padStart(2, "0")}s`;

    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    return `${hours}h ${remainingMinutes.toString().padStart(2, "0")}m`;
}
