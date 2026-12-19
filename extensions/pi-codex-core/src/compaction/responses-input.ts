import { readFileSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Message, Tool } from "@earendil-works/pi-ai";
import type { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import type {
    convertResponsesMessages,
    convertResponsesTools,
} from "@earendil-works/pi-ai/api/openai-responses-shared";
import type {
    getDeclaredTools,
    normalizeContext,
    resolveTranscript,
} from "@earendil-works/pi-ai/utils/transcript";
import {
    buildSessionProjection,
    convertToLlm,
    getPackageDir,
    type ExtensionAPI,
    type ExtensionContext,
    type SessionBeforeCompactEvent,
    type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { isModelWithStringApi } from "../codex/auth.ts";
import { compileSchema, guardValidator } from "../schema-parsing.ts";
import { NATIVE_COMPACTION_SHIM_SUMMARY } from "./messages.ts";
import type {
    BuildPromptInputResult,
    FoundNativeCompactionEntry,
    JsonObject,
    JsonValue,
    ResponsesInputItem,
    ResponsesPayload,
    ResponsesTool,
} from "./types.ts";

const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const HostProviderModulesDecoder = compileSchema(
    Type.Tuple([
        Type.Object({
            convertResponsesTools: Type.Unsafe<typeof convertResponsesTools>(
                Type.Function([], Type.Unknown()),
            ),
            convertResponsesMessages: Type.Unsafe<typeof convertResponsesMessages>(
                Type.Function([], Type.Unknown()),
            ),
        }),
        Type.Object({
            createGrammarToolInputProperties: Type.Unsafe<typeof createGrammarToolInputProperties>(
                Type.Function([], Type.Unknown()),
            ),
        }),
        Type.Object({
            getDeclaredTools: Type.Unsafe<typeof getDeclaredTools>(
                Type.Function([], Type.Unknown()),
            ),
            normalizeContext: Type.Unsafe<typeof normalizeContext>(
                Type.Function([], Type.Unknown()),
            ),
            resolveTranscript: Type.Unsafe<typeof resolveTranscript>(
                Type.Function([], Type.Unknown()),
            ),
        }),
    ]),
);

const HostProviderManifestDecoder = compileSchema(
    Type.Object({
        exports: Type.Object({
            "./api/*": Type.Object({ import: Type.String() }),
            "./utils/*": Type.Object({ import: Type.String() }),
        }),
    }),
);

type HostProviderModules = NonNullable<ReturnType<typeof HostProviderModulesDecoder.decode>>;

let hostProviderModules: HostProviderModules | undefined;

function loadHostProviderModules(): HostProviderModules {
    if (hostProviderModules !== undefined) return hostProviderModules;

    const hostPackageUrl = pathToFileURL(join(getPackageDir(), "package.json"));
    const providerManifestPath = findPackageJSON("@earendil-works/pi-ai", hostPackageUrl);
    if (providerManifestPath === undefined)
        throw new Error("The running Pi does not provide its AI package.");

    const rawProviderManifest: unknown = JSON.parse(readFileSync(providerManifestPath, "utf8"));
    const providerManifest = HostProviderManifestDecoder.decode(rawProviderManifest);
    if (providerManifest === undefined)
        throw new Error("The running Pi does not export the required Responses transcript APIs.");

    const providerPackageUrl = pathToFileURL(providerManifestPath);
    const requireHost = createRequire(hostPackageUrl);
    const hostModulePath = (pattern: string, name: string): string =>
        fileURLToPath(new URL(pattern.replace("*", name), providerPackageUrl));

    const apiPattern = providerManifest.exports["./api/*"].import;
    const utilsPattern = providerManifest.exports["./utils/*"].import;
    const modules = HostProviderModulesDecoder.decode([
        requireHost(hostModulePath(apiPattern, "openai-responses-shared")),
        requireHost(hostModulePath(apiPattern, "constrained-sampling")),
        requireHost(hostModulePath(utilsPattern, "transcript")),
    ]);
    if (modules === undefined)
        throw new Error("The running Pi does not provide the required Responses transcript APIs.");

    hostProviderModules = modules;
    return modules;
}

// Nested values are narrowed shallowly: their containers were already validated once at the
// boundary, and re-walking multi-megabyte Responses payloads at every level dominates request time.
function isJsonObjectValue(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonArrayValue(value: unknown): value is JsonValue[] {
    return Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);

    return typeof value === "object";
}

type PendingJsonTreeEntry =
    | { readonly kind: "enter"; readonly value: unknown }
    | { readonly kind: "exit"; readonly value: object };

// Iterative so deeply nested input cannot overflow the call stack. Cycles are rejected because
// they cannot be serialized; shared acyclic containers are verified once.
function isJsonValueTree(value: unknown): value is JsonValue {
    const pending: PendingJsonTreeEntry[] = [{ kind: "enter", value }];
    const ancestors = new Set<object>();
    const verified = new WeakSet();

    while (pending.length > 0) {
        const entry = pending.pop();
        if (entry === undefined) break;

        if (entry.kind === "exit") {
            ancestors.delete(entry.value);
            verified.add(entry.value);
            continue;
        }

        const current = entry.value;
        if (!isJsonValue(current)) return false;
        if (current === null || typeof current !== "object") continue;
        if (ancestors.has(current)) return false;
        if (verified.has(current)) continue;

        ancestors.add(current);
        pending.push({ kind: "exit", value: current });

        if (isJsonArrayValue(current)) {
            for (const item of current) pending.push({ kind: "enter", value: item });
            continue;
        }

        for (const item of Object.values(current)) {
            if (item !== undefined) pending.push({ kind: "enter", value: item });
        }
    }

    return true;
}

function isDeepJsonObject(value: unknown): value is JsonObject {
    return isJsonObjectValue(value) && isJsonValueTree(value);
}

function isResponsesPayload(value: unknown): value is ResponsesPayload {
    if (!isDeepJsonObject(value) || typeof value.model !== "string") return false;

    const input = value.input;
    return isJsonArray(input) && input.every(isJsonObjectValue);
}

export const JsonValueDecoder = guardValidator(isJsonValue);
export const JsonArrayDecoder = guardValidator(isJsonArrayValue);
export const JsonObjectDecoder = guardValidator(isJsonObjectValue);
export const DeepJsonObjectDecoder = guardValidator(isDeepJsonObject);
export const ResponsesPayloadDecoder = guardValidator(isResponsesPayload);

const StringValidator = compileSchema(Type.String());

export const JsonStringDecoder = StringValidator;
export const JsonNumberDecoder = compileSchema(Type.Number());
const DetailedImageDecoder = compileSchema(
    Type.Object({
        type: Type.Literal("image"),
        data: Type.String(),
        mimeType: Type.String(),
        detail: Type.Union([Type.Literal("high"), Type.Literal("original")]),
    }),
);
const UnknownArrayValidator = compileSchema(Type.Array(Type.Unknown()));

export function buildRemoteCompactionPromptInput(
    event: SessionBeforeCompactEvent,
    model: ExtensionContext["model"] | undefined,
    latestNativeCompaction: FoundNativeCompactionEntry | undefined,
): BuildPromptInputResult {
    let entries = event.branchEntries;
    if (latestNativeCompaction) entries = entries.slice(latestNativeCompaction.index + 1);
    const prompt = serializeEntriesToResponsesInput(model, entries, event.branchEntries);
    if (!latestNativeCompaction) return prompt;

    return {
        ...prompt,
        input: [...latestNativeCompaction.entry.details.compactedWindow, ...prompt.input],
        previousCompactionEntryId: latestNativeCompaction.entry.id,
    };
}

type SerializedTranscript = {
    readonly input: ResponsesInputItem[];
    readonly declaredTools: readonly Tool[];
};

export function serializeEntriesToResponsesInput(
    model: ExtensionContext["model"] | undefined,
    entries: readonly SessionEntry[],
    contextEntries: readonly SessionEntry[],
): SerializedTranscript {
    const selectedIds = new Set(entries.map((entry) => entry.id));
    const projection = buildSessionProjection([...contextEntries]);
    const messages = convertToLlm(
        projection.entries
            .filter((entry) => selectedIds.has(entry.sourceEntry.id))
            .flatMap((entry) => entry.messages),
    );
    const [, , transcriptApi] = loadHostProviderModules();
    const declaredTools = transcriptApi.getDeclaredTools(convertToLlm(projection.messages));

    if (entries[0]?.parentId !== null) {
        // Seed only declarations preceding the slice. Later updates must stay at their original positions.
        const first = projection.entries.findIndex((entry) =>
            selectedIds.has(entry.sourceEntry.id),
        );
        let prior = projection.entries;
        if (first >= 0) prior = prior.slice(0, first);
        const toolsAdded = transcriptApi.getDeclaredTools(
            convertToLlm(prior.flatMap((entry) => entry.messages)),
        );
        messages.unshift({ role: "system", content: "", toolsAdded, timestamp: 0 });
    }

    return {
        input: serializeMessagesToResponsesInput(model, messages, declaredTools),
        declaredTools,
    };
}

export function buildCompactionTools(
    pi: ExtensionAPI,
    modelCompat: NonNullable<ExtensionContext["model"]>["compat"],
    declaredTools: readonly Tool[],
): ResponsesTool[] | undefined {
    const active = new Set(pi.getActiveTools());

    // Pi omits constrainedSampling from getAllTools(), but persists it on transcript declarations.
    const sampling = new Map(declaredTools.map((tool) => [tool.name, tool.constrainedSampling]));
    const tools = pi
        .getAllTools()
        .filter((tool) => active.has(tool.name))
        .map((tool) => {
            const constrainedSampling = sampling.get(tool.name);
            if (constrainedSampling && constrainedSampling.type === "grammar")
                return { ...tool, constrainedSampling };

            return tool;
        });
    if (tools.length === 0) return undefined;

    const [responsesApi] = loadHostProviderModules();
    const compat = JsonObjectDecoder.decode(modelCompat);
    const converted = responsesApi.convertResponsesTools(tools, {
        strict: null,
        supportsStrictMode: compat?.supportsStrictMode !== false,
        supportsOpenAIGrammarTools: compat?.supportsOpenAIGrammarTools === true,
    });
    const parsed = parseResponsesInputItems(converted);
    if (!parsed) throw new Error("Pi produced invalid Responses tool declarations.");
    return parsed;
}

function serializeMessagesToResponsesInput(
    model: ExtensionContext["model"] | undefined,
    messages: Message[],
    declaredTools: Tool[],
): ResponsesInputItem[] {
    if (!isModelWithStringApi(model)) {
        throw new Error("Codex compaction requires a registered Responses model.");
    }

    const [responsesApi, grammarApi, transcriptApi] = loadHostProviderModules();
    const compat = JsonObjectDecoder.decode(model.compat);
    const supportsOpenAIGrammarTools = compat?.supportsOpenAIGrammarTools === true;
    const supportsMidConvoSystemMessages = compat?.supportsMidConvoSystemMessages === true;
    const supportsAdditionalTools = compat?.supportsAdditionalTools === true;
    let context = transcriptApi.resolveTranscript(
        transcriptApi.normalizeContext({ messages }),
        supportsMidConvoSystemMessages,
    );

    // Compaction supplies its instructions separately. Pi 1.6 always emits the
    // leading prompt, so blank it after Pi has folded any later updates into it.
    // Keep the system message in place so its tool declarations still get emitted.
    // Pi drops failed assistant turns before deciding which message leads.
    const leadingIndex = context.messages.findIndex(
        (message) =>
            message.role !== "assistant" ||
            (message.stopReason !== "error" && message.stopReason !== "aborted"),
    );
    const leading = context.messages[leadingIndex];
    if (leading?.role === "system") {
        const messages = [...context.messages];
        const system = { ...leading, content: "", sections: {} };

        // Only the in-place changes layout emits removal notices.
        if (supportsMidConvoSystemMessages && supportsAdditionalTools) system.toolsRemoved = [];
        messages[leadingIndex] = system;
        context = transcriptApi.normalizeContext({ messages });
    }

    const converted = responsesApi.convertResponsesMessages(
        model,
        context,
        CODEX_TOOL_CALL_PROVIDERS,
        {
            grammarToolInputProperties: grammarApi.createGrammarToolInputProperties(
                declaredTools,
                supportsOpenAIGrammarTools,
            ),
            supportsMidConvoSystemMessages,
            supportsAdditionalTools,
            supportsToolSearch: compat?.supportsToolSearch === true,
            toolOptions: {
                strict: null,
                supportsStrictMode: compat?.supportsStrictMode !== false,
                supportsOpenAIGrammarTools,
            },
        },
    );
    const input = parseResponsesInputItems(converted);
    if (!input) throw new Error("Pi produced an invalid Responses transcript.");

    const imageDetails = new Map<string, "high" | "original">();
    for (const message of messages) {
        const content = JsonArrayDecoder.decode(message.content);
        if (content === undefined) continue;

        for (const block of content) {
            const image = DetailedImageDecoder.decode(block);
            if (image !== undefined) {
                imageDetails.set(`data:${image.mimeType};base64,${image.data}`, image.detail);
            }
        }
    }

    if (imageDetails.size === 0) return input;
    return input.map((item) => restoreImageDetails(item, imageDetails));
}

function restoreImageDetails(
    item: ResponsesInputItem,
    imageDetails: ReadonlyMap<string, "high" | "original">,
): ResponsesInputItem {
    const result: Record<string, JsonValue | undefined> = {};
    for (const [key, value] of Object.entries(item)) {
        if (isJsonArray(value)) {
            result[key] = value.map((part) => {
                const object = JsonObjectDecoder.decode(part);
                if (object) return restoreImageDetails(object, imageDetails);
                return part;
            });
        } else {
            const object = JsonObjectDecoder.decode(value);
            if (object) result[key] = restoreImageDetails(object, imageDetails);
            else result[key] = value;
        }
    }

    const imageUrl = JsonStringDecoder.decode(item.image_url);
    if (item.type === "input_image" && imageUrl !== undefined) {
        const detail = imageDetails.get(imageUrl);
        if (detail !== undefined) result.detail = detail;
    }

    return result;
}

export function parseResponsesPayload(value: unknown): ResponsesPayload | undefined {
    return ResponsesPayloadDecoder.decode(value);
}

/** Parses persisted input items, validating every nested value as JSON. */
export function parseStrictResponsesInputItems(value: unknown): ResponsesInputItem[] | undefined {
    const items = parseResponsesInputItems(value);
    if (items === undefined || !isJsonValueTree(items)) return undefined;

    return items;
}

export function parseResponsesInputItems(value: unknown): ResponsesInputItem[] | undefined {
    const rawItems = UnknownArrayValidator.decode(value);
    if (rawItems === undefined) return undefined;

    const items: ResponsesInputItem[] = [];
    for (const item of rawItems) {
        const inputItem = parseJsonObject(item);
        if (!inputItem) return undefined;

        items.push(inputItem);
    }

    return items;
}

export function isInstructionItem(item: ResponsesInputItem | undefined): boolean {
    return item !== undefined && (item.role === "system" || item.role === "developer");
}

export function isRemoteCompactionOutputItem(
    item: ResponsesInputItem | undefined,
): item is ResponsesInputItem & { readonly encrypted_content: string } {
    return (
        item !== undefined &&
        (item.type === "compaction" || item.type === "compaction_summary") &&
        StringValidator.decode(item.encrypted_content) !== undefined
    );
}

export function itemContainsShimSummary(item: ResponsesInputItem): boolean {
    return textFromResponsesContent(item.content).includes(NATIVE_COMPACTION_SHIM_SUMMARY);
}

export function textFromResponsesContent(content: JsonValue | undefined): string {
    const textContent = StringValidator.decode(content);
    if (textContent !== undefined) return textContent;
    if (!isJsonArray(content)) return "";
    return content
        .flatMap((item) => {
            const text = parseJsonObject(item)?.text;
            const parsed = StringValidator.decode(text);
            return parsed === undefined ? [] : [parsed];
        })
        .join("\n");
}

export function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
    return Array.isArray(value);
}

export function sanitizeSurrogates(text: string): string {
    return text.replace(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
        "",
    );
}

function parseJsonObject(value: unknown): JsonObject | undefined {
    return JsonObjectDecoder.decode(value);
}
