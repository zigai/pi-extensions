import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexModelRequestProfile, codexReasoningEffortForRequest } from "../codex/models.ts";
import { buildResponsesLitePrefix } from "../codex/responses-lite-prefix.ts";
import { imageDimensionsFromBytes } from "../images/metadata.ts";
import { CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY } from "../codex/responses-compat.ts";
import type { CodexCoreConfig } from "../config/config.ts";
import {
    isJsonArray,
    isRemoteCompactionOutputItem,
    JsonObjectDecoder,
    JsonStringDecoder,
    sanitizeSurrogates,
    textFromResponsesContent,
} from "./responses-input.ts";
import { usableContextWindow } from "./context-window.ts";
import type { CodexTokenizer } from "./tokenizer.ts";
import { NATIVE_COMPACTION_SHIM_SUMMARY } from "./messages.ts";
import type {
    JsonObject,
    JsonValue,
    ProviderRequestTemplate,
    RemoteCompactionReasoning,
    RemoteCompactionV2Request,
    ResponsesInputItem,
    ResponsesTool,
    ShrinkRemoteCompactionRequestResult,
    TokenEstimateCache,
} from "./types.ts";

const RETAINED_MESSAGE_TOKEN_BUDGET = 64_000;

const TRUNCATED_TOOL_OUTPUT_MESSAGE =
    "Output exceeded the available model context and was truncated";

const TOKEN_ESTIMATE_CACHE_TEXT_MAX_CHARS = 8 * 1024;
const APPROX_BYTES_PER_TOKEN = 4;
const REASONING_ENCRYPTION_OVERHEAD_BYTES = 650;
const RESIZED_IMAGE_BYTES_ESTIMATE = 7_373;
const RESIZED_IMAGE_TOKEN_ESTIMATE = Math.ceil(
    RESIZED_IMAGE_BYTES_ESTIMATE / APPROX_BYTES_PER_TOKEN,
);

const ORIGINAL_IMAGE_PATCH_SIZE = 32;
const ORIGINAL_IMAGE_MAX_PATCHES = 10_000;
const StringValueSchema = JsonStringDecoder;

type CompactionReasoningResult = {
    readonly reasoning: RemoteCompactionReasoning;
};

type RemoteCompactionV2RequestConstruction = {
    -readonly [Key in keyof RemoteCompactionV2Request]: RemoteCompactionV2Request[Key];
};

type TokenWorkOptions = {
    readonly tokenizer: CodexTokenizer;
    readonly signal?: AbortSignal | undefined;
};

