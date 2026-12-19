import { type JsonValue } from "../../json-value.ts";
import type { CodePreview } from "../../rendering/streaming/presentation.ts";
import { renderGlowupOutput } from "../../rendering/output.ts";
import {
    getPierreDiffPayloadFromDetails,
    renderPierreDiff,
    type PierreDiffRenderContext,
} from "../../rendering/diff/pierre-renderer.ts";
import { type ToolLabelMode } from "../../rendering/status-labels.ts";
import { normalizedWriteArgs, textOutput } from "./arguments.ts";
import {
    diffRenderLimits,
    markMutationResultRendered,
    mutationLabelColumnWidth,
    type BuiltInRenderContext,
    type BuiltInRenderTheme,
    type BuiltInResultOptions,
    type TextResult,
} from "./context.ts";
import { type MutationSettings } from "../../rendering/preview-settings.ts";
import { renderExpandableSection, sectionContent } from "../section-expansion.ts";
import {
    renderSuccessfulWriteResultFallback,
    renderWriteCallPreview,
    type WriteCallContext,
} from "./write-preview.ts";

export function renderWriteCall(
    args: JsonValue | undefined,
    theme: BuiltInRenderTheme,
    context: BuiltInRenderContext,
    options: {
        readonly labelMode: ToolLabelMode;
        readonly movingViewport: boolean;
        readonly mutationSettings: MutationSettings;
        readonly streamCode?: CodePreview;
    },
) {
    const labelColumnWidth = mutationLabelColumnWidth(context, options.labelMode);

    const writeContext: WriteCallContext =
        labelColumnWidth === undefined
            ? {
                  ...context,
                  labelMode: options.labelMode,
                  movingViewport: options.movingViewport,
                  mutationSettings: options.mutationSettings,
              }
            : {
                  ...context,
                  labelMode: options.labelMode,
                  movingViewport: options.movingViewport,
                  mutationSettings: options.mutationSettings,
                  mutationLabelColumnWidth: labelColumnWidth,
              };

    const writeArgs = normalizedWriteArgs(args);
    const previousComponent = sectionContent(context.lastComponent);

    return renderExpandableSection(context, "call", (expanded, probe) => {
        const sectionContext: WriteCallContext = {
            ...writeContext,
            expanded,
            lastComponent: previousComponent,
            ...(options.streamCode !== undefined && { streamCode: options.streamCode }),
        };
        if (!probe) {
            return renderWriteCallPreview(writeArgs, theme, sectionContext);
        }

        const {
            invalidate: _invalidate,
            lastComponent: _previous,
            ...probeContext
        } = sectionContext;
        return renderWriteCallPreview(writeArgs, theme, probeContext);
    });
}

export function renderWriteResult(
    result: TextResult,
    options: BuiltInResultOptions,
    theme: BuiltInRenderTheme,
    context: BuiltInRenderContext,
    mutationSettings: MutationSettings,
) {
    if (!options.isPartial) {
        markMutationResultRendered(context);
    }

    const pierrePayload = !context.isError
        ? getPierreDiffPayloadFromDetails(result.details, diffRenderLimits(mutationSettings))
        : undefined;
    if (!pierrePayload && !context.isError) {
        const fallback = renderSuccessfulWriteResultFallback(normalizedWriteArgs(context.args));
        if (fallback !== undefined) {
            return fallback;
        }
    }

    const previousComponent = sectionContent(context.lastComponent);

    return renderExpandableSection(
        { ...context, expanded: options.expanded },
        "result",
        (expanded, probe) => {
            if (pierrePayload) {
                let pierreContext: PierreDiffRenderContext = {
                    lastComponent: previousComponent,
                    toolCallId: context.toolCallId,
                };
                if (probe) {
                    pierreContext = { lastComponent: undefined, toolCallId: context.toolCallId };
                } else {
                    pierreContext = { ...pierreContext, invalidate: context.invalidate };
                }

                return renderPierreDiff(
                    pierrePayload,
                    theme,
                    { expanded, mutationSettings, expandedRows: "full" },
                    pierreContext,
                );
            }

            return renderGlowupOutput(theme, textOutput(result), {
                expanded: expanded || (!context.isError && mutationSettings.defaultView === "full"),
                mode: "head",
                maxPreviewLines: 5,
            });
        },
    );
}
