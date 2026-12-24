import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { hasChromeItemAction, styleHoverSegment } from "@zigai/pi-tui-mouse";

import { DEFAULT_RIGHT_MESSAGES_CONFIG, type RightMessagesConfig } from "./settings.ts";
import { getStatusBarSnapshot, type StatusBarSegmentSnapshot } from "./status-bar-api.ts";

const RIGHT_MESSAGES_CONFIG_KEY = Symbol.for("zigai.pi-status-bar.right-messages-config");

type RightMessageState = typeof globalThis & {
    [RIGHT_MESSAGES_CONFIG_KEY]?: RightMessagesConfig;
};

const rightMessageState: RightMessageState = globalThis;

type SelectedRightMessage = {
    readonly elapsedMs: number;
    readonly message: string;
};

export type RenderedRightSegmentSpan = {
    readonly id: string;
    readonly offset: number;
    readonly width: number;
    readonly interactive: boolean;
};

export type RenderedRightMessage = {
    readonly text: string;
    readonly width: number;
    readonly segments?: readonly RenderedRightSegmentSpan[];
};

function getRightMessagesConfig(): RightMessagesConfig {
    return rightMessageState[RIGHT_MESSAGES_CONFIG_KEY] ?? DEFAULT_RIGHT_MESSAGES_CONFIG;
}

export function setRightMessagesConfig(config: RightMessagesConfig): void {
    rightMessageState[RIGHT_MESSAGES_CONFIG_KEY] = config;
}

type RightMessageRotation = {
    readonly durations: readonly number[];
    readonly totalDurationMs: number;
};

class RightMessageRotator {
    readonly minGap: number;
    private readonly enabled: boolean;
    private readonly intervalMs: number;
    private readonly minScrollCycles: number;
    private readonly scrollColumnIntervalMs: number;
    private readonly dimmed: boolean;
    private readonly italic: boolean;
    private readonly messages: readonly string[];
    private readonly rotations = new Map<number, RightMessageRotation>();

    constructor(config: RightMessagesConfig) {
        this.enabled = config.enabled;
        this.messages = config.messages;
        this.dimmed = config.dimmed;
        this.italic = config.italic;
        this.intervalMs = DEFAULT_RIGHT_MESSAGES_CONFIG.intervalMs;
        if (Number.isFinite(config.intervalMs) && config.intervalMs > 0) {
            this.intervalMs = config.intervalMs;
        }

        this.scrollColumnIntervalMs = DEFAULT_RIGHT_MESSAGES_CONFIG.scrollColumnIntervalMs;
        if (Number.isFinite(config.scrollColumnIntervalMs) && config.scrollColumnIntervalMs > 0) {
            this.scrollColumnIntervalMs = config.scrollColumnIntervalMs;
        }

        this.minScrollCycles = DEFAULT_RIGHT_MESSAGES_CONFIG.minScrollCycles;
        if (Number.isFinite(config.minScrollCycles) && config.minScrollCycles > 0) {
            this.minScrollCycles = config.minScrollCycles;
        }

        this.minGap = DEFAULT_RIGHT_MESSAGES_CONFIG.minGap;
        if (Number.isFinite(config.minGap) && config.minGap >= 0) {
            this.minGap = config.minGap;
        }
    }

    render(elapsedMs: number, viewportWidth: number): string | undefined {
        const selected = this.select(elapsedMs, viewportWidth);
        if (selected === undefined) return undefined;

        const segment = this.sliceSegment(selected, viewportWidth);
        if (visibleWidth(segment) === 0) return undefined;

        return this.applyStyle(segment);
    }

    private cycleDurationMs(messageWidth: number, viewportWidth: number): number {
        return (Math.max(0, messageWidth - viewportWidth) + 1) * this.scrollColumnIntervalMs;
    }

    private messageDurationMs(message: string, viewportWidth: number): number {
        const messageWidth = visibleWidth(message);
        if (messageWidth <= viewportWidth) return this.intervalMs;

        const cycleDurationMs = this.cycleDurationMs(messageWidth, viewportWidth);
        return (
            cycleDurationMs *
            Math.max(this.minScrollCycles, Math.ceil(this.intervalMs / cycleDurationMs))
        );
    }

    private getRotation(viewportWidth: number): RightMessageRotation {
        const cached = this.rotations.get(viewportWidth);
        if (cached !== undefined) return cached;

        const durations = this.messages.map((message) =>
            this.messageDurationMs(message, viewportWidth),
        );
        const rotation = {
            durations,
            totalDurationMs: durations.reduce((total, durationMs) => total + durationMs, 0),
        };
        this.rotations.set(viewportWidth, rotation);

        return rotation;
    }