export function buildRemoteCompactionV2Request(input: {
    readonly sessionId: string;
    readonly model: string;
    readonly input: readonly ResponsesInputItem[];
    readonly instructions: string;
    readonly promptCacheKey: string;
    readonly verbosity: string;
    readonly fast: boolean;
    readonly reasoning?: RemoteCompactionReasoning | undefined;
    readonly tools?: readonly ResponsesTool[] | undefined;
    readonly clientMetadata?: Readonly<Record<string, string>> | undefined;
    readonly requestTemplate?: ProviderRequestTemplate | undefined;
}): RemoteCompactionV2Request {
    const profile = codexModelRequestProfile(input.model);
    const requestTemplate = input.requestTemplate;
    const defaultEffort = profile?.defaultReasoningEffort;
    const defaultReasoning = profile?.useResponsesLite
        ? defaultEffort
            ? { effort: defaultEffort, context: "all_turns" as const }
            : { context: "all_turns" as const }
        : defaultEffort
          ? { effort: defaultEffort, summary: "auto" as const }
          : { summary: "auto" as const };
    const reasoning = input.reasoning ?? requestTemplate?.reasoning ?? defaultReasoning;
    const usePriorityServiceTier =
        (input.fast || requestTemplate?.serviceTier === "priority") &&
        (profile?.supportsPriorityServiceTier ?? true);
    const serviceTier = usePriorityServiceTier ? { service_tier: "priority" as const } : {};
    const prefixIndex = input.input.findIndex(isRemoteCompactionOutputItem) + 1;
    const prefix = input.input[prefixIndex];
    const tools = input.tools ?? requestTemplate?.tools;
    let declaredTools: readonly JsonValue[] | undefined;
    if (prefix?.type === "additional_tools" && isJsonArray(prefix.tools)) {
        declaredTools = prefix.tools;
    }

    const promptCacheKey = requestTemplate?.promptCacheKey ?? input.promptCacheKey;
    const include = ["reasoning.encrypted_content"];
    const text = { verbosity: input.verbosity };
    const clientMetadata = { ...input.clientMetadata };

    if (profile?.useResponsesLite) {
        const instructions = sanitizeSurrogates(input.instructions);
        const [additionalToolsItem, ...instructionItems] = buildResponsesLitePrefix(
            input.sessionId,
            declaredTools ?? tools ?? [],
            instructions,
        );

        return {
            model: input.model,
            input: [
                buildLiteAdditionalToolsItem(requestTemplate, additionalToolsItem),
                ...buildLiteInstructionItems(requestTemplate, instructions, instructionItems),
                ...input.input
                    .filter((_, index) => !declaredTools || index !== prefixIndex)
                    .map(stripResponseItemId),
                { type: "compaction_trigger" },
            ],
            tool_choice: "auto",
            parallel_tool_calls: false,
            store: false,
            stream: true,
            include,
            prompt_cache_key: promptCacheKey,
            text,
            ...serviceTier,
            reasoning,
            client_metadata: {
                ...clientMetadata,
                [CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY]: "true",
            },
        };
    }

    const request: RemoteCompactionV2RequestConstruction = {
        model: input.model,
        instructions: sanitizeSurrogates(input.instructions),
        input: [...input.input.map(stripResponseItemId), { type: "compaction_trigger" }],
        tool_choice: "auto",
        parallel_tool_calls: true,
        store: false,
        stream: true,
        include,
        prompt_cache_key: promptCacheKey,
        text,
        ...serviceTier,
        reasoning,
    };
    if (!declaredTools && tools && tools.length > 0) request.tools = tools;
    if (Object.keys(clientMetadata).length > 0) request.client_metadata = clientMetadata;

    return request;
}

function buildLiteAdditionalToolsItem(
    requestTemplate: ProviderRequestTemplate | undefined,
    generated: ResponsesInputItem,
): ResponsesInputItem {
    const base =
        requestTemplate?.layout === "responses-lite"
            ? requestTemplate.additionalToolsItem
            : undefined;
    if (base && JSON.stringify(base.tools) === JSON.stringify(generated.tools)) return base;

    return { ...base, ...generated };
}

function buildLiteInstructionItems(
    requestTemplate: ProviderRequestTemplate | undefined,
    instructions: string,
    generated: readonly ResponsesInputItem[],
): readonly ResponsesInputItem[] {
    if (instructions.length === 0) return [];

    if (
        requestTemplate?.layout === "responses-lite" &&
        requestTemplate.instructions === instructions &&
        requestTemplate.instructionItems
    ) {
        return requestTemplate.instructionItems;
    }

    return generated;
}

