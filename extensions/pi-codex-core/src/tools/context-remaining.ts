import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { int, nullable, obj } from "@earendil-works/pi-schema";
import { usableContextWindow } from "../compaction/context-window.ts";
import type { CodexCoreConfig } from "../config/config.ts";

export const GET_CONTEXT_REMAINING_TOOL_NAME = "get_context_remaining";

function remainingTokens(
    ctx: ExtensionContext,
    compaction: CodexCoreConfig["compaction"],
): number | null {
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null || !Number.isFinite(usage.tokens) || usage.tokens < 0)
        return null;

    let limit = usableContextWindow(usage.contextWindow);
    if (limit === undefined) return null;

    if (compaction.enabled && compaction.auto) {
        const threshold = Math.floor((usage.contextWindow * compaction.thresholdPercent) / 100);
        limit = Math.min(limit, threshold);
    }

    return Math.max(0, limit - Math.ceil(usage.tokens));
}

export function registerContextRemainingTool(
    pi: ExtensionAPI,
    getConfig: () => CodexCoreConfig,
): void {
    pi.registerTool({
        name: GET_CONTEXT_REMAINING_TOOL_NAME,
        label: "Context remaining",
        description: "Get the remaining tokens in the current context window.",
        promptSnippet: "Check the remaining context token budget.",
        parameters: obj({}),
        outputSchema: obj({
            tokens_left: nullable(int({ minimum: 0 }), {
                description:
                    "Remaining tokens in the current context window, or null when unavailable.",
            }),
        }),
        executionMode: "parallel",
        async execute(_id, _params, _signal, _onUpdate, ctx) {
            const tokens = remainingTokens(ctx, getConfig().compaction);
            return {
                content: [
                    {
                        type: "text",
                        text: `You have ${tokens ?? "unknown"} tokens left in this context window.`,
                    },
                ],
                structuredContent: { tokens_left: tokens },
                details: undefined,
            };
        },
    });
}
