import { codexModelRequestProfile, codexReasoningEffortForRequest } from "./models.ts";
import { buildResponsesLitePrefix } from "./responses-lite-prefix.ts";
import {
    isJsonArray,
    JsonArrayDecoder,
    JsonObjectDecoder,
    JsonStringDecoder,
} from "../compaction/responses-input.ts";
import type { JsonObject, JsonValue } from "../compaction/types.ts";

type JsonObjectConstruction = Record<string, JsonValue | undefined>;

export const CODEX_RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";
export const CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY =
    "ws_request_header_x_openai_internal_codex_responses_lite";

export function rewriteCodexResponsesPayload(
    payload: unknown,
    sessionId: string,
    expectedModelId?: string,
): JsonObject | undefined {
    const request = JsonObjectDecoder.decode(payload);
    if (!request) return undefined;

    const model = JsonStringDecoder.decode(request.model);
    const requestInput = JsonArrayDecoder.decode(request.input);
    if (model === undefined || requestInput === undefined) return undefined;
    if (expectedModelId !== undefined && model !== expectedModelId) return undefined;

    const profile = codexModelRequestProfile(model);
    if (!profile?.useResponsesLite) return undefined;

    const rewrittenInput = requestInput.map(stripInputImageDetail);
    const alreadyUsesLiteLayout = isAdditionalToolsItem(rewrittenInput[0]);
    const tools = JsonArrayDecoder.decode(request.tools) ?? [];
    const instructions = JsonStringDecoder.decode(request.instructions) ?? "";
    const input = alreadyUsesLiteLayout
        ? rewrittenInput
        : [...buildResponsesLitePrefix(sessionId, tools, instructions), ...rewrittenInput];
    const clientMetadata = JsonObjectDecoder.decode(request.client_metadata) ?? {};
    const reasoning = responsesLiteReasoning(
        request.reasoning,
        profile.defaultReasoningEffort,
        model,
    );

    const rewritten = omitJsonObjectKeys(
        request,
        new Set([
            "instructions",
            "tools",
            "input",
            "parallel_tool_calls",
            "reasoning",
            "client_metadata",
            "service_tier",
        ]),
    );

    const result: JsonObjectConstruction = {};
    for (const [key, value] of Object.entries(rewritten)) result[key] = value;
    result.input = input;
    result.parallel_tool_calls = false;
    result.reasoning = reasoning;
    result.client_metadata = {
        ...clientMetadata,
        [CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY]: "true",
    };
    if (request.service_tier === "priority") result.service_tier = "priority";

    return result;
}

export function applyFastMode(
    payload: unknown,
    expectedModelId: string | undefined,
): JsonObject | undefined {
    const request = JsonObjectDecoder.decode(payload);
    if (!request || request.model !== expectedModelId) return undefined;
    if (!codexModelRequestProfile(expectedModelId)?.supportsPriorityServiceTier) return undefined;
    if (request.service_tier === "priority") return undefined;

    return { ...request, service_tier: "priority" };
}

export function omitReasoningSummary(
    payload: unknown,
    expectedModelId?: string,
): JsonObject | undefined {
    const request = JsonObjectDecoder.decode(payload);
    if (!request) return undefined;

    const model = JsonStringDecoder.decode(request.model);
    if (model === undefined) return undefined;
    if (expectedModelId !== undefined && model !== expectedModelId) return undefined;

    const reasoning = JsonObjectDecoder.decode(request.reasoning);
    if (!reasoning || !Object.hasOwn(reasoning, "summary")) return undefined;

    return { ...request, reasoning: omitJsonObjectKeys(reasoning, new Set(["summary"])) };
}

function responsesLiteReasoning(
    value: JsonValue | undefined,
    defaultEffort: string | undefined,
    modelId: string,
): JsonObject {
    const current = JsonObjectDecoder.decode(value) ?? {};
    const currentEffort = JsonStringDecoder.decode(current.effort)?.trim();
    const effort =
        currentEffort && currentEffort.length > 0
            ? codexReasoningEffortForRequest(currentEffort, modelId)
            : defaultEffort;
    const currentSummary = JsonStringDecoder.decode(current.summary);
    const summary = currentSummary === "none" ? undefined : currentSummary;
    const reasoning: JsonObjectConstruction = omitJsonObjectKeys(
        current,
        new Set(["effort", "summary", "context"]),
    );
    if (effort) reasoning.effort = effort;
    if (summary) reasoning.summary = summary;
    reasoning.context = "all_turns";
    return reasoning;
}

function stripInputImageDetail(value: JsonValue): JsonValue {
    if (isJsonArray(value)) {
        let stripped: JsonValue[] | undefined;
        let index = 0;
        for (const item of value) {
            const next = stripInputImageDetail(item);
            if (stripped === undefined && next !== item) stripped = value.slice(0, index);
            stripped?.push(next);
            index += 1;
        }

        return stripped ?? value;
    }

    const record = JsonObjectDecoder.decode(value);
    if (!record) return value;

    let stripped: JsonObjectConstruction | undefined;
    const entries = Object.entries(record);
    let index = 0;
    for (const [key, item] of entries) {
        const omitted = record.type === "input_image" && key === "detail";
        let next = item;
        if (!omitted && item !== undefined) next = stripInputImageDetail(item);

        if (stripped === undefined && (omitted || next !== item)) {
            stripped = Object.fromEntries(entries.slice(0, index));
        }

        if (stripped !== undefined && !omitted) stripped[key] = next;
        index += 1;
    }

    return stripped ?? record;
}

function isAdditionalToolsItem(value: JsonValue | undefined): boolean {
    return JsonObjectDecoder.decode(value)?.type === "additional_tools";
}

function omitJsonObjectKeys(object: JsonObject, excluded: ReadonlySet<string>): JsonObject {
    const filtered: JsonObjectConstruction = {};
    for (const [key, value] of Object.entries(object)) {
        if (!excluded.has(key)) filtered[key] = value;
    }

    return filtered;
}