export function shrinkRemoteCompactionRequestForContextWindow(
    request: RemoteCompactionV2Request,
    contextWindow: number | null | undefined,
): ShrinkRemoteCompactionRequestResult {
    const budgetTokens = usableContextWindow(contextWindow);
    const costs = request.input.map(estimateItemTokens);
    let estimatedTokensBefore = tokensForBytes(textBytes(request.instructions));
    if (request.tools) estimatedTokensBefore += tokensForBytes(jsonBytes(request.tools));

    for (const cost of costs) estimatedTokensBefore += cost;

    let estimatedTokensAfter = estimatedTokensBefore;
    let rewrittenToolOutputs = 0;
    let input = request.input;
    if (budgetTokens !== undefined && estimatedTokensBefore > budgetTokens) {
        const candidates = [];
        let available = 0;

        // Find the oldest prefix that can cover the deficit, then replace as few results as possible.
        for (const [index, item] of input.entries()) {
            const rewritten = truncatedOutput(item);
            if (!rewritten) continue;

            const savings = (costs[index] ?? 0) - estimateItemTokens(rewritten);
            if (savings <= 0) continue;
            candidates.push({ index, rewritten, savings });
            available += savings;
            if (estimatedTokensBefore - available <= budgetTokens) break;
        }

        const trimmed = [...input];
        for (const candidate of candidates.sort((a, b) => b.savings - a.savings)) {
            trimmed[candidate.index] = candidate.rewritten;
            estimatedTokensAfter -= candidate.savings;
            rewrittenToolOutputs++;

            if (estimatedTokensAfter <= budgetTokens) break;
        }

        if (estimatedTokensAfter > budgetTokens) {
            return {
                kind: "too_large",
                rewrittenToolOutputs,
                estimatedTokensBefore,
                estimatedTokensAfter,
                budgetTokens,
            };
        }

        input = trimmed;
    }

    // Original-detail images must be charged before the Lite wire projection.
    if (codexModelRequestProfile(request.model)?.useResponsesLite) {
        input = input.map(stripResponsesLiteImageDetails);
    }

    return {
        kind: "ok",
        request: { ...request, input },
        promptInput: input.filter((item) => item.type !== "compaction_trigger"),
        rewrittenToolOutputs,
        estimatedTokensBefore,
        estimatedTokensAfter,
        budgetTokens,
    };
}

export async function buildRemoteCompactionV2Window(
    promptInput: readonly ResponsesInputItem[],
    compactionOutput: ResponsesInputItem,
    options: TokenWorkOptions & {
        readonly imageBudgetInput?: readonly ResponsesInputItem[] | undefined;
    },
): Promise<ResponsesInputItem[]> {
    const budgeter = new CompactionTokenBudgeter(options);
    const retained = promptInput.filter(isRetainedRemoteCompactionMessage);
    const imageBudgetRetained = (options.imageBudgetInput ?? promptInput).filter(
        isRetainedRemoteCompactionMessage,
    );
    const truncated = await budgeter.truncateRetainedMessages(
        retained,
        RETAINED_MESSAGE_TOKEN_BUDGET,
        imageBudgetRetained.length === retained.length ? imageBudgetRetained : retained,
    );
    return [...truncated, compactionOutput];
}

class CompactionTokenBudgeter {
    private readonly tokenizer: CodexTokenizer;
    private readonly signal: AbortSignal | undefined;
    private readonly textTokens = new Map<string, number>();

    constructor(options: TokenWorkOptions) {
        this.tokenizer = options.tokenizer;
        this.signal = options.signal;
    }

    async truncateRetainedMessages(
        items: readonly ResponsesInputItem[],
        maxTokens: number,
        imageBudgetItems: readonly ResponsesInputItem[],
    ): Promise<ResponsesInputItem[]> {
        this.signal?.throwIfAborted();
        let remaining = maxTokens;
        const retainedReversed: ResponsesInputItem[] = [];
        for (let index = items.length - 1; index >= 0; index -= 1) {
            if (remaining <= 0) continue;

            const item = items[index];
            if (item === undefined) continue;

            const imageBudgetItem = imageBudgetItems[index] ?? item;
            const tokenCount = Math.max(1, await this.messageTextTokenCount(imageBudgetItem));
            if (tokenCount <= remaining) {
                retainedReversed.push(item);
                remaining -= tokenCount;
            } else {
                const truncated = await this.truncateMessageTextToTokenBudget(
                    imageBudgetItem,
                    remaining,
                );
                if (truncated) {
                    retainedReversed.push(
                        inputImageCount(item) > 0 && !hasInputImageDetail(item)
                            ? stripResponsesLiteImageDetails(truncated)
                            : truncated,
                    );
                }

                remaining = 0;
            }
        }

        return retainedReversed.reverse();
    }

