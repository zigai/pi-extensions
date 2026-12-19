import type { FooterModel } from "./footer-model.ts";

const STANDARD_THINKING_LEVELS = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;

const STANDARD_THINKING_RANK = new Map<string, number>(
    STANDARD_THINKING_LEVELS.map((level, index) => [level, index]),
);

const DEFAULT_THINKING_FILL = new Map<string, number>([
    ["off", 0],
    ["minimal", 0],
    ["low", 1],
    ["medium", 2],
    ["high", 3],
    ["xhigh", 4],
    ["max", 5],
    ["auto", 0],
]);

type ThinkingCapabilityModel = Pick<FooterModel, "reasoning" | "thinkingLevelMap">;

export function getSupportedThinkingLevels(
    model: ThinkingCapabilityModel | undefined,
): readonly string[] | undefined {
    if (model === undefined) return undefined;
    if (model.reasoning === undefined && model.thinkingLevelMap === undefined) return undefined;
    if (model.reasoning === false) return ["off"];

    const map = model.thinkingLevelMap;

    return STANDARD_THINKING_LEVELS.filter((level) => {
        const mapped = map?.[level];
        if (mapped === null) return false;
        if (level === "xhigh" || level === "max") return mapped !== undefined;

        return true;
    });
}

function formatMeter(filled: number, total: number, level: string): string {
    return `${"■".repeat(filled)}${"□".repeat(total - filled)} ${level}`;
}

/** Renders an adaptive square meter sized to the active model's supported thinking levels. */
export function thinkingDisplay(level: string, model?: ThinkingCapabilityModel): string {
    const supported = getSupportedThinkingLevels(model);
    if (supported === undefined) {
        const filled = DEFAULT_THINKING_FILL.get(level);
        if (filled === undefined) return level;
        return formatMeter(filled, 5, level);
    }

    const activeLevels = supported.filter((candidate) => candidate !== "off");
    const total = activeLevels.length;
    if (total === 0) return level;

    if (level === "off" || level === "auto") {
        return formatMeter(0, total, level);
    }

    const exactIndex = activeLevels.indexOf(level);
    if (exactIndex >= 0) {
        return formatMeter(exactIndex + 1, total, level);
    }

    const standardRank = STANDARD_THINKING_RANK.get(level);
    if (standardRank === undefined) return level;

    let filled = 0;
    for (const candidate of activeLevels) {
        const candidateRank = STANDARD_THINKING_RANK.get(candidate);
        if (candidateRank !== undefined && candidateRank <= standardRank) {
            filled += 1;
        }
    }

    return formatMeter(filled, total, level);
}
