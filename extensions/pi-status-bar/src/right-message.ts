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

function getSafeRightMessageIntervalMs(config: RightMessagesConfig): number {
    if (Number.isFinite(config.intervalMs) && config.intervalMs > 0) return config.intervalMs;
    return DEFAULT_RIGHT_MESSAGES_CONFIG.intervalMs;
}

function getSafeScrollColumnIntervalMs(config: RightMessagesConfig): number {
    if (Number.isFinite(config.scrollColumnIntervalMs) && config.scrollColumnIntervalMs > 0) {
        return config.scrollColumnIntervalMs;
    }

    return DEFAULT_RIGHT_MESSAGES_CONFIG.scrollColumnIntervalMs;
}

function getSafeMinScrollCycles(config: RightMessagesConfig): number {
    if (Number.isFinite(config.minScrollCycles) && config.minScrollCycles > 0) {
        return config.minScrollCycles;
    }

    return DEFAULT_RIGHT_MESSAGES_CONFIG.minScrollCycles;
}

export function getRightMessageMinGap(): number {
    const config = getRightMessagesConfig();
    if (Number.isFinite(config.minGap) && config.minGap >= 0) return config.minGap;
    return DEFAULT_RIGHT_MESSAGES_CONFIG.minGap;
}

function getLongMessageCycleDurationMs(
    messageWidth: number,
    viewportWidth: number,
    config: RightMessagesConfig,
): number {
    return (Math.max(0, messageWidth - viewportWidth) + 1) * getSafeScrollColumnIntervalMs(config);
}

function getMessageDurationMs(
    message: string,
    viewportWidth: number,
    config: RightMessagesConfig,
): number {
    const intervalMs = getSafeRightMessageIntervalMs(config);
    const messageWidth = visibleWidth(message);
    if (messageWidth <= viewportWidth) return intervalMs;

    const cycleDurationMs = getLongMessageCycleDurationMs(messageWidth, viewportWidth, config);
    return (
        cycleDurationMs *
        Math.max(getSafeMinScrollCycles(config), Math.ceil(intervalMs / cycleDurationMs))
    );
}

type RightMessageRotation = {
    readonly durations: readonly number[];
    readonly totalDurationMs: number;
};

const rightMessageRotations = new WeakMap<RightMessagesConfig, Map<number, RightMessageRotation>>();

function getRightMessageRotation(
    config: RightMessagesConfig,
    viewportWidth: number,
): RightMessageRotation {
    let byViewportWidth = rightMessageRotations.get(config);
    if (byViewportWidth === undefined) {
        byViewportWidth = new Map();
        rightMessageRotations.set(config, byViewportWidth);
    }

    const cached = byViewportWidth.get(viewportWidth);
    if (cached !== undefined) return cached;

    const durations = config.messages.map((message) =>
        getMessageDurationMs(message, viewportWidth, config),
    );
    const rotation = {
        durations,
        totalDurationMs: durations.reduce((total, duration) => total + duration, 0),
    };
    byViewportWidth.set(viewportWidth, rotation);

    return rotation;
}

function selectRightMessage(
    config: RightMessagesConfig,
    elapsedMs: number,
    viewportWidth: number,
): SelectedRightMessage | undefined {
    if (!config.enabled || config.messages.length === 0 || viewportWidth <= 0) {
        return undefined;
    }

    const { durations, totalDurationMs } = getRightMessageRotation(config, viewportWidth);
    if (totalDurationMs <= 0) return undefined;

    let elapsedInRotation = elapsedMs % totalDurationMs;
    for (let index = 0; index < config.messages.length; index += 1) {
        const duration = durations[index] ?? 0;
        const message = config.messages.at(index);
        if (message === undefined) continue;
        if (elapsedInRotation < duration) return { elapsedMs: elapsedInRotation, message };

        elapsedInRotation -= duration;
    }

    const message = config.messages.at(0);
    if (message === undefined) return undefined;

    return { elapsedMs: 0, message };
}

function applyRightMessageStyle(message: string, config: RightMessagesConfig): string {
    let styled = message;
    if (config.dimmed) styled = `\x1b[2m${styled}\x1b[22m`;
    if (config.italic) styled = `\x1b[3m${styled}\x1b[23m`;

    return styled;
}

function renderRightMessageSegment(
    selected: SelectedRightMessage,
    viewportWidth: number,
    config: RightMessagesConfig,
): string {
    const messageWidth = visibleWidth(selected.message);
    if (messageWidth <= viewportWidth) return selected.message;

    const cycleDurationMs = getLongMessageCycleDurationMs(messageWidth, viewportWidth, config);
    const elapsedInCycle = selected.elapsedMs % cycleDurationMs;
    const offset = Math.min(
        Math.max(0, messageWidth - viewportWidth),
        Math.floor(elapsedInCycle / getSafeScrollColumnIntervalMs(config)),
    );
    return sliceByColumn(selected.message, offset, viewportWidth);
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

            if (index > 0) {
                if (remaining <= separatorWidth) break;

                parts.push(color(separator));
                remaining -= separatorWidth;
                offset += separatorWidth;
            }

            const rawText = sliceByColumn(segment.text, 0, remaining);
            const segWidth = visibleWidth(rawText);
            if (segWidth === 0) continue;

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

    const config = getRightMessagesConfig();
    const selected = selectRightMessage(config, elapsedMs, viewportWidth);
    if (selected === undefined) return undefined;

    const segment = renderRightMessageSegment(selected, viewportWidth, config);
    const width = visibleWidth(segment);
    if (width === 0) return undefined;

    return { text: color(applyRightMessageStyle(segment, config)), width };
}