    private async messageTextTokenCount(item: ResponsesInputItem): Promise<number> {
        const content = item.content;
        if (!isJsonArray(content)) {
            const text = JsonStringDecoder.decode(content);
            return text === undefined ? 0 : this.estimateTextTokens(text);
        }

        let tokenCount = 0;
        for (const part of content) {
            tokenCount += await this.retainedContentPartTokenCount(part);
        }

        return tokenCount;
    }

    private async retainedContentPartTokenCount(part: JsonValue): Promise<number> {
        const object = JsonObjectDecoder.decode(part);
        const text = JsonStringDecoder.decode(object?.text);
        if (text !== undefined) return this.estimateTextTokens(text);
        if (object?.type === "input_image") return inputImageTokenCount(object);
        return this.estimateTextTokens(JSON.stringify(part));
    }

    private async truncateMessageTextToTokenBudget(
        item: ResponsesInputItem,
        maxTokens: number,
    ): Promise<ResponsesInputItem | undefined> {
        if (maxTokens <= 0) return undefined;

        const cloned = structuredClone(item);
        const content = cloned.content;
        const textContent = JsonStringDecoder.decode(content);
        if (textContent !== undefined) {
            const text = await this.tokenizer.truncate(textContent, maxTokens, {
                signal: this.signal,
            });
            return text.length > 0 ? { ...cloned, content: text } : undefined;
        }

        if (!isJsonArray(content)) return cloned;

        let remaining = maxTokens;
        const retainedReversed: JsonValue[] = [];
        for (let index = content.length - 1; index >= 0; index -= 1) {
            const part = content[index];
            if (part === undefined) continue;

            const object = JsonObjectDecoder.decode(part);
            if (object?.type === "input_image") {
                const tokenCount = inputImageTokenCount(object);
                if (tokenCount <= remaining) {
                    retainedReversed.push(object);
                    remaining -= tokenCount;
                } else {
                    // Do not backfill older content after an atomic image exhausts the boundary.
                    remaining = 0;
                }
                continue;
            }

            if (remaining <= 0) continue;

            const partText = JsonStringDecoder.decode(object?.text);
            if (partText !== undefined) {
                const tokenCount = await this.estimateTextTokens(partText);
                const text =
                    tokenCount <= remaining
                        ? partText
                        : await this.tokenizer.truncate(partText, remaining, {
                              signal: this.signal,
                          });

                remaining -= Math.min(tokenCount, remaining);

                if (text.length > 0 && object !== undefined)
                    retainedReversed.push({ ...object, text });
                continue;
            }

            const tokenCount = await this.estimateTextTokens(JSON.stringify(part));
            if (tokenCount <= remaining) {
                retainedReversed.push(part);
                remaining -= tokenCount;
            } else {
                remaining = 0;
            }
        }

        if (retainedReversed.length === 0) return undefined;

        retainedReversed.reverse();

        return { ...cloned, content: retainedReversed };
    }

    private async estimateTextTokens(text: string): Promise<number> {
        this.signal?.throwIfAborted();

        if (text.length > TOKEN_ESTIMATE_CACHE_TEXT_MAX_CHARS) {
            return this.tokenizer.count(text, { signal: this.signal });
        }

        const cached = this.textTokens.get(text);
        if (cached !== undefined) return cached;

        const count = await this.tokenizer.count(text, { signal: this.signal });
        this.textTokens.set(text, count);

        return count;
    }
}

function isRetainedRemoteCompactionMessage(item: ResponsesInputItem): boolean {
    if (item.role !== "user") return false;

    const text = textFromResponsesContent(item.content).trim();
    if (text.includes(NATIVE_COMPACTION_SHIM_SUMMARY)) return false;
    if (/^<environment_context>[\s\S]*<\/environment_context>$/i.test(text)) return false;
    if (/^Previous compaction summary:/i.test(text)) return false;
    if (/^The conversation history before this point was compacted/i.test(text)) return false;
    return text.length > 0 || inputImageCount(item) > 0;
}