    private select(elapsedMs: number, viewportWidth: number): SelectedRightMessage | undefined {
        if (!this.enabled || this.messages.length === 0 || viewportWidth <= 0) {
            return undefined;
        }

        const { durations, totalDurationMs } = this.getRotation(viewportWidth);
        if (totalDurationMs <= 0) return undefined;

        let elapsedInRotation = elapsedMs % totalDurationMs;
        for (let index = 0; index < this.messages.length; index += 1) {
            const durationMs = durations[index] ?? 0;
            const message = this.messages.at(index);
            if (message === undefined) continue;
            if (elapsedInRotation < durationMs) return { elapsedMs: elapsedInRotation, message };

            elapsedInRotation -= durationMs;
        }

        const message = this.messages.at(0);
        if (message === undefined) return undefined;

        return { elapsedMs: 0, message };
    }

    private sliceSegment(selected: SelectedRightMessage, viewportWidth: number): string {
        const messageWidth = visibleWidth(selected.message);
        if (messageWidth <= viewportWidth) return selected.message;

        const cycleDurationMs = this.cycleDurationMs(messageWidth, viewportWidth);
        const elapsedInCycle = selected.elapsedMs % cycleDurationMs;
        const offset = Math.min(
            Math.max(0, messageWidth - viewportWidth),
            Math.floor(elapsedInCycle / this.scrollColumnIntervalMs),
        );
        return sliceByColumn(selected.message, offset, viewportWidth);
    }

    private applyStyle(message: string): string {
        let styled = message;
        if (this.dimmed) styled = `\x1b[2m${styled}\x1b[22m`;
        if (this.italic) styled = `\x1b[3m${styled}\x1b[23m`;

        return styled;
    }
}

let cachedRotator: { config: RightMessagesConfig; rotator: RightMessageRotator } | undefined;

function getRightMessageRotator(): RightMessageRotator {
    const config = getRightMessagesConfig();
    if (cachedRotator?.config !== config) {
        cachedRotator = { config, rotator: new RightMessageRotator(config) };
    }

    return cachedRotator.rotator;
}

export function getRightMessageMinGap(): number {
    return getRightMessageRotator().minGap;
}

function applySegmentStyle(segment: StatusBarSegmentSnapshot): string {
    let styled = segment.text;
    if (segment.dimmed) styled = `\x1b[2m${styled}\x1b[22m`;
    if (segment.italic) styled = `\x1b[3m${styled}\x1b[23m`;

    return styled;
}

function selectActiveRightStatusSegments(): readonly StatusBarSegmentSnapshot[] {
    return getStatusBarSnapshot().segments.filter((segment) => segment.states.includes("active"));
}

export function renderRightMessage(
    elapsedMs: number,
    viewportWidth: number,
    color: (text: string) => string,
    hoveredSegmentId?: string,
): RenderedRightMessage | undefined {
    const activeSegments = selectActiveRightStatusSegments();
    if (activeSegments.length > 0) {
        const separator = " · ";
        const separatorWidth = visibleWidth(separator);
        const parts: string[] = [];
        const spans: RenderedRightSegmentSpan[] = [];
        let remaining = viewportWidth;
        let offset = 0;

        for (let index = 0; index < activeSegments.length; index += 1) {
            const segment = activeSegments.at(index);
            if (segment === undefined || remaining <= 0) break;

            const needsSeparator = offset > 0;
            let segmentBudget = remaining;
            if (needsSeparator) {
                if (remaining <= separatorWidth) break;
                segmentBudget = remaining - separatorWidth;
            }

            const rawText = sliceByColumn(segment.text, 0, segmentBudget);
            const segWidth = visibleWidth(rawText);
            if (segWidth === 0) continue;

            if (needsSeparator) {
                parts.push(color(separator));
                remaining -= separatorWidth;
                offset += separatorWidth;
            }

            const interactive = hasChromeItemAction(segment.action);
            if (interactive && hoveredSegmentId === segment.id) {
                parts.push(styleHoverSegment(rawText, undefined));
            } else {
                parts.push(
                    color(
                        applySegmentStyle({
                            ...segment,
                            text: rawText,
                        }),
                    ),
                );
            }

            spans.push({
                id: segment.id,
                offset,
                width: segWidth,
                interactive,
            });
            remaining -= segWidth;
            offset += segWidth;
        }

        if (offset === 0) return undefined;

        return {
            text: parts.join(""),
            width: offset,
            segments: spans,
        };
    }

    const rendered = getRightMessageRotator().render(elapsedMs, viewportWidth);
    if (rendered === undefined) return undefined;

    return { text: color(rendered), width: visibleWidth(rendered) };
}