function inputImageTokenCount(part: ResponsesInputItem): number {
    const imageUrl = StringValueSchema.decode(part.image_url);
    if (part.detail !== "original" || !imageUrl) return RESIZED_IMAGE_TOKEN_ESTIMATE;

    const dataUrl = parseBase64ImageDataUrl(imageUrl);
    if (!dataUrl) return RESIZED_IMAGE_TOKEN_ESTIMATE;
    try {
        const dimensions = imageDimensionsFromBytes(
            Buffer.from(dataUrl.base64, "base64"),
            dataUrl.mimeType,
        );
        const patchesWide = Math.ceil(dimensions.width / ORIGINAL_IMAGE_PATCH_SIZE);
        const patchesHigh = Math.ceil(dimensions.height / ORIGINAL_IMAGE_PATCH_SIZE);
        return Math.min(patchesWide * patchesHigh, ORIGINAL_IMAGE_MAX_PATCHES);
    } catch {
        return RESIZED_IMAGE_TOKEN_ESTIMATE;
    }
}

function parseBase64ImageDataUrl(
    imageUrl: string,
): { readonly mimeType: string; readonly base64: string } | undefined {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(imageUrl);
    const mimeType = match?.[1];
    const base64 = match?.[2];
    return mimeType && base64 ? { mimeType, base64 } : undefined;
}

export function hasCompactionOutputItem(compactedWindow: readonly ResponsesInputItem[]): boolean {
    return compactedWindow.some(isRemoteCompactionOutputItem);
}

export function buildCompactionInstructions(
    systemPrompt: string,
    customInstructions?: string,
): string {
    const guidance = customInstructions?.trim();
    return guidance
        ? `${systemPrompt}\n\nAdditional user guidance for this manual /compact request:\n${guidance}`
        : systemPrompt;
}

export function buildReasoning(
    config: CodexCoreConfig,
    modelId: string,
): CompactionReasoningResult {
    const profile = codexModelRequestProfile(modelId);
    const configuredEffort = config.openai.compactionReasoning;
    const effort =
        configuredEffort === "current"
            ? profile?.defaultReasoningEffort
            : codexReasoningEffortForRequest(configuredEffort, modelId);
    if (profile?.useResponsesLite) {
        return { reasoning: effort ? { effort, context: "all_turns" } : { context: "all_turns" } };
    }

    return { reasoning: effort ? { effort, summary: "auto" } : { summary: "auto" } };
}

export function resolveCompactionTargetModel(
    ctx: ExtensionContext,
    modelId: string,
): ExtensionContext["model"] | undefined {
    if (ctx.model?.provider === "openai-codex" && ctx.model.id === modelId) return ctx.model;
    return ctx.modelRegistry.find("openai-codex", modelId);
}

function stripResponsesLiteImageDetails(item: ResponsesInputItem): ResponsesInputItem {
    return stripResponsesLiteJsonObject(item);
}

function stripResponseItemId(item: ResponsesInputItem): ResponsesInputItem {
    return Object.fromEntries(Object.entries(item).filter(([key]) => key !== "id"));
}

function stripResponsesLiteJsonObject(value: JsonObject): JsonObject {
    const rewritten: Record<string, JsonValue | undefined> = {};
    for (const [key, item] of Object.entries(value)) {
        if (value.type === "input_image" && key === "detail") continue;
        rewritten[key] = stripResponsesLiteJsonValue(item);
    }

    return rewritten;
}

function stripResponsesLiteJsonValue(value: JsonValue | undefined): JsonValue | undefined {
    if (isJsonArray(value)) return value.map((item) => stripResponsesLiteJsonValue(item) ?? null);

    const object = JsonObjectDecoder.decode(value);
    if (object !== undefined) return stripResponsesLiteJsonObject(object);
    return value;
}

function inputImageCount(item: ResponsesInputItem): number {
    const content = item.content;
    if (!isJsonArray(content)) return 0;
    return content.filter((part) => JsonObjectDecoder.decode(part)?.type === "input_image").length;
}

function hasInputImageDetail(item: ResponsesInputItem): boolean {
    const content = item.content;
    if (!isJsonArray(content)) return false;
    return content.some((part) => {
        const object = JsonObjectDecoder.decode(part);
        return object?.type === "input_image" && object.detail !== undefined;
    });
}

function truncatedOutput(item: ResponsesInputItem): ResponsesInputItem | undefined {
    switch (JsonStringDecoder.decode(item.type)) {
        case undefined:
            return undefined;
        case "function_call_output":
        case "custom_tool_call_output":
            return { ...item, output: TRUNCATED_TOOL_OUTPUT_MESSAGE };
        case "tool_search_output":
            return { ...item, tools: [] };
        default:
            return undefined;
    }
}

function tokensForBytes(bytes: number): number {
    return Math.ceil(bytes / APPROX_BYTES_PER_TOKEN);
}

function textBytes(value: JsonValue | undefined): number {
    return Buffer.byteLength(JsonStringDecoder.decode(value) ?? "");
}

function jsonBytes(value: JsonValue | undefined): number {
    if (value === undefined) return 0;
    return Buffer.byteLength(JSON.stringify(value));
}

function contentBytes(content: JsonValue | undefined): number {
    const text = JsonStringDecoder.decode(content);
    if (text !== undefined) return Buffer.byteLength(text);
    if (!isJsonArray(content)) return jsonBytes(content);

    let bytes = 0;
    for (const part of content) {
        const object = JsonObjectDecoder.decode(part);
        const partText = JsonStringDecoder.decode(object?.text);
        const encrypted = JsonStringDecoder.decode(object?.encrypted_content);
        if (object?.type === "input_image") {
            bytes += inputImageTokenCount(object) * APPROX_BYTES_PER_TOKEN;
        } else if (partText !== undefined) {
            bytes += Buffer.byteLength(partText);
        } else if (encrypted !== undefined) {
            bytes += Math.ceil((Buffer.byteLength(encrypted) * 9) / 16);
        } else {
            bytes += jsonBytes(part);
        }
    }

    return bytes;
}

function estimateItemTokens(item: ResponsesInputItem): number {
    const type = JsonStringDecoder.decode(item.type);
    if (type === undefined && item.type !== undefined) return tokensForBytes(jsonBytes(item));

    switch (type) {
        case "reasoning":
            return tokensForBytes(
                Math.max(
                    0,
                    Math.floor((textBytes(item.encrypted_content) * 3) / 4) -
                        REASONING_ENCRYPTION_OVERHEAD_BYTES,
                ),
            );
        case "compaction":
        case "compaction_summary":
        case "context_compaction":
            return Math.ceil(textBytes(item.encrypted_content) / 12);
        case "configuration_update":
        case "compaction_trigger":
            return 0;
        case "function_call":
        case "custom_tool_call":
            return tokensForBytes(
                textBytes(item.name) +
                    textBytes(item.namespace ?? "functions") +
                    textBytes(item.arguments ?? item.input),
            );
        case "function_call_output":
        case "custom_tool_call_output":
            return tokensForBytes(
                textBytes(item.call_id) +
                    textBytes(item.name) +
                    textBytes(item.namespace) +
                    contentBytes(item.output),
            );
        case "additional_tools":
        case "tool_search_output":
            return tokensForBytes(jsonBytes(item.tools));
        case "tool_search_call":
            return tokensForBytes(jsonBytes(item.arguments));
        case "message":
        case undefined:
            return tokensForBytes(contentBytes(item.content));
        default:
            return tokensForBytes(jsonBytes(item));
    }
}
