import assert from "node:assert/strict";
import { deflateSync, zstdDecompressSync } from "node:zlib";
import { Worker } from "node:worker_threads";
import { getEncoding } from "js-tiktoken";
import { afterAll, test } from "vitest";
import type { Message, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
    type ExtensionAPI,
    type ExtensionContext,
    type SessionBeforeCompactEvent,
    type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CODEX_CORE_CONFIG } from "../src/config/config.ts";
import {
    clearCodexReplayWindowState,
    CodexAutoCompactionScheduler,
    handleCodexNativeCompaction as handleCodexNativeCompactionWithServices,
    isNativeCompactionDetails,
    NATIVE_COMPACTION_SHIM_SUMMARY,
    rewriteProviderRequestWithNativeCompaction,
} from "../src/compaction/service.ts";
import { executeRemoteCompactionV2 } from "../src/compaction/remote-client.ts";
import {
    buildRemoteCompactionV2Request,
    buildRemoteCompactionV2Window,
    shrinkRemoteCompactionRequestForContextWindow,
} from "../src/compaction/request-budget.ts";
import type { JsonObject, JsonValue, ResponsesInputItem } from "../src/compaction/types.ts";
import {
    JsonArrayDecoder,
    JsonObjectDecoder,
    JsonNumberDecoder,
    JsonStringDecoder,
    JsonValueDecoder,
    serializeEntriesToResponsesInput,
    buildCompactionTools,
    buildRemoteCompactionPromptInput,
} from "../src/compaction/responses-input.ts";
import {
    captureProviderRequestTemplate,
    clearProviderRequestTemplate,
} from "../src/compaction/provider-request-template.ts";
import {
    CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY,
    CODEX_RESPONSES_LITE_HEADER,
} from "../src/codex/responses-compat.ts";
import type { CodexRuntime, ScheduledTask } from "../src/runtime.ts";
import { createApplyPatchTool } from "../src/tools/apply-patch/tool.ts";
import { CodexTokenizer } from "../src/compaction/tokenizer.ts";
import { makeTestRuntime, messageEntry, testDouble } from "./helpers.ts";

const compactionTokenizer = new CodexTokenizer();

afterAll(async () => {
    await compactionTokenizer.shutdown();
});

async function handleCodexNativeCompaction(
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
    config: Parameters<typeof handleCodexNativeCompactionWithServices>[2],
    pi: ExtensionAPI,
    runtime: CodexRuntime,
) {
    return handleCodexNativeCompactionWithServices(event, ctx, config, pi, {
        tokenizer: compactionTokenizer,
        runtime,
    });
}

test("Codex tokenizer preserves count and truncation after shutdown", async () => {
    const tokenizer = new CodexTokenizer();
    await tokenizer.shutdown();
    try {
        const text = "alpha beta gamma delta epsilon zeta eta theta";
        tokenizer.warm();
        const countBeforeShutdown = await tokenizer.count(text);
        const truncatedBeforeShutdown = await tokenizer.truncate(text, 3);
        await tokenizer.shutdown();
        const countAfterShutdown = await tokenizer.count(text);
        const truncatedAfterShutdown = await tokenizer.truncate(text, 3);
        assert.ok(countBeforeShutdown > 3);
        assert.equal(countAfterShutdown, countBeforeShutdown);
        assert.equal(truncatedAfterShutdown, truncatedBeforeShutdown);
        assert.ok(truncatedAfterShutdown.length < text.length);
    } finally {
        await tokenizer.shutdown();
    }
});

test("Codex tokenizer creates real workers and completes requests across shutdown", async () => {
    const workers: Array<{
        requests: unknown[];
        messages: unknown[];
        terminated: boolean;
    }> = [];
    const tokenizer = new CodexTokenizer({
        createWorker(url) {
            const worker = new Worker(url);
            const record: (typeof workers)[number] = {
                requests: [],
                messages: [],
                terminated: false,
            };
            workers.push(record);
            worker.on("message", (message: JsonValue) => {
                record.messages.push(JsonObjectDecoder.Parse(message));
            });

            return {
                on: worker.on.bind(worker),
                unref: worker.unref.bind(worker),
                postMessage(request: unknown): void {
                    const parsed = JsonObjectDecoder.Parse(request);
                    record.requests.push(parsed);
                    worker.postMessage(parsed);
                },
                async terminate() {
                    const code = await worker.terminate();
                    record.terminated = true;
                    return code;
                },
            };
        },
    });
    try {
        for (let generation = 0; generation < 2; generation += 1) {
            tokenizer.warm();
            const text = "alpha beta gamma delta epsilon";
            const count = await tokenizer.count(text);
            const truncated = await tokenizer.truncate(text, 3);
            assert.equal(workers.length, generation + 1);
            const record = workers[generation];
            assert.ok(record);
            const countRequest = JsonObjectDecoder.Parse(record.requests[0]);
            const truncateRequest = JsonObjectDecoder.Parse(record.requests[1]);
            JsonNumberDecoder.Parse(countRequest.id);
            JsonNumberDecoder.Parse(truncateRequest.id);
            assert.notEqual(countRequest.id, truncateRequest.id);
            assert.deepEqual(record.requests, [
                { id: countRequest.id, op: "count", text },
                { id: truncateRequest.id, op: "truncate", text, maxTokens: 3 },
            ]);
            assert.deepEqual(record.messages, [
                { type: "ready" },
                { id: countRequest.id, type: "result", value: count },
                { id: truncateRequest.id, type: "result", value: truncated },
            ]);
            assert.equal(record.terminated, false);
            await tokenizer.shutdown();
            assert.equal(record.terminated, true);
        }
    } finally {
        await tokenizer.shutdown();
    }
});

test("Codex tokenizer uses exact fallback after controlled worker creation failure", async () => {
    let attempts = 0;
    const recoveredMessages: unknown[] = [];
    const recoveredRequests: unknown[] = [];
    const tokenizer = new CodexTokenizer({
        createWorker(url) {
            attempts += 1;
            if (attempts <= 2) throw new Error("controlled worker creation failure");

            const worker = new Worker(url);
            worker.on("message", (message: JsonValue) => {
                recoveredMessages.push(JsonObjectDecoder.Parse(message));
            });

            return {
                on: worker.on.bind(worker),
                unref: worker.unref.bind(worker),
                terminate: worker.terminate.bind(worker),
                postMessage(request: unknown): void {
                    const parsed = JsonObjectDecoder.Parse(request);
                    recoveredRequests.push(parsed);
                    worker.postMessage(parsed);
                },
            };
        },
    });
    try {
        const text = "alpha beta gamma delta epsilon zeta eta theta";
        const encoding = getEncoding("o200k_base");
        const tokens = encoding.encode(text);
        assert.equal(await tokenizer.count(text), tokens.length);
        assert.equal(await tokenizer.truncate(text, 3), encoding.decode(tokens.slice(0, 3)));
        assert.equal(attempts, 2);
        assert.equal(await tokenizer.count(text), tokens.length);
        assert.equal(attempts, 3);
        const recoveredRequest = JsonObjectDecoder.Parse(recoveredRequests[0]);
        JsonNumberDecoder.Parse(recoveredRequest.id);
        assert.deepEqual(recoveredRequests, [{ id: recoveredRequest.id, op: "count", text }]);
        assert.deepEqual(recoveredMessages, [
            { type: "ready" },
            { id: recoveredRequest.id, type: "result", value: tokens.length },
        ]);
    } finally {
        await tokenizer.shutdown();
    }
});

test("Codex tokenizer cancels pending work without affecting later requests", async () => {
    const tokenizer = new CodexTokenizer();
    try {
        await tokenizer.count("warm worker");
        const controller = new AbortController();
        const pending = tokenizer.count("token ".repeat(1_000_000), {
            signal: controller.signal,
        });
        await Promise.resolve();
        controller.abort(new Error("cancel token work"));
        await assert.rejects(pending, /cancel token work/);
        assert.ok((await tokenizer.count("later request")) > 0);
    } finally {
        await tokenizer.shutdown();
    }
});

test("shutting down one Codex tokenizer does not affect another owner", async () => {
    const first = new CodexTokenizer();
    const second = new CodexTokenizer();
    try {
        await Promise.all([first.count("first"), second.count("second")]);
        await first.shutdown();
        assert.ok((await second.count("still active")) > 0);
    } finally {
        await Promise.all([first.shutdown(), second.shutdown()]);
    }
});

test.each([
    { afterCheckpoint: false, supportsMidConvoSystemMessages: true },
    { afterCheckpoint: true, supportsMidConvoSystemMessages: true },
    { afterCheckpoint: false, supportsMidConvoSystemMessages: false },
])(
    "native compaction matches Pi transcript conversion with checkpoint=$afterCheckpoint and in-place system updates=$supportsMidConvoSystemMessages",
    ({ afterCheckpoint, supportsMidConvoSystemMessages }) => {
        const initialTool = {
            name: "read",
            description: "Read a file.",
            parameters: Type.Object({ path: Type.String() }),
        };
        const grammarTool = createApplyPatchTool();
        const patch = "*** Begin Patch\n*** Add File: sample.txt\n+change\n*** End Patch";

        const model: Model<"openai-codex-responses"> = {
            id: "gpt-6.1-sol",
            name: "Reasoning model",
            provider: "openai-codex",
            api: "openai-codex-responses",
            baseUrl: "https://example.com/responses",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
            contextWindow: 200_000,
            maxTokens: 8192,
            compat: {
                supportsMidConvoSystemMessages,
                supportsAdditionalTools: true,
                supportsOpenAIGrammarTools: true,
            },
        };
        const reasoningItem = {
            type: "reasoning",
            id: "rs_context",
            encrypted_content: "sealed-reasoning",
            summary: [],
        };

        const messages: Message[] = [
            {
                role: "system",
                content: "base instructions",
                sections: { project: "base project rules" },
                toolsAdded: [initialTool],
                timestamp: 0,
            },
            { role: "user", content: "start", timestamp: 1 },
            {
                role: "system",
                content: "new instructions",
                sections: { project: "updated project rules" },
                toolsAdded: [grammarTool],
                timestamp: 2,
            },
            {
                role: "assistant",
                provider: model.provider,
                api: model.api,
                model: model.id,
                content: [
                    {
                        type: "thinking",
                        thinking: "",
                        thinkingSignature: JSON.stringify(reasoningItem),
                    },
                    {
                        type: "text",
                        text: "Working",
                        textSignature: '{"v":1,"id":"msg_answer","phase":"commentary"}',
                    },
                    {
                        type: "toolCall",
                        id: "call_read|fc_read",
                        name: "read",
                        namespace: "files",
                        arguments: { path: "sample.txt" },
                    },
                    {
                        type: "toolCall",
                        id: "call_patch|ctc_patch",
                        name: "apply_patch",
                        arguments: { patch },
                    },
                ],
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "toolUse",
                timestamp: 3,
            },
            {
                role: "toolResult",
                toolCallId: "call_read|fc_read",
                toolName: "read",
                content: [{ type: "text", text: "contents" }],
                isError: false,
                timestamp: 4,
            },
            {
                role: "toolResult",
                toolCallId: "call_patch|ctc_patch",
                toolName: "apply_patch",
                content: [{ type: "text", text: "changed" }],
                isError: false,
                timestamp: 5,
            },
            { role: "user", content: "continue", timestamp: 6 },
        ];

        const entries: SessionEntry[] = messages.map((message, index) => {
            let parentId: string | null = `entry-${index - 1}`;
            if (index === 0) parentId = null;

            return {
                type: "message",
                id: `entry-${index}`,
                parentId,
                timestamp: "2026-01-01T00:00:00.000Z",
                message,
            };
        });
        let selectedEntries = entries;
        let referenceMessages: Message[];

        if (afterCheckpoint) {
            selectedEntries = entries.slice(3);
            referenceMessages = [
                {
                    role: "system",
                    content: "",
                    toolsAdded: [initialTool, grammarTool],
                    timestamp: 0,
                },
                ...messages.slice(3),
            ];
        } else if (supportsMidConvoSystemMessages) {
            referenceMessages = [
                { role: "system", content: "", toolsAdded: [initialTool], timestamp: 0 },
                ...messages.slice(1),
            ];
        } else {
            referenceMessages = messages.filter((message) => message.role !== "system");
        }

        const expected = convertResponsesMessages(
            model,
            normalizeContext({ messages: referenceMessages }),
            new Set(["openai", "openai-codex", "opencode"]),
            {
                grammarToolInputProperties: createGrammarToolInputProperties([grammarTool], true),
                supportsMidConvoSystemMessages,
                supportsAdditionalTools: true,
                toolOptions: {
                    strict: null,
                    supportsStrictMode: true,
                    supportsOpenAIGrammarTools: true,
                },
            },
        );

        let input: readonly ResponsesInputItem[];
        if (afterCheckpoint) {
            input = serializeEntriesToResponsesInput(model, selectedEntries, entries).input;
        } else {
            const baseEvent = makeBeforeCompactEvent();
            const event: SessionBeforeCompactEvent = {
                ...baseEvent,
                branchEntries: entries,
                preparation: {
                    ...baseEvent.preparation,
                    firstKeptEntryId: "entry-6",
                    messagesToSummarize: messages
                        .slice(0, 6)
                        .filter((message) => message.role !== "system"),
                },
            };
            input = buildRemoteCompactionPromptInput(event, model, undefined).input;
        }

        assert.deepEqual(input, expected);
        assert.deepEqual(
            input.find((item) => item.type === "reasoning"),
            reasoningItem,
        );
        assert.equal(input.find((item) => item.type === "message")?.phase, "commentary");
        assert.equal(input.find((item) => item.type === "function_call")?.namespace, "files");
        assert.equal(input.find((item) => item.type === "custom_tool_call")?.input, patch);
        assert.equal(input.filter((item) => item.type === "custom_tool_call_output").length, 1);
        const transcript = JSON.stringify(input);
        assert.doesNotMatch(transcript, /base instructions|base project rules/);

        if (!afterCheckpoint && supportsMidConvoSystemMessages) {
            assert.match(transcript, /updated project rules/);
            const { input: tail } = serializeEntriesToResponsesInput(
                model,
                entries.slice(1),
                entries,
            );
            assert.deepEqual(
                tail.filter((item) => item.type === "additional_tools"),
                input.filter((item) => item.type === "additional_tools"),
            );
        } else {
            assert.doesNotMatch(transcript, /updated project rules/);
        }
    },
);

test("compaction without a cached request restores the patch format from the transcript for the target model", () => {
    const patch = createApplyPatchTool();
    const pi = testDouble<ExtensionAPI>({
        getActiveTools: () => ["apply_patch"],
        getAllTools: () => [
            { name: patch.name, description: patch.description, parameters: patch.parameters },
        ],
    });
    const [custom] = buildCompactionTools(pi, { supportsOpenAIGrammarTools: true }, [patch]) ?? [];
    assert.equal(custom?.type, "custom");
    const [json] = buildCompactionTools(pi, { supportsOpenAIGrammarTools: false }, [patch]) ?? [];
    assert.equal(json?.type, "function");
});

test("remote compaction requests always preserve encrypted reasoning context", () => {
    const liteRequest = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.6-sol",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });
    assert.deepEqual(liteRequest.reasoning, { effort: "low", context: "all_turns" });
    assert.deepEqual(liteRequest.include, ["reasoning.encrypted_content"]);

    const unknownModelRequest = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-future",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });
    assert.deepEqual(unknownModelRequest.reasoning, { summary: "auto" });
    assert.deepEqual(unknownModelRequest.include, ["reasoning.encrypted_content"]);
});

test("creates native compaction using remote compaction v2", async () => {
    let requestUrl = "";
    let requestBody: unknown;
    let requestAccountId: string | null = null;
    let requestHeaders = new Headers();
    const runtime = makeTestRuntime(async (input, init) => {
        requestUrl = String(input);
        requestBody = decodeRequestBody(init);
        requestHeaders = new Headers(init?.headers);
        requestAccountId = requestHeaders.get("ChatGPT-Account-ID");
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_1","created_at":123}}',
            "",
        ].join("\n");

        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent(),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(requestUrl, "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(requestAccountId, "account");
    assert.equal(requestHeaders.get("accept"), "text/event-stream");
    assert.equal(requestHeaders.get("content-encoding"), "zstd");
    assert.equal(requestHeaders.get("x-codex-beta-features"), "remote_compaction_v2");
    assert.equal(requestHeaders.has("version"), false);
    assert.equal(requestHeaders.get("x-codex-window-id"), "00000000-0000-7000-8000-000000000001");
    assert.equal(requestHeaders.get("x-client-request-id"), "session-1");
    assert.equal(requestHeaders.get("session-id"), "session-1");
    assert.equal(requestHeaders.get("thread-id"), "session-1");
    assert.deepEqual(JSON.parse(requestHeaders.get("x-codex-turn-metadata") ?? "null"), {
        installation_id: "session-1",
        session_id: "session-1",
        thread_id: "session-1",
        turn_id: "00000000-0000-7000-8000-000000000001",
        window_id: "00000000-0000-7000-8000-000000000001",
        request_kind: "compaction",
        compaction: {
            trigger: "manual",
            reason: "user_requested",
            implementation: "responses_compaction_v2",
            phase: "standalone_turn",
            strategy: "memento",
        },
        turn_started_at_unix_ms: 1_700_000_000_000,
    });
    assert.ok(isRecord(requestBody));
    assert.equal(requestBody.model, "gpt-5.5");
    assert.doesNotMatch(JSON.stringify(requestBody), /comp_?hash/i);
    assert.deepEqual(responseInput(requestBody).at(-1), {
        type: "compaction_trigger",
    });
    assert.deepEqual(requestBody.tools, [
        {
            type: "function",
            name: "read",
            description: "Read a file.",
            parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
            },
            strict: null,
        },
    ]);
    assert.ok(isRecord(requestBody.client_metadata));
    assert.equal(
        requestBody.client_metadata["x-codex-window-id"],
        "00000000-0000-7000-8000-000000000001",
    );
    assert.equal(
        requestBody.client_metadata["x-codex-turn-metadata"],
        requestHeaders.get("x-codex-turn-metadata"),
    );
    const compaction = result?.compaction;
    assert.ok(compaction);
    assert.equal(compaction.details.strategy, "pi-codex-core-remote-compaction-v2");
    assert.equal(compaction.details.model, "gpt-5.5");
    assert.equal(compaction.details.compHash, "2911");
    assert.deepEqual(compaction.details.compactedWindow, [
        {
            role: "user",
            content: [{ type: "input_text", text: "keep this request" }],
        },
        { type: "compaction", encrypted_content: "sealed" },
    ]);
    assert.equal(compaction.details.windowNumber, 1);
    assert.equal(compaction.details.firstWindowId, compaction.details.windowId);
    assert.equal(compaction.details.previousWindowId, undefined);
    assert.equal(Object.hasOwn(compaction.details, "replacementInput"), false);
    assert.equal(compaction.details.worldState.cwd, "/workspace");
    assert.equal(compaction.details.worldState.model, "openai-codex/gpt-5.5");
    assert.deepEqual(compaction.details.worldState.activeToolNames, ["read"]);
});

test("reuses captured provider fields and records compaction cache usage", async () => {
    const sessionId = "captured-provider-template-session";
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        return new Response(
            [
                "event: response.output_item.done",
                'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-template"}}',
                "",
                "event: response.completed",
                'data: {"type":"response.completed","response":{"id":"resp_template","usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":900,"cache_write_tokens":100},"output_tokens":50,"output_tokens_details":{"reasoning_tokens":20},"total_tokens":1250}}}',
                "",
            ].join("\n"),
            { status: 200 },
        );
    });

    try {
        captureProviderRequestTemplate(
            sessionId,
            {
                model: "gpt-5.5",
                instructions: "captured final provider instructions",
                input: [{ role: "user", content: "previous turn" }],
                tools: [
                    {
                        type: "function",
                        name: "read",
                        description: "Captured provider-ready read definition.",
                        parameters: {
                            type: "object",
                            properties: { path: { type: "string", captured: true } },
                        },
                        strict: false,
                    },
                ],
                prompt_cache_key: "captured-cache-key",
                reasoning: { effort: "high", summary: "auto" },
            },
            { activeToolNames: ["read"] },
        );

        const result = await handleCodexNativeCompaction(
            makeBeforeCompactEvent(),
            makeNativeCompactionContext({ sessionId }),
            {
                ...DEFAULT_CODEX_CORE_CONFIG,
                compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
                openai: {
                    ...DEFAULT_CODEX_CORE_CONFIG.openai,
                    compactionReasoning: "current",
                },
            },
            makeCompactionApi(),
            runtime,
        );

        assert.ok(isRecord(requestBody));
        assert.equal(requestBody.instructions, "captured final provider instructions");
        assert.equal(requestBody.prompt_cache_key, "captured-cache-key");
        assert.deepEqual(requestBody.reasoning, { effort: "high", summary: "auto" });
        assert.ok(Array.isArray(requestBody.tools));
        assert.deepEqual(requestBody.tools, [
            {
                type: "function",
                name: "read",
                description: "Captured provider-ready read definition.",
                parameters: {
                    type: "object",
                    properties: { path: { type: "string", captured: true } },
                },
                strict: false,
            },
        ]);
        const compaction = result?.compaction;
        assert.ok(compaction);
        const requestMeta = compaction.details.requestMeta;
        assert.ok(requestMeta);
        assert.equal(requestMeta.providerTemplateUsed, true);
        assert.equal(requestMeta.inputTokens, 1200);
        assert.equal(requestMeta.cachedInputTokens, 900);
        assert.ok(compaction.usage);
        assert.deepEqual(
            { ...compaction.usage, cost: undefined },
            {
                input: 200,
                output: 50,
                cacheRead: 900,
                cacheWrite: 100,
                reasoning: 20,
                totalTokens: 1250,
                cost: undefined,
            },
        );
        assert.ok(Math.abs(compaction.usage.cost.total - 0.00133) < 1e-12);
        assert.equal(isNativeCompactionDetails(compaction.details), true);
    } finally {
        clearProviderRequestTemplate(sessionId);
    }
});

test.each([
    { modelId: "gpt-5.5", fast: true, responseTier: "default", expectedCost: 0.003325 },
    { modelId: "gpt-6.1-sol", fast: true, responseTier: undefined, expectedCost: 0.00266 },
    { modelId: "gpt-6.1-sol", fast: false, responseTier: "priority", expectedCost: 0.00266 },
    { modelId: "gpt-6.1-sol", fast: true, responseTier: "flex", expectedCost: 0.000665 },
])(
    "prices $modelId compaction using the effective service tier ($responseTier)",
    async ({ modelId, fast, responseTier, expectedCost }) => {
        const response = {
            id: "resp_pricing",
            service_tier: responseTier,
            usage: {
                input_tokens: 1200,
                input_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 },
                output_tokens: 50,
                total_tokens: 1250,
            },
        };
        const runtime = makeTestRuntime(
            async () =>
                new Response(
                    [
                        "event: response.output_item.done",
                        'data: {"item":{"type":"compaction","encrypted_content":"sealed-pricing"}}',
                        "",
                        "event: response.completed",
                        `data: ${JSON.stringify({ response })}`,
                        "",
                    ].join("\n"),
                    { status: 200 },
                ),
        );
        const result = await handleCodexNativeCompaction(
            makeBeforeCompactEvent(),
            makeNativeCompactionContext({ modelId }),
            { ...DEFAULT_CODEX_CORE_CONFIG, openai: { ...DEFAULT_CODEX_CORE_CONFIG.openai, fast } },
            makeCompactionApi(),
            runtime,
        );
        const usage = result?.compaction?.usage;
        assert.ok(usage);
        assert.ok(Math.abs(usage.cost.total - expectedCost) < 1e-12);
        assert.equal(usage.totalTokens, 1250);
        assert.equal(usage.cacheRead, 900);
    },
);

test("cancels an invalid retained-context boundary", async () => {
    let requested = false;
    const runtime = makeTestRuntime(async () => {
        requested = true;
        return new Response("unexpected");
    });
    const event = makeBeforeCompactEvent({
        branchEntries: [messageEntry("entry-1", null, userMessage("hello"))],
        firstKeptEntryId: "missing-entry",
    });

    const result = await handleCodexNativeCompaction(
        event,
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.deepEqual(result, { cancel: true });
    assert.equal(requested, false);
});

test("removes response item ids from remote compaction history", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        return new Response(
            [
                "event: response.output_item.done",
                'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed"}}',
                "",
                "event: response.completed",
                'data: {"type":"response.completed","response":{"id":"resp_ids"}}',
                "",
            ].join("\n"),
            { status: 200 },
        );
    });

    const branchEntries = [
        messageEntry("entry-1", null, userMessage("inspect ids")),
        messageEntry(
            "entry-2",
            "entry-1",
            assistantMessage([
                { type: "text", text: "calling read" },
                {
                    type: "toolCall",
                    id: "call_read|fc_server_item",
                    name: "read",
                    arguments: { path: "README.md" },
                },
            ]),
        ),
        messageEntry(
            "entry-3",
            "entry-2",
            toolResultMessage("call_read|fc_server_item", "contents"),
        ),
    ];

    await handleCodexNativeCompaction(
        makeBeforeCompactEvent({ branchEntries }),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    const input = responseInput(requestBody);
    assert.ok(input.some((item) => isRecord(item) && item.type === "function_call"));
    assert.equal(
        input.some((item) => isRecord(item) && Object.hasOwn(item, "id")),
        false,
    );
});

test("creates GPT-5.6 native compaction with Responses Lite", async () => {
    let requestBody: unknown;
    let responsesLiteHeader: string | null = null;
    let turnMetadataHeader: string | null = null;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const headers = new Headers(init?.headers);
        responsesLiteHeader = headers.get(CODEX_RESPONSES_LITE_HEADER);
        turnMetadataHeader = headers.get("x-codex-turn-metadata");
        return new Response(
            [
                "event: response.output_item.done",
                'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-lite"}}',
                "",
                "event: response.completed",
                'data: {"type":"response.completed","response":{"id":"resp_lite","created_at":123}}',
                "",
            ].join("\n"),
            { status: 200 },
        );
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({ reason: "overflow" }),
        makeNativeCompactionContext({ modelId: "gpt-5.6-sol", contextWindow: 272_000 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
            openai: {
                ...DEFAULT_CODEX_CORE_CONFIG.openai,
                compactionReasoning: "current",
            },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(responsesLiteHeader, "true");
    assert.ok(turnMetadataHeader);
    const turnMetadata: unknown = JSON.parse(turnMetadataHeader);
    assert.ok(isRecord(turnMetadata));
    assert.deepEqual(turnMetadata.compaction, {
        trigger: "auto",
        reason: "context_limit",
        implementation: "responses_compaction_v2",
        phase: "standalone_turn",
        strategy: "memento",
    });
    assert.ok(isRecord(requestBody));
    assert.equal(Object.hasOwn(requestBody, "instructions"), false);
    assert.equal(Object.hasOwn(requestBody, "tools"), false);
    assert.equal(requestBody.parallel_tool_calls, false);
    assert.deepEqual(requestBody.reasoning, { effort: "low", context: "all_turns" });
    assert.ok(isRecord(requestBody.client_metadata));
    assert.equal(requestBody.client_metadata[CODEX_RESPONSES_LITE_CLIENT_METADATA_KEY], "true");
    assert.equal(
        requestBody.client_metadata["x-codex-window-id"],
        "00000000-0000-7000-8000-000000000001",
    );
    const input = responseInput(requestBody);
    const firstInput = input[0];
    assert.ok(isRecord(firstInput));
    assert.match(String(firstInput.id), /^at_[0-9a-f-]{36}$/);
    assert.deepEqual(firstInput, {
        id: firstInput.id,
        type: "additional_tools",
        role: "developer",
        tools: [
            {
                type: "function",
                name: "read",
                description: "Read a file.",
                parameters: {
                    type: "object",
                    properties: { path: { type: "string" } },
                    required: ["path"],
                },
                strict: null,
            },
        ],
    });
    const secondInput = input[1];
    assert.ok(isRecord(secondInput));
    assert.match(String(secondInput.id), /^msg_[0-9a-f-]{36}$/);
    assert.deepEqual(secondInput, {
        id: secondInput.id,
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "system prompt" }],
    });
    assert.deepEqual(input.at(-1), { type: "compaction_trigger" });
    assert.equal(result?.compaction?.details.model, "gpt-5.6-sol");
});

test("reports bounded redacted remote compaction HTTP error details", async () => {
    const runtime = makeTestRuntime(
        async () =>
            new Response(
                JSON.stringify({
                    error: {
                        type: "invalid_request_error",
                        code: "missing_beta",
                        message: "Requires remote_compaction_v2; Bearer secret-token must not leak",
                    },
                }),
                {
                    status: 400,
                    headers: { "x-request-id": "request-123" },
                },
            ),
    );
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.6-sol",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: new Headers() },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isErr());
    assert.match(result.error.message, /type=invalid_request_error/);
    assert.match(result.error.message, /code=missing_beta/);
    assert.match(result.error.message, /Requires remote_compaction_v2/);
    assert.match(result.error.message, /Bearer \[redacted\]/);
    assert.match(result.error.message, /request_id=request-123/);
    assert.doesNotMatch(result.error.message, /secret-token/);
});

test.each([
    { field: "type", error: { type: "a" }, requestId: "", detail: "type=[redacted]" },
    { field: "code", error: { code: "a" }, requestId: "", detail: "code=[redacted]" },
    { field: "message", error: { message: "a" }, requestId: "", detail: "message=[redacted]" },
    { field: "request ID", error: {}, requestId: "a", detail: "request_id=[redacted]" },
])(
    "redacts the request credential echoed as the HTTP error $field",
    async ({ error, requestId, detail }) => {
        const runtime = makeTestRuntime(async (_url, init) => {
            assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer a");
            return new Response(JSON.stringify({ error }), {
                status: 400,
                headers: { "x-request-id": requestId },
            });
        });
        const request = buildRemoteCompactionV2Request({
            sessionId: "session",
            model: "gpt-5.6-sol",
            input: [{ role: "user", content: "compact" }],
            instructions: "system",
            promptCacheKey: "session",
            verbosity: "low",
            fast: false,
        });

        const result = await executeRemoteCompactionV2(
            {
                responsesUrl: "https://example.test/responses",
                headers: new Headers({ Authorization: "Bearer a" }),
            },
            request,
            { signal: new AbortController().signal, services: runtime },
        );

        assert.ok(result.isErr());
        assert.equal(result.error._tag, "CodexHttpRequestFailed");
        assert.equal(
            result.error.message,
            `Codex remote compaction failed with HTTP 400. ${detail}`,
        );
    },
);

test("reports top-level Codex compatibility error details", async () => {
    const runtime = makeTestRuntime(
        async () =>
            new Response(
                JSON.stringify({
                    detail: "The model requires a newer version of Codex.",
                }),
                { status: 400 },
            ),
    );
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.6-sol",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: new Headers() },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isErr());
    assert.match(result.error.message, /message=The model requires a newer version of Codex/);
});

test("retries transient remote compaction failures", async () => {
    let attempts = 0;
    const requestBodies: BodyInit[] = [];
    const decodedRequests: unknown[] = [];
    const requestHeaders: Headers[] = [];
    const runtime = makeTestRuntime(async (_input, init) => {
        attempts += 1;
        assert.ok(init?.body);
        requestBodies.push(init.body);
        decodedRequests.push(decodeRequestBody(init));
        requestHeaders.push(new Headers(init.headers));

        if (attempts === 1) return new Response("temporary", { status: 500 });
        return new Response(
            [
                "event: response.output_item.done",
                'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"retried"}}',
                "",
                "event: response.completed",
                'data: {"type":"response.completed","response":{"id":"resp_retry"}}',
                "",
            ].join("\n"),
            { status: 200 },
        );
    });
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.5",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const sourceHeaders = new Headers({
        "content-type": "application/json",
        "x-existing-header": "preserved",
    });
    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: sourceHeaders },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isOk());
    assert.equal(attempts, 2);
    assert.equal(requestBodies.length, 2);
    assert.equal(requestBodies.at(0), requestBodies.at(1));
    assert.deepEqual(decodedRequests, [request, request]);

    for (const headers of requestHeaders) {
        assert.equal(headers.get("accept"), "text/event-stream");
        assert.equal(headers.get("content-encoding"), "zstd");
        assert.equal(headers.get("content-type"), "application/json");
        assert.equal(headers.get("x-existing-header"), "preserved");
    }

    assert.equal(sourceHeaders.get("accept"), null);
    assert.equal(sourceHeaders.get("content-encoding"), null);
    assert.equal(result.value.compactionOutput.encrypted_content, "retried");
});

test("does not retry HTTP 429 compaction responses", async () => {
    let attempts = 0;
    const runtime = makeTestRuntime(async () => {
        attempts += 1;
        return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "60" },
        });
    });
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.5",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: new Headers() },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isErr());
    assert.equal(result.error._tag, "CodexHttpRequestFailed");
    assert.equal(attempts, 1);
});

test("times out and retries idle remote compaction streams", async () => {
    let attempts = 0;
    let cancellations = 0;
    const attemptSignals: AbortSignal[] = [];
    const runtime: CodexRuntime = {
        ...makeTestRuntime(async (_input, init) => {
            const previousSignal = attemptSignals.at(-1);
            if (previousSignal) assert.equal(previousSignal.aborted, true);
            assert.ok(init?.signal);
            attemptSignals.push(init.signal);
            attempts += 1;
            const body = new ReadableStream<Uint8Array>({
                cancel() {
                    cancellations += 1;
                },
            });

            return new Response(body, { status: 200 });
        }),
        scheduler: {
            set(_delayMs, task) {
                task();

                return { cancel() {} };
            },
        },
    };
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.5",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: new Headers() },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isErr());
    assert.equal(result.error._tag, "CodexNetworkUnavailable");
    assert.equal(attempts, 3);
    assert.equal(cancellations, 3);
    assert.equal(
        attemptSignals.every((signal) => signal.aborted),
        true,
    );
});

test("does not retry unexpected stream-processing exceptions", async () => {
    let attempts = 0;
    let attemptSignal: AbortSignal | null | undefined;
    const runtime: CodexRuntime = {
        ...makeTestRuntime(async (_input, init) => {
            attempts += 1;
            attemptSignal = init?.signal;
            return new Response(new ReadableStream<Uint8Array>(), { status: 200 });
        }),
        scheduler: {
            set() {
                throw new TypeError("scheduler defect");
            },
        },
    };
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.5",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    await assert.rejects(
        executeRemoteCompactionV2(
            { responsesUrl: "https://example.test/responses", headers: new Headers() },
            request,
            { signal: new AbortController().signal, services: runtime },
        ),
        /scheduler defect/,
    );
    assert.equal(attempts, 1);
    assert.equal(attemptSignal?.aborted, true);
});

test("rejects malformed remote compaction output items", async () => {
    const runtime = makeTestRuntime(
        async () =>
            new Response(
                [
                    "event: response.output_item.done",
                    'data: {"type":"response.output_item.done","item":{"type":"compaction"}}',
                    "",
                    "event: response.completed",
                    'data: {"type":"response.completed","response":{"id":"resp_malformed"}}',
                    "",
                ].join("\n"),
                { status: 200 },
            ),
    );
    const request = buildRemoteCompactionV2Request({
        sessionId: "session",
        model: "gpt-5.5",
        input: [{ role: "user", content: "compact" }],
        instructions: "system",
        promptCacheKey: "session",
        verbosity: "low",
        fast: false,
    });

    const result = await executeRemoteCompactionV2(
        { responsesUrl: "https://example.test/responses", headers: new Headers() },
        request,
        { signal: new AbortController().signal, services: runtime },
    );

    assert.ok(result.isErr());
    assert.equal(result.error._tag, "CodexUnexpectedResponse");
    assert.match(result.error.message, /expected exactly one compaction output item/i);
});

test("rejects persisted native windows with malformed compaction output", () => {
    const entry = nativeCompactionEntry({
        id: "malformed-native",
        firstKeptEntryId: "entry-old",
    });
    assert.ok(isRecord(entry.details));

    assert.equal(
        isNativeCompactionDetails({
            ...entry.details,
            compactedWindow: [{ type: "compaction" }],
        }),
        false,
    );
});

test("streams remote compaction SSE without buffering response text", async () => {
    let textCalled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(
                encoder.encode(
                    [
                        "event: response.output_item.done",
                        'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"streamed"}}',
                        "",
                        "",
                    ].join("\n"),
                ),
            );
            controller.enqueue(
                encoder.encode(
                    [
                        "event: response.completed",
                        'data: {"type":"response.completed","response":{"id":"resp_stream","created_at":123}}',
                        "",
                        "",
                    ].join("\n"),
                ),
            );
            controller.close();
        },
    });
    const response = {
        ok: true,
        status: 200,
        body,
        text: async () => {
            textCalled = true;
            throw new Error("response text should not be buffered");
        },
    };
    const runtime = makeTestRuntime(async () => testDouble<Response>(response));

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent(),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(textCalled, false);
    assert.deepEqual(result?.compaction?.details.compactedWindow.at(-1), {
        type: "compaction",
        encrypted_content: "streamed",
    });
});

test("cancels remote compaction streams with oversized pending SSE events", async () => {
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(`data: ${"x".repeat(1_000_001)}`));
        },
        cancel() {
            streamCancelled = true;
        },
    });
    const response = {
        ok: true,
        status: 200,
        body,
        text: async () => {
            throw new Error("response text should not be buffered");
        },
    };
    const runtime = makeTestRuntime(async () => testDouble<Response>(response));

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent(),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(result, undefined);
    assert.equal(streamCancelled, true);
});

test.each(["custom_tool_call_output", "tool_search_output", "function_call_output"])(
    "shrinks old %s without dropping a checkpoint, incremental tools or recent evidence",
    (type) => {
        const tools = [{ type: "function", name: "read", parameters: {} }];
        const initial = { type: "additional_tools", role: "developer", tools };
        const delta = {
            type: "additional_tools",
            role: "developer",
            tools: [{ type: "function", name: "inspect" }],
        };
        const checkpoint = { type: "compaction", encrypted_content: "opaque" };
        const recent = {
            type: "custom_tool_call_output",
            call_id: "recent",
            output: "fresh ".repeat(1100),
        };
        const old: ResponsesInputItem = { type, call_id: "old", output: "large ".repeat(1000) };
        let output = old;

        if (type === "tool_search_output")
            output = {
                type,
                call_id: "old",
                tools: [{ name: "load", description: "large ".repeat(1000) }],
            };

        const request = buildRemoteCompactionV2Request({
            sessionId: "session",
            model: "gpt-6.3-astra",
            promptCacheKey: "cache",
            verbosity: "low",
            fast: false,
            instructions: "rules",
            tools,
            input: [checkpoint, initial, output, delta, recent],
        });
        const result = shrinkRemoteCompactionRequestForContextWindow(request, 2100);
        assert.equal(result.kind, "ok");
        assert.equal(result.rewrittenToolOutputs, 1);
        assert.equal(result.request.tools, undefined);
        const declarations = result.promptInput.filter((item) => item.type === "additional_tools");
        assert.deepEqual(
            declarations.map((item) => item.tools),
            [tools, delta.tools],
        );
        assert.deepEqual(result.promptInput.slice(-4, -3), [checkpoint]);
        const rewritten = result.promptInput.at(-3);
        assert.equal(rewritten?.call_id, "old");

        if (type === "tool_search_output") assert.deepEqual(rewritten.tools, []);
        else
            assert.equal(
                rewritten.output,
                "Output exceeded the available model context and was truncated",
            );

        assert.deepEqual(result.promptInput.slice(-2), [delta, recent]);
        assert.equal(request.input.at(-4)?.call_id, "old");
    },
);

test("estimates visible UTF-8 bytes without metadata, outer escaping or transport IDs", () => {
    const request = buildRemoteCompactionV2Request({
        sessionId: "s",
        model: "gpt-5.5",
        promptCacheKey: "cache".repeat(500),
        verbosity: "low",
        fast: false,
        instructions: "abcd",
        input: [
            {
                role: "user",
                content: [{ type: "input_text", text: 'é\n"' }],
                metadata: { extra: "hidden".repeat(300) },
            },
            { type: "configuration_update", reasoning: { effort: "high" } },
        ],
    });
    const result = shrinkRemoteCompactionRequestForContextWindow(request, 100);
    assert.equal(result.estimatedTokensBefore, 2);
    assert.equal(result.kind, "ok");
});

test("chains previous native compaction into the next remote v2 request", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-new"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_2","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                nativeCompactionEntry({ id: "compact-1", firstKeptEntryId: "entry-old" }),
                messageEntry("entry-tail", "compact-1", userMessage("new live tail")),
            ],
            firstKeptEntryId: "entry-tail",
        }),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.ok(isRecord(requestBody));
    assert.deepEqual(responseInput(requestBody).slice(0, 3), [
        { type: "compaction", encrypted_content: "opaque" },
        { role: "user", content: [{ type: "input_text", text: "new live tail" }] },
        { type: "compaction_trigger" },
    ]);
    const compaction = result?.compaction;
    assert.ok(compaction);
    assert.equal(compaction.details.requestMeta?.previousCompactionEntryId, "compact-1");
    assert.equal(compaction.details.windowNumber, 2);
    assert.equal(compaction.details.previousWindowId, "window-1");
    assert.equal(compaction.details.firstWindowId, "window-1");
    assert.equal(compaction.details.sourceCompactionEntryId, "compact-1");
    assert.deepEqual(compaction.details.compactedWindow, [
        { role: "user", content: [{ type: "input_text", text: "new live tail" }] },
        { type: "compaction", encrypted_content: "sealed-new" },
    ]);
});

test("refuses incompatible models when creating or chaining native compaction", async () => {
    for (const testCase of [
        {
            name: "configured compaction model",
            event: makeBeforeCompactEvent(),
            configModel: "gpt-5.5",
        },
        {
            name: "previous legacy checkpoint",
            event: makeBeforeCompactEvent({
                branchEntries: [
                    nativeCompactionEntry({
                        id: "compact-legacy",
                        firstKeptEntryId: "entry-old",
                        model: "gpt-5.5",
                    }),
                    messageEntry("entry-tail", "compact-legacy", userMessage("new live tail")),
                ],
                firstKeptEntryId: "entry-tail",
            }),
            configModel: "current",
        },
    ] as const) {
        let requestCount = 0;
        const runtime = makeTestRuntime(async () => {
            requestCount += 1;
            return new Response("unexpected request", { status: 500 });
        });

        const result = await handleCodexNativeCompaction(
            testCase.event,
            makeNativeCompactionContext({ modelId: "gpt-5.6-sol" }),
            {
                ...DEFAULT_CODEX_CORE_CONFIG,
                compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
                openai: {
                    ...DEFAULT_CODEX_CORE_CONFIG.openai,
                    compactionModel: testCase.configModel,
                },
            },
            makeCompactionApi(),
            runtime,
        );

        assert.equal(result, undefined, testCase.name);
        assert.equal(requestCount, 0, testCase.name);
    }
});

test("uses Pi's active summary boundary instead of superseded raw history", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        return new Response(
            [
                "event: response.output_item.done",
                'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"active-history"}}',
                "",
                "event: response.completed",
                'data: {"type":"response.completed","response":{"id":"resp_active_history"}}',
                "",
            ].join("\n"),
            { status: 200 },
        );
    });

    const branchEntries = [
        messageEntry("superseded", null, userMessage("superseded raw instruction")),
        messageEntry("active-old", "superseded", userMessage("active old context")),
        messageEntry("active-tail", "active-old", userMessage("active tail")),
        {
            type: "compaction",
            id: "pi-compaction",
            parentId: "active-tail",
            summary: "authoritative Pi summary",
            firstKeptEntryId: "active-old",
            tokensBefore: 100,
        },
        messageEntry("recent", "pi-compaction", userMessage("recent request")),
    ];

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries,
            firstKeptEntryId: "active-tail",
            previousSummary: "authoritative Pi summary",
            messagesToSummarize: [userMessage("active old context")],
        }),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.ok(result?.compaction);
    const serializedRequest = JSON.stringify(requestBody);
    assert.doesNotMatch(serializedRequest, /superseded raw instruction/);
    assert.match(serializedRequest, /authoritative Pi summary/);
    assert.match(serializedRequest, /active tail/);
    assert.match(serializedRequest, /recent request/);
    assert.equal(serializedRequest.match(/authoritative Pi summary/g)?.length, 1);
});

test("native compaction inserts synthetic output for missing tool results", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-missing-tool-result"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_missing_tool_result","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry(
                    "assistant-tool",
                    null,
                    assistantMessage([
                        {
                            type: "toolCall",
                            id: "call/missing|item/missing",
                            name: "read",
                            arguments: { path: "missing.txt" },
                        },
                    ]),
                ),
                messageEntry("user-after-tool", "assistant-tool", userMessage("please continue")),
            ],
            firstKeptEntryId: "user-after-tool",
        }),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.ok(result?.compaction);
    assert.ok(isRecord(requestBody));
    const requestInput = responseInput(requestBody);
    const callIndex = requestInput.findIndex(
        (item) => isRecord(item) && item.type === "function_call",
    );
    const syntheticOutputIndex = requestInput.findIndex(
        (item) =>
            isRecord(item) &&
            item.type === "function_call_output" &&
            item.output === "No result provided",
    );
    const userIndex = requestInput.findIndex(
        (item) => isRecord(item) && textFromResponseItem(item) === "please continue",
    );

    assert.ok(callIndex >= 0);
    assert.ok(syntheticOutputIndex > callIndex);
    assert.ok(userIndex > syntheticOutputIndex);
    assert.deepEqual(requestInput[syntheticOutputIndex], {
        type: "function_call_output",
        call_id: "call/missing",
        output: "No result provided",
    });
});

test.each([
    { encryptedContent: undefined, expectedTokens: 0 },
    { encryptedContent: null, expectedTokens: 0 },
    { encryptedContent: "", expectedTokens: 0 },
    { encryptedContent: "x".repeat(866), expectedTokens: 0 },
    { encryptedContent: "x".repeat(867), expectedTokens: 0 },
    { encryptedContent: "x".repeat(868), expectedTokens: 1 },
    { encryptedContent: "x".repeat(872), expectedTokens: 1 },
    { encryptedContent: "x".repeat(873), expectedTokens: 1 },
    { encryptedContent: "x".repeat(874), expectedTokens: 2 },
    { encryptedContent: "q7X9".repeat(1500), expectedTokens: 963 },
    { encryptedContent: "é".repeat(434), expectedTokens: 1 },
])(
    "uses upstream reasoning byte accounting ($expectedTokens tokens, case %#)",
    ({ encryptedContent, expectedTokens }) => {
        const reasoningItem = {
            type: "reasoning",
            id: "rs_budget",
            encrypted_content: encryptedContent,
            summary: [{ type: "summary_text", text: "visible summary ".repeat(100) }],
            content: [{ type: "reasoning_text", text: "plaintext reasoning ".repeat(100) }],
        };
        const requestParts = {
            model: "gpt-6-sol",
            sessionId: "reasoning-budget",
            instructions: "system",
            promptCacheKey: "reasoning-budget",
            verbosity: "low",
            fast: false,
            reasoning: { effort: "medium" },
        };
        const emptyRequest = buildRemoteCompactionV2Request({ ...requestParts, input: [] });
        const request = buildRemoteCompactionV2Request({
            ...requestParts,
            input: [reasoningItem],
        });
        const empty = shrinkRemoteCompactionRequestForContextWindow(emptyRequest, undefined);
        const result = shrinkRemoteCompactionRequestForContextWindow(request, undefined);
        assert.equal(result.estimatedTokensAfter - empty.estimatedTokensAfter, expectedTokens);
        assert.equal(result.rewrittenToolOutputs, 0);
        assert.equal(reasoningItem.encrypted_content, encryptedContent);
        assert.equal(result.kind, "ok");
        const { id: _id, ...expectedItem } = reasoningItem;
        assert.deepEqual(
            result.promptInput.find((item) => item.type === "reasoning"),
            expectedItem,
        );
    },
);

test.each([
    { contextWindow: undefined, expectedBudget: undefined },
    { contextWindow: null, expectedBudget: undefined },
    { contextWindow: 0, expectedBudget: undefined },
    { contextWindow: -1, expectedBudget: undefined },
    { contextWindow: Number.NaN, expectedBudget: undefined },
    { contextWindow: Number.POSITIVE_INFINITY, expectedBudget: undefined },
    { contextWindow: 2_001, expectedBudget: 1_900 },
    { contextWindow: 2_000.5, expectedBudget: 1_900 },
])(
    "handles unknown or fractional request context windows ($contextWindow)",
    ({ contextWindow, expectedBudget }) => {
        const request = buildRemoteCompactionV2Request({
            sessionId: "context-window-validation",
            model: "gpt-5.5",
            input: [{ type: "function_call_output", call_id: "call/test", output: "evidence" }],
            instructions: "system",
            promptCacheKey: "test",
            verbosity: "low",
            fast: false,
        });
        const result = shrinkRemoteCompactionRequestForContextWindow(request, contextWindow);
        assert.equal(result.kind, "ok");
        assert.equal(result.budgetTokens, expectedBudget);
        assert.equal(result.rewrittenToolOutputs, 0);
    },
);

test.each([
    { model: "gpt-5.5", estimatedTokens: 401_543, expected: "ok" },
    { model: "gpt-6.1-sol", estimatedTokens: 401_543, expected: "ok" },
    { model: "gpt-5.5", estimatedTokens: 475_000, expected: "ok" },
    { model: "gpt-6.1-sol", estimatedTokens: 475_000, expected: "ok" },
    { model: "gpt-5.5", estimatedTokens: 475_001, expected: "too_large" },
    { model: "gpt-6.1-sol", estimatedTokens: 475_001, expected: "too_large" },
])(
    "uses a separate usable-context budget for $model at $estimatedTokens tokens",
    ({ model, estimatedTokens, expected }) => {
        const parts = {
            sessionId: "separate-compaction-budgets",
            model,
            instructions: "system",
            promptCacheKey: "budget-test",
            verbosity: "low",
            fast: false,
        };
        const empty = shrinkRemoteCompactionRequestForContextWindow(
            buildRemoteCompactionV2Request({ ...parts, input: [] }),
            undefined,
        );

        // Match Codex's encrypted-reasoning estimate without tokenizing ciphertext.
        const reasoningTokens = estimatedTokens - empty.estimatedTokensAfter;
        const encryptedContent = "x".repeat(Math.ceil(((reasoningTokens * 4 + 650) * 4) / 3));
        const input = [{ type: "reasoning", encrypted_content: encryptedContent, summary: [] }];
        const request = buildRemoteCompactionV2Request({ ...parts, input });
        const result = shrinkRemoteCompactionRequestForContextWindow(request, 500_000);
        assert.equal(result.estimatedTokensAfter, estimatedTokens);
        assert.equal(result.kind, expected);
        assert.equal(result.budgetTokens, 475_000);
        assert.equal(result.rewrittenToolOutputs, 0);

        if (result.kind === "ok") {
            assert.deepEqual(result.request, request);
            assert.equal(
                result.promptInput.find((item) => item.type === "reasoning")?.encrypted_content,
                encryptedContent,
            );
        }
    },
);

test.each(["gpt-5.5", "gpt-6.1-sol"])(
    "sends native compaction above the auto trigger without losing tool evidence for %s",
    async (modelId) => {
        let requestBody: unknown;
        const runtime = makeTestRuntime(async (_input, init) => {
            requestBody = decodeRequestBody(init);
            return new Response(
                [
                    "event: response.output_item.done",
                    'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-above-trigger"}}',
                    "",
                    "event: response.completed",
                    'data: {"type":"response.completed","response":{"id":"resp_above_trigger","created_at":123}}',
                    "",
                ].join("\n"),
                { status: 200 },
            );
        });
        const encryptedContent = "x".repeat(2_140_000);
        const toolOutput = "useful evidence that should not be truncated";
        const warnings: string[] = [];
        const result = await handleCodexNativeCompaction(
            makeBeforeCompactEvent({
                branchEntries: [
                    messageEntry("reasoning", null, {
                        ...assistantMessage([
                            {
                                type: "thinking",
                                thinking: "",
                                thinkingSignature: JSON.stringify({
                                    type: "reasoning",
                                    encrypted_content: encryptedContent,
                                    summary: [],
                                }),
                            },
                            {
                                type: "toolCall",
                                id: "call/evidence|item/evidence",
                                name: "read",
                                arguments: { path: "evidence.txt" },
                            },
                        ]),
                        model: modelId,
                    }),
                    messageEntry(
                        "evidence",
                        "reasoning",
                        toolResultMessage("call/evidence|item/evidence", toolOutput),
                    ),
                    messageEntry("continue", "evidence", userMessage("continue")),
                ],
                firstKeptEntryId: "continue",
            }),
            makeNativeCompactionContext({ modelId, contextWindow: 500_000, warnings }),
            DEFAULT_CODEX_CORE_CONFIG,
            makeCompactionApi(),
            runtime,
        );
        assert.ok(result?.compaction);
        assert.equal(result.compaction.details.requestMeta?.rewrittenToolOutputs, 0);
        assert.deepEqual(warnings, []);
        const input = responseInput(requestBody);
        assert.equal(
            JsonObjectDecoder.Parse(
                input.find((item) => isRecord(item) && item.type === "reasoning"),
            ).encrypted_content,
            encryptedContent,
        );
        assert.equal(
            JsonObjectDecoder.Parse(
                input.find((item) => isRecord(item) && item.type === "function_call_output"),
            ).output,
            toolOutput,
        );
    },
);

test.each(["gpt-5.5", "gpt-6.1-sol"])(
    "reports a local usable-context fallback without sending oversized protected input for %s",
    async (modelId) => {
        let fetchCalls = 0;
        const warnings: string[] = [];
        const runtime = makeTestRuntime(async () => {
            fetchCalls += 1;
            throw new Error("oversized request must not be sent");
        });
        const encryptedContent = "x".repeat(2_560_000);
        const result = await handleCodexNativeCompaction(
            makeBeforeCompactEvent({
                branchEntries: [
                    messageEntry("oversized-reasoning", null, {
                        ...assistantMessage([
                            {
                                type: "thinking",
                                thinking: "",
                                thinkingSignature: JSON.stringify({
                                    type: "reasoning",
                                    encrypted_content: encryptedContent,
                                    summary: [],
                                }),
                            },
                            { type: "text", text: "protected assistant context" },
                        ]),
                        model: modelId,
                    }),
                ],
                firstKeptEntryId: "oversized-reasoning",
            }),
            makeNativeCompactionContext({ modelId, contextWindow: 500_000, warnings }),
            DEFAULT_CODEX_CORE_CONFIG,
            makeCompactionApi(),
            runtime,
        );
        assert.equal(result, undefined);
        assert.equal(fetchCalls, 0);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0] ?? "", /skipped locally: estimated request size \d+ tokens/);
        assert.match(warnings[0] ?? "", /usable-context budget of 475000 tokens/);
        assert.match(warnings[0] ?? "", /95% of the 500000-token model context window/);
        assert.match(warnings[0] ?? "", /Pi compaction will run/);
        assert.doesNotMatch(warnings[0] ?? "", /is too large for the context window/);
    },
);

test("still rejects reasoning that exceeds the budget after ciphertext-aware estimation", () => {
    const reasoningItem = {
        type: "reasoning",
        encrypted_content: "q7X9".repeat(6000),
        summary: [],
    };
    const request = buildRemoteCompactionV2Request({
        model: "gpt-6-sol",
        sessionId: "oversized-reasoning",
        input: [reasoningItem],
        instructions: "system",
        promptCacheKey: "oversized-reasoning",
        verbosity: "low",
        fast: false,
    });
    const result = shrinkRemoteCompactionRequestForContextWindow(request, 2_000);
    assert.equal(result.kind, "too_large");
    assert.ok(result.estimatedTokensAfter >= 4_338);
    assert.equal(result.budgetTokens, 1_900);
    assert.equal(result.rewrittenToolOutputs, 0);
    assert.equal(reasoningItem.encrypted_content, "q7X9".repeat(6000));
});

test.each(["gpt-5.5", "gpt-6-sol"])(
    "compacts encrypted reasoning without unnecessary tool truncation for %s",
    async (modelId) => {
        let requestBody: unknown;
        const runtime = makeTestRuntime(async (_input, init) => {
            requestBody = decodeRequestBody(init);
            return new Response(
                [
                    "event: response.output_item.done",
                    'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-reasoning-budget"}}',
                    "",
                    "event: response.completed",
                    'data: {"type":"response.completed","response":{"id":"resp_reasoning_budget","created_at":123}}',
                    "",
                ].join("\n"),
                { status: 200 },
            );
        });
        const reasoningItem = {
            type: "reasoning",
            id: "rs_encrypted",
            encrypted_content: "q7X9".repeat(1500),
            summary: [],
        };
        const toolOutput = "useful tool evidence ".repeat(20);
        const result = await handleCodexNativeCompaction(
            makeBeforeCompactEvent({
                branchEntries: [
                    messageEntry("assistant-reasoning", null, {
                        ...assistantMessage([
                            {
                                type: "thinking",
                                thinking: "",
                                thinkingSignature: JSON.stringify(reasoningItem),
                            },
                            {
                                type: "toolCall",
                                id: "call/reasoning|item/reasoning",
                                name: "read",
                                arguments: { path: "evidence.txt" },
                            },
                        ]),
                        model: modelId,
                    }),
                    messageEntry(
                        "tool-evidence",
                        "assistant-reasoning",
                        toolResultMessage("call/reasoning|item/reasoning", toolOutput),
                    ),
                    messageEntry("user-after-reasoning", "tool-evidence", userMessage("continue")),
                ],
                firstKeptEntryId: "user-after-reasoning",
            }),
            makeNativeCompactionContext({ modelId, contextWindow: 2_000 }),
            {
                ...DEFAULT_CODEX_CORE_CONFIG,
                compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
            },
            makeCompactionApi(),
            runtime,
        );
        assert.ok(result?.compaction);
        assert.equal(result.compaction.details.requestMeta?.rewrittenToolOutputs, 0);
        const requestInput = responseInput(requestBody);
        assert.deepEqual(
            requestInput.find((item) => isRecord(item) && item.type === "reasoning"),
            {
                type: "reasoning",
                encrypted_content: reasoningItem.encrypted_content,
                summary: [],
            },
        );
        assert.equal(
            JsonObjectDecoder.Parse(
                requestInput.find((item) => isRecord(item) && item.type === "function_call_output"),
            ).output,
            toolOutput,
        );
    },
);

test.each([
    { type: "compaction", repeats: 1500, expected: "ok" },
    { type: "compaction_summary", repeats: 1500, expected: "ok" },
    { type: "context_compaction", repeats: 1500, expected: "ok" },
    { type: "compaction", repeats: 6000, expected: "too_large" },
])(
    "budgets encrypted $type checkpoints without tokenizing ciphertext ($repeats)",
    ({ type, repeats, expected }) => {
        const checkpoint = { type, encrypted_content: "q7X9".repeat(repeats) };
        const request = buildRemoteCompactionV2Request({
            model: "gpt-6-sol",
            sessionId: "checkpoint-budget",
            input: [checkpoint],
            instructions: "system",
            promptCacheKey: "checkpoint-budget",
            verbosity: "low",
            fast: false,
            reasoning: { effort: "medium" },
        });
        const result = shrinkRemoteCompactionRequestForContextWindow(request, 2000);
        assert.equal(result.kind, expected);
        assert.equal(result.rewrittenToolOutputs, 0);
        assert.equal(checkpoint.encrypted_content, "q7X9".repeat(repeats));

        if (result.kind === "ok") {
            assert.deepEqual(
                result.promptInput.find((item) => item.type === type),
                checkpoint,
            );
            assert.ok(result.estimatedTokensAfter >= 500);
            assert.ok(result.estimatedTokensAfter < 1600);
        }
    },
);

test("falls back when a previous native anchor plus semantic input cannot fit", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-after-trim"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_anchor_trim","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                nativeCompactionEntry({ id: "compact-1", firstKeptEntryId: "entry-old" }),
                messageEntry(
                    "entry-huge-tail",
                    "compact-1",
                    userMessage(`huge ${"x ".repeat(8_000)}`),
                ),
                messageEntry("entry-recent-tail", "entry-huge-tail", userMessage("new live tail")),
            ],
            firstKeptEntryId: "entry-huge-tail",
        }),
        makeNativeCompactionContext({ contextWindow: 2_000 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(requestBody, undefined);
    assert.equal(result, undefined);
});

test("shrinks oversized tool outputs before remote v2 compaction", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_3","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry(
                    "assistant-tool",
                    null,
                    assistantMessage([
                        {
                            type: "toolCall",
                            id: "call/1|item/1",
                            name: "read",
                            arguments: { path: "big.txt" },
                        },
                    ]),
                ),
                messageEntry(
                    "tool-result",
                    "assistant-tool",
                    toolResultMessage("call/1|item/1", "x ".repeat(2_000)),
                ),
                messageEntry("user-after-tool", "tool-result", userMessage("please continue")),
            ],
            firstKeptEntryId: "user-after-tool",
        }),
        makeNativeCompactionContext({ contextWindow: 600 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.ok(isRecord(requestBody));
    const callItem = responseInput(requestBody).find(
        (item) => isRecord(item) && item.type === "function_call",
    );
    assert.deepEqual(callItem, {
        type: "function_call",
        call_id: "call/1",
        name: "read",
        arguments: JSON.stringify({ path: "big.txt" }),
        status: "completed",
    });
    const outputItem = responseInput(requestBody).find(
        (item) => isRecord(item) && item.type === "function_call_output",
    );
    assert.ok(isRecord(outputItem));
    assert.equal(
        outputItem.output,
        "Output exceeded the available model context and was truncated",
    );
    assert.equal(result?.compaction?.details.requestMeta?.rewrittenToolOutputs, 1);
});

test("rewrites multiple oversized tool outputs before serializing remote v2 compaction", async () => {
    let requestBody: unknown;
    const firstHugeOutput = `first huge output ${"a ".repeat(3_000)}`;
    const secondHugeOutput = `second huge output ${"b ".repeat(3_000)}`;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-multi-tool"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_multi_tool","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry(
                    "assistant-tool-1",
                    null,
                    assistantMessage([
                        {
                            type: "toolCall",
                            id: "call/1|item/1",
                            name: "read",
                            arguments: { path: "first.txt" },
                        },
                    ]),
                ),
                messageEntry(
                    "tool-result-1",
                    "assistant-tool-1",
                    toolResultMessage("call/1|item/1", firstHugeOutput),
                ),
                messageEntry("user-after-tool-1", "tool-result-1", userMessage("continue 1")),
                messageEntry(
                    "assistant-tool-2",
                    "user-after-tool-1",
                    assistantMessage([
                        {
                            type: "toolCall",
                            id: "call/2|item/2",
                            name: "read",
                            arguments: { path: "second.txt" },
                        },
                    ]),
                ),
                messageEntry(
                    "tool-result-2",
                    "assistant-tool-2",
                    toolResultMessage("call/2|item/2", secondHugeOutput),
                ),
                messageEntry("user-after-tool-2", "tool-result-2", userMessage("continue 2")),
            ],
            firstKeptEntryId: "user-after-tool-2",
        }),
        makeNativeCompactionContext({ contextWindow: 1_000 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.ok(result?.compaction);
    assert.equal(result.compaction.details.requestMeta?.rewrittenToolOutputs, 2);
    const requestBodyText = JSON.stringify(requestBody);
    assert.doesNotMatch(requestBodyText, /first huge output/);
    assert.doesNotMatch(requestBodyText, /second huge output/);
    const requestInput = responseInput(requestBody);
    const outputItems = requestInput.filter(
        (item) => isRecord(item) && item.type === "function_call_output",
    );
    assert.equal(outputItems.length, 2);
    assert.deepEqual(
        outputItems.map((item) => (isRecord(item) ? item.output : undefined)),
        [
            "Output exceeded the available model context and was truncated",
            "Output exceeded the available model context and was truncated",
        ],
    );
});

test("falls back instead of trimming oversized semantic input", async () => {
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = decodeRequestBody(init);
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-trimmed"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_trimmed","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry("old", null, userMessage(`old ${"x ".repeat(6_000)}`)),
                messageEntry("recent", "old", userMessage("please keep working")),
            ],
            firstKeptEntryId: "old",
        }),
        makeNativeCompactionContext({ contextWindow: 700 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(requestBody, undefined);
    assert.equal(result, undefined);
});

test("does not send remote v2 compaction when protected input cannot fit", async () => {
    let fetchCalls = 0;
    const runtime = makeTestRuntime(async () => {
        fetchCalls += 1;
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"should-not-send"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_too_large","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry(
                    "assistant-huge-call",
                    null,
                    assistantMessage([
                        {
                            type: "toolCall",
                            id: "call/huge|item/huge",
                            name: "read",
                            arguments: { path: `${"huge/".repeat(8_000)}file.txt` },
                        },
                    ]),
                ),
            ],
            firstKeptEntryId: "assistant-huge-call",
        }),
        makeNativeCompactionContext({ contextWindow: 180 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(fetchCalls, 0);
    assert.equal(result, undefined);
});

test("retained image-only messages keep the newest images within the Codex budget", async () => {
    const runtime = makeTestRuntime(async () => {
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-images"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_images","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const branchEntries = Array.from({ length: 80 }, (_unused, index) =>
        messageEntry(
            `image-${index}`,
            index === 0 ? null : `image-${index - 1}`,
            imageOnlyUserMessage(index),
        ),
    );
    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({ branchEntries, firstKeptEntryId: "image-79" }),
        makeNativeCompactionContext(),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    const compactedWindow = result?.compaction?.details.compactedWindow ?? [];
    const retainedImageUrls = compactedWindow.flatMap(imageUrlsFromResponseItem);
    assert.equal(retainedImageUrls.length, 34);
    assert.deepEqual(
        retainedImageUrls,
        Array.from(
            { length: 34 },
            (_unused, index) =>
                `data:image/png;base64,${Buffer.from(`image-${index + 46}`).toString("base64")}`,
        ),
    );
});

test("Responses Lite retains original-detail images by capped patch budget", async () => {
    const imageUrls = Array.from({ length: 8 }, (_unused, index) =>
        originalDetailPngDataUrl(6_000, 6_000, index),
    );
    const imageBudgetInput: ResponsesInputItem[] = imageUrls.map((imageUrl) => ({
        role: "user",
        content: [{ type: "input_image", image_url: imageUrl, detail: "original" }],
    }));
    const litePromptInput: ResponsesInputItem[] = imageUrls.map((imageUrl) => ({
        role: "user",
        content: [{ type: "input_image", image_url: imageUrl }],
    }));

    const compactedWindow = await buildRemoteCompactionV2Window(
        litePromptInput,
        { type: "compaction", encrypted_content: "sealed-original-images" },
        { tokenizer: compactionTokenizer, imageBudgetInput },
    );

    assert.deepEqual(compactedWindow.flatMap(imageUrlsFromResponseItem), imageUrls.slice(-6));
    assert.doesNotMatch(JSON.stringify(compactedWindow), /"detail"/);
});

test("Responses Lite preflight charges original images before detail projection", () => {
    const input: ResponsesInputItem[] = [
        {
            role: "user",
            content: [
                {
                    type: "input_image",
                    image_url: originalDetailPngDataUrl(6_000, 6_000, 0),
                    detail: "original",
                },
            ],
        },
    ];

    const requestParts = {
        sessionId: "session",
        model: "gpt-5.6-sol",
        instructions: "system",
        promptCacheKey: "cache",
        verbosity: "medium",
        fast: false,
    };
    const request = buildRemoteCompactionV2Request({ ...requestParts, input });
    const result = shrinkRemoteCompactionRequestForContextWindow(request, 10_000);
    assert.ok(result.estimatedTokensAfter > 10_000);
    assert.equal(result.kind, "too_large");
});

test("retained native compaction window truncates huge text and preserves its image", async () => {
    const hugeText = `retained-start ${"x ".repeat(90_000)}retained-end`;
    const runtime = makeTestRuntime(async () => {
        const body = [
            "event: response.output_item.done",
            'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"sealed-retained-truncated"}}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"id":"resp_retained_truncated","created_at":123}}',
            "",
        ].join("\n");
        return new Response(body, { status: 200 });
    });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: [
                messageEntry("retained", null, {
                    role: "user",
                    content: [
                        { type: "text", text: hugeText },
                        {
                            type: "image",
                            mimeType: "image/png",
                            data: Buffer.from("retained-image").toString("base64"),
                        },
                    ],
                    timestamp: 0,
                }),
            ],
            firstKeptEntryId: "retained",
        }),
        makeNativeCompactionContext({ contextWindow: 300_000 }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    const compactedWindow = result?.compaction?.details.compactedWindow ?? [];
    assert.deepEqual(compactedWindow.at(-1), {
        type: "compaction",
        encrypted_content: "sealed-retained-truncated",
    });
    const retainedItem = compactedWindow.find((item) => isRecord(item) && item.role === "user");
    assert.ok(retainedItem);
    const retainedText = textFromResponseItem(retainedItem);
    assert.match(retainedText, /^retained-start/);
    assert.match(retainedText, /retained-end$/);
    assert.ok(retainedText.length < hugeText.length);
    assert.equal(imageUrlsFromResponseItem(retainedItem).length, 1);
});

test("does not replay a native checkpoint superseded by Pi compaction", async () => {
    const runtime = makeTestRuntime(async () => new Response("limit", { status: 429 }));

    const branchEntries = [
        nativeCompactionEntry({ id: "compact-1", firstKeptEntryId: "entry-old" }),
        messageEntry("entry-tail", "compact-1", userMessage("new live tail")),
        {
            type: "compaction",
            id: "compact-pi",
            parentId: "entry-tail",
            timestamp: "2026-01-01T00:00:01.000Z",
            summary: "Pi fallback summary of the live tail",
            firstKeptEntryId: "entry-tail",
            tokensBefore: 100,
        },
    ];

    const ctx = makeNativeCompactionContext({ branchEntries });

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries: branchEntries.slice(0, 2),
            firstKeptEntryId: "entry-tail",
        }),
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );
    assert.equal(result, undefined);

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        {
            model: "gpt-5.5",
            instructions: "compact this conversation",
            input: [
                { role: "developer", content: "summarize compact" },
                {
                    role: "user",
                    content: [{ type: "input_text", text: "<conversation>tail</conversation>" }],
                },
            ],
        },
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
        runtime,
    );

    assert.equal(rewritten, undefined);
});

test("keeps native fallback replay isolated by session branch", async () => {
    const runtime = makeTestRuntime(async () => new Response("limit", { status: 429 }));

    const branchEntries = [
        nativeCompactionEntry({ id: "compact-1", firstKeptEntryId: "entry-old" }),
        messageEntry("entry-tail", "compact-1", userMessage("new live tail")),
    ];

    const sessionA = makeNativeCompactionContext({ sessionId: "session-a", branchEntries });
    const sessionB = makeNativeCompactionContext({ sessionId: "session-b" });
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
    };

    const result = await handleCodexNativeCompaction(
        makeBeforeCompactEvent({
            branchEntries,
            firstKeptEntryId: "entry-tail",
        }),
        sessionA,
        config,
        makeCompactionApi(),
        runtime,
    );
    assert.equal(result, undefined);

    const fallbackPayload = {
        model: "gpt-5.5",
        instructions: "compact this conversation",
        input: [
            { role: "developer", content: "summarize compact" },
            {
                role: "user",
                content: [{ type: "input_text", text: "<conversation>tail</conversation>" }],
            },
        ],
    };

    const sessionBRewrite = await rewriteProviderRequestWithNativeCompaction(
        fallbackPayload,
        sessionB,
        config,
        makeCompactionApi(),
        runtime,
    );
    assert.equal(sessionBRewrite, undefined);

    const sessionARewrite = await rewriteProviderRequestWithNativeCompaction(
        fallbackPayload,
        sessionA,
        config,
        makeCompactionApi(),
        runtime,
    );
    const rewrittenInput = responseInput(sessionARewrite);
    assert.deepEqual(rewrittenInput.slice(0, 2), [
        { role: "developer", content: "summarize compact" },
        { type: "compaction", encrypted_content: "opaque" },
    ]);
});

test("skips provider payload parsing when no native compaction state exists", async () => {
    clearCodexReplayWindowState();
    let inputReads = 0;
    const payload = {
        model: "gpt-5.4-mini",
        get input() {
            inputReads += 1;
            return [{ role: "user", content: "ordinary provider input" }];
        },
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        makeCompactionContext({ branchEntries: [] }),
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    assert.equal(rewritten, undefined);
    assert.equal(inputReads, 0);
});

test("native replay rejects malformed nested provider values", async () => {
    const ctx = makeCompactionContext();
    const malformedReplayItem = {
        role: "user",
        content: [{ type: "input_text", text: "inserted context", malformed: () => undefined }],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        {
            model: "gpt-5.4-mini",
            input: [
                { role: "developer", content: "system" },
                {
                    role: "user",
                    content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
                },
                malformedReplayItem,
                { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
                { role: "user", content: [{ type: "input_text", text: "post tail" }] },
            ],
        },
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    assert.equal(rewritten, undefined);
});

test("auto compaction defers until Pi is idle after agent_end", async () => {
    const compactCalls: unknown[] = [];
    const idle = { value: false };
    const ctx = makeAutoCompactionContext(compactCalls, idle);
    const scheduledTasks: Array<() => void> = [];
    const runtime = {
        ...makeTestRuntime(),
        scheduler: {
            set(_delayMs: number, task: () => void): ScheduledTask {
                scheduledTasks.push(task);

                return { cancel() {} };
            },
        },
    } satisfies CodexRuntime;
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: {
            ...DEFAULT_CODEX_CORE_CONFIG.compaction,
            enabled: true,
            auto: true,
            thresholdPercent: DEFAULT_CODEX_CORE_CONFIG.compaction.thresholdPercent,
        },
    };

    const scheduler = new CodexAutoCompactionScheduler(runtime);
    assert.equal(scheduler.schedule(ctx, config), true);
    assert.equal(compactCalls.length, 0);
    scheduledTasks.shift()?.();
    assert.equal(compactCalls.length, 0);
    idle.value = true;
    assert.equal(scheduler.schedule(ctx, config), true);
    scheduledTasks.shift()?.();
    assert.equal(compactCalls.length, 1);
    assert.equal(scheduler.schedule(ctx, config), true);
    scheduledTasks.shift()?.();
    assert.equal(compactCalls.length, 1);
});

test("auto compaction ignores stale session contexts", () => {
    const compactCalls: unknown[] = [];
    const fixture = makeStaleAutoCompactionFixture(compactCalls);
    const scheduledTasks: Array<() => void> = [];
    const runtime = {
        ...makeTestRuntime(),
        scheduler: {
            set(_delayMs: number, task: () => void): ScheduledTask {
                scheduledTasks.push(task);

                return { cancel() {} };
            },
        },
    } satisfies CodexRuntime;
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true, auto: true },
    };

    const scheduler = new CodexAutoCompactionScheduler(runtime);
    assert.equal(scheduler.schedule(fixture.context, config), true);
    fixture.invalidate();
    assert.doesNotThrow(() => scheduledTasks.shift()?.());
    assert.equal(compactCalls.length, 0);
});

test("keeps the default automatic trigger at 80% independently of the request budget", () => {
    const compactCalls: unknown[] = [];
    const usage = { tokens: 399_999 };
    const ctx = makeAutoCompactionContext(
        compactCalls,
        { value: true },
        {
            modelId: "gpt-6.1-sol",
            contextWindow: 500_000,
            sessionId: "auto-separate-request-budget",
            usageTokens: () => usage.tokens,
        },
    );
    const scheduler = new CodexAutoCompactionScheduler();
    assert.equal(DEFAULT_CODEX_CORE_CONFIG.compaction.thresholdPercent, 80);
    assert.equal(scheduler.maybeTrigger(ctx, DEFAULT_CODEX_CORE_CONFIG), false);
    usage.tokens = 400_000;
    assert.equal(scheduler.maybeTrigger(ctx, DEFAULT_CODEX_CORE_CONFIG), true);
    assert.equal(compactCalls.length, 1);
    scheduler.cancelAll();
});

test("uses Pi model context for GPT-5.6 auto compaction", () => {
    const compactCalls: unknown[] = [];
    const usage = { tokens: 239_359 };
    const ctx = makeAutoCompactionContext(
        compactCalls,
        { value: true },
        {
            modelId: "gpt-5.6-sol",
            contextWindow: 272_000,
            sessionId: "auto-session-gpt-5.6",
            usageTokens: () => usage.tokens,
        },
    );
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: {
            ...DEFAULT_CODEX_CORE_CONFIG.compaction,
            enabled: true,
            thresholdPercent: 88,
        },
    };

    const scheduler = new CodexAutoCompactionScheduler();
    assert.equal(scheduler.maybeTrigger(ctx, config), false);
    usage.tokens = 239_360;
    assert.equal(scheduler.maybeTrigger(ctx, config), true);
    assert.equal(compactCalls.length, 1);
    scheduler.cancelAll();
});

test("auto compaction waits for pending messages to drain", () => {
    const compactCalls: unknown[] = [];
    const pendingMessages = { value: true };
    const ctx = makeAutoCompactionContext(
        compactCalls,
        { value: true },
        {
            sessionId: "auto-session-pending-messages",
            pendingMessages: () => pendingMessages.value,
        },
    );
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true, auto: true },
    };

    const scheduler = new CodexAutoCompactionScheduler();
    assert.equal(scheduler.maybeTrigger(ctx, config), false);
    assert.equal(compactCalls.length, 0);
    pendingMessages.value = false;
    assert.equal(scheduler.maybeTrigger(ctx, config), true);
    assert.equal(compactCalls.length, 1);
    scheduler.cancelAll();
});

test("auto compaction retries immediately after branch progress", () => {
    const compactCalls: unknown[] = [];
    let latestEntryId = "entry-a";
    const ctx = makeAutoCompactionContext(
        compactCalls,
        { value: true },
        {
            sessionId: "auto-retry-session",
            latestEntryId: () => latestEntryId,
        },
    );
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true, auto: true },
    };

    const scheduler = new CodexAutoCompactionScheduler();
    assert.equal(scheduler.maybeTrigger(ctx, config), true);
    latestEntryId = "entry-b";
    assert.equal(scheduler.maybeTrigger(ctx, config), true);
    assert.equal(compactCalls.length, 2);
    scheduler.cancelAll();
});

test("auto compaction skips interrupted assistant turns", async () => {
    const compactCalls: unknown[] = [];
    const idle = { value: true };
    const ctx = makeAutoCompactionContext(compactCalls, idle);
    const scheduledTasks: Array<() => void> = [];
    const runtime = {
        ...makeTestRuntime(),
        scheduler: {
            set(_delayMs: number, task: () => void): ScheduledTask {
                scheduledTasks.push(task);

                return { cancel() {} };
            },
        },
    } satisfies CodexRuntime;
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: {
            ...DEFAULT_CODEX_CORE_CONFIG.compaction,
            enabled: true,
            auto: true,
            thresholdPercent: DEFAULT_CODEX_CORE_CONFIG.compaction.thresholdPercent,
        },
    };

    const scheduler = new CodexAutoCompactionScheduler(runtime);
    assert.equal(
        scheduler.schedule(ctx, config, {
            completedMessages: [{ role: "assistant", stopReason: "error" }],
        }),
        false,
    );
    assert.equal(scheduledTasks.length, 0);
    assert.equal(compactCalls.length, 0);
    assert.equal(
        scheduler.schedule(ctx, config, {
            completedMessages: [{ role: "assistant", stopReason: "aborted" }],
        }),
        false,
    );

    scheduler.cancelAll();
});

test("stale auto-compaction callback does not clear a newer run after clearSession", () => {
    const callbacks: Array<{ onComplete?: () => void; onError?: () => void }> = [];
    const runtime = makeTestRuntime();
    const config = {
        ...DEFAULT_CODEX_CORE_CONFIG,
        compaction: {
            ...DEFAULT_CODEX_CORE_CONFIG.compaction,
            enabled: true,
            auto: true,
            thresholdPercent: 80,
        },
    };
    const makeCtx = (entryId: string) =>
        testDouble<ExtensionContext>({
            cwd: "/workspace",
            hasUI: false,
            isProjectTrusted: () => false,
            isIdle: () => true,
            hasPendingMessages: () => false,
            getContextUsage: () => ({ tokens: 95_000, contextWindow: 100_000, percent: 95 }),
            sessionManager: {
                getSessionId: () => "session-gen",
                getBranch: () => [messageEntry(entryId, null, userMessage("hi"))],
                getEntries: () => [],
            },
            compact: (cb: { onComplete?: () => void; onError?: () => void }) => {
                callbacks.push(cb);
            },
        });

    const scheduler = new CodexAutoCompactionScheduler(runtime);
    assert.equal(scheduler.maybeTrigger(makeCtx("e1"), config), true);
    scheduler.clearSession("session-gen");
    assert.equal(scheduler.maybeTrigger(makeCtx("e2"), config), true);
    callbacks[0]?.onComplete?.();
    assert.equal(scheduler.maybeTrigger(makeCtx("e3"), config), false);
    callbacks[1]?.onComplete?.();
    assert.equal(scheduler.maybeTrigger(makeCtx("e3"), config), true);
    scheduler.cancelAll();
});

test("replays native compaction across models in the same compatibility family", async () => {
    const ctx = makeCompactionContext({
        branchEntries: [
            messageEntry("pre", null, userMessage("pre kept")),
            nativeCompactionEntry({
                id: "compact",
                parentId: "pre",
                firstKeptEntryId: "pre",
                model: "gpt-5.5",
                compHash: "2911",
            }),
            messageEntry("tail", "compact", userMessage("post tail")),
        ],
    });
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            { role: "developer", content: "system" },
            {
                role: "user",
                content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
            },
            { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
            { role: "user", content: [{ type: "input_text", text: "post tail" }] },
            { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
        ],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    const rewrittenInput = responseInput(rewritten);
    assert.deepEqual(rewrittenInput.slice(0, 2), [
        { role: "developer", content: "system" },
        { type: "compaction", encrypted_content: "opaque" },
    ]);
    assert.match(worldStateText(rewrittenInput[2]), /<codex_core_world_state>/);
    assert.match(worldStateText(rewrittenInput[2]), /window: 1/);
    assert.deepEqual(rewrittenInput.slice(3), [
        { role: "user", content: [{ type: "input_text", text: "post tail" }] },
        { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
    ]);
});

test("warns and skips native compaction replay across incompatible model families", async () => {
    const warnings: string[] = [];
    const ctx = makeCompactionContext({
        warnings,
        branchEntries: [
            messageEntry("pre", null, userMessage("pre kept")),
            nativeCompactionEntry({
                id: "compact",
                parentId: "pre",
                firstKeptEntryId: "pre",
                model: "gpt-5.6-sol",
                compHash: "3000",
            }),
            messageEntry("tail", "compact", userMessage("post tail")),
        ],
    });
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            {
                role: "user",
                content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
            },
            { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
        ],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        DEFAULT_CODEX_CORE_CONFIG,
        makeCompactionApi(),
    );

    assert.equal(rewritten, undefined);
    assert.deepEqual(warnings, [
        "Codex native compaction checkpoint from gpt-5.6-sol is incompatible with gpt-5.4-mini. Start a new session or compact again with the active model.",
    ]);
});

test("warns for incompatible legacy checkpoints using their recorded model", async () => {
    const warnings: string[] = [];
    const ctx = makeCompactionContext({
        warnings,
        branchEntries: [
            messageEntry("pre", null, userMessage("pre kept")),
            nativeCompactionEntry({
                id: "compact",
                parentId: "pre",
                firstKeptEntryId: "pre",
                model: "gpt-5.5",
            }),
            messageEntry("tail", "compact", userMessage("post tail")),
        ],
    });

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        {
            model: "gpt-5.6-luna",
            input: [
                {
                    role: "user",
                    content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
                },
                { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
            ],
        },
        ctx,
        DEFAULT_CODEX_CORE_CONFIG,
        makeCompactionApi(),
    );

    assert.equal(rewritten, undefined);
    assert.deepEqual(warnings, [
        "Codex native compaction checkpoint from gpt-5.5 is incompatible with gpt-5.6-luna. Start a new session or compact again with the active model.",
    ]);
});

test("keeps native replay non-triggering when compatibility metadata is unknown", async () => {
    for (const testCase of [
        {
            requestModel: "gpt-5.4-mini",
            checkpointModel: "gpt-5.5",
            compHash: undefined,
        },
        {
            requestModel: "future-codex-model",
            checkpointModel: "gpt-5.6-sol",
            compHash: "3000",
        },
    ] as const) {
        const ctx = makeCompactionContext({
            modelId: testCase.requestModel,
            branchEntries: [
                messageEntry("pre", null, userMessage("pre kept")),
                nativeCompactionEntry({
                    id: "compact",
                    parentId: "pre",
                    firstKeptEntryId: "pre",
                    model: testCase.checkpointModel,
                    compHash: testCase.compHash,
                }),
                messageEntry("tail", "compact", userMessage("post tail")),
            ],
        });
        const rewritten = await rewriteProviderRequestWithNativeCompaction(
            {
                model: testCase.requestModel,
                input: [
                    {
                        role: "user",
                        content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
                    },
                    { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
                ],
            },
            ctx,
            DEFAULT_CODEX_CORE_CONFIG,
            makeCompactionApi(),
        );

        const firstInput = responseInput(rewritten)[0];
        assert.ok(isRecord(firstInput));
        assert.equal(firstInput.type, "compaction");
    }
});

test("rewrites native compaction replay in long payloads", async () => {
    const keptEntries = Array.from({ length: 80 }, (_unused, index) =>
        messageEntry(
            `pre-${index}`,
            index === 0 ? null : `pre-${index - 1}`,
            userMessage(`pre kept ${index}`),
        ),
    );

    const branchEntries = [
        ...keptEntries,
        nativeCompactionEntry({
            id: "compact-long",
            parentId: "pre-79",
            firstKeptEntryId: "pre-0",
            model: "gpt-5.4-mini",
        }),
        messageEntry("tail", "compact-long", userMessage("post tail")),
    ];

    const ctx = makeCompactionContext({ branchEntries });
    const filler = Array.from({ length: 120 }, (_unused, index) => ({
        role: "user",
        content: [{ type: "input_text", text: `inserted context ${index}` }],
    }));
    const keptReplay = keptEntries.map((_entry, index) => ({
        role: "user",
        content: [{ type: "input_text", text: `pre kept ${index}` }],
    }));
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            { role: "developer", content: "system" },
            {
                role: "user",
                content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
            },
            ...filler,
            ...keptReplay,
            { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
        ],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    const rewrittenInput = responseInput(rewritten);
    assert.deepEqual(rewrittenInput.slice(0, 2), [
        { role: "developer", content: "system" },
        { type: "compaction", encrypted_content: "opaque" },
    ]);
    assert.doesNotMatch(JSON.stringify(rewrittenInput), /pre kept 0/);
    assert.match(JSON.stringify(rewrittenInput), /inserted context 119/);
});

test("leaves a newer Pi fallback summary authoritative", async () => {
    const branchEntries = [
        messageEntry("entry-old", null, userMessage("old context")),
        nativeCompactionEntry({ id: "compact-native", firstKeptEntryId: "entry-old" }),
        messageEntry("entry-tail", "compact-native", userMessage("new context")),
        {
            type: "compaction",
            id: "compact-pi",
            parentId: "entry-tail",
            timestamp: "2026-01-01T00:00:01.000Z",
            summary: "Fresh Pi fallback summary",
            firstKeptEntryId: "entry-tail",
            tokensBefore: 100,
        },
    ];

    const ctx = makeCompactionContext({
        branchEntries,
        sessionId: "pi-fallback-barrier-session",
    });
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            { role: "developer", content: "system" },
            { role: "user", content: "Fresh Pi fallback summary" },
            { role: "user", content: "current turn" },
        ],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    assert.equal(rewritten, undefined);
});

test("handles native replay fallback mismatch silently", async () => {
    const warnings: string[] = [];
    const ctx = makeCompactionContext({ warnings, sessionId: "mismatch-session" });
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            { role: "developer", content: "system" },
            {
                role: "user",
                content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
            },
            { role: "user", content: [{ type: "input_text", text: "different replay" }] },
            { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
        ],
    };

    await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );
    await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    assert.deepEqual(warnings, []);
});

test("Astra replay keeps the provider tool prefix and removes the already compacted tail", async () => {
    const modelId = "gpt-6.3-astra";

    const tool = {
        name: "read",
        description: "Read",
        parameters: { type: "object", properties: {} },
    };
    const checkpoint = {
        ...nativeCompactionEntry({
            id: "checkpoint",
            firstKeptEntryId: "kept",
            parentId: "kept",
            model: modelId,
        }),
        systemMessage: { role: "system", content: "rules", timestamp: 0, toolsAdded: [tool] },
    };

    const branchEntries = [
        messageEntry("start", null, userMessage("earlier work")),
        messageEntry("kept", "start", userMessage("already summarized")),
        checkpoint,
        messageEntry("new", "checkpoint", userMessage("new work")),
    ];

    const ctx = makeCompactionContext({ modelId, branchEntries });
    const prefix = {
        type: "additional_tools",
        role: "developer",
        tools: [{ type: "function", ...tool, strict: null }],
    };
    const tail = { role: "user", content: [{ type: "input_text", text: "new work" }] };
    const payload = {
        model: modelId,
        input: [
            prefix,
            { role: "developer", content: "rules" },
            { role: "user", content: NATIVE_COMPACTION_SHIM_SUMMARY },
            { role: "user", content: [{ type: "input_text", text: "already summarized" }] },
            tail,
        ],
    };
    const result = await rewriteProviderRequestWithNativeCompaction(
        payload,
        testDouble<ExtensionContext>({
            ...ctx,
            model: {
                ...ctx.model,
                compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
            },
        }),
        DEFAULT_CODEX_CORE_CONFIG,
        makeCompactionApi(),
    );
    const input = responseInput(result);
    assert.deepEqual(input.slice(0, 3), [
        prefix,
        payload.input[1],
        ...checkpoint.details.compactedWindow,
    ]);
    assert.match(worldStateText(input[3]), /<codex_core_world_state>/);
    assert.deepEqual(input.slice(4), [tail]);
});

test("rewrites native compaction replay when new-session context is inserted", async () => {
    const ctx = makeCompactionContext();
    const environmentContext = {
        role: "user",
        content: [
            {
                type: "input_text",
                text: "<environment_context>\ncwd: /workspace\n</environment_context>",
            },
        ],
    };
    const payload = {
        model: "gpt-5.4-mini",
        input: [
            { role: "developer", content: "system" },
            {
                role: "user",
                content: [{ type: "input_text", text: NATIVE_COMPACTION_SHIM_SUMMARY }],
            },
            environmentContext,
            { role: "user", content: [{ type: "input_text", text: "pre kept" }] },
            { role: "user", content: [{ type: "input_text", text: "post tail" }] },
            { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
        ],
    };

    const rewritten = await rewriteProviderRequestWithNativeCompaction(
        payload,
        ctx,
        {
            ...DEFAULT_CODEX_CORE_CONFIG,
            compaction: { ...DEFAULT_CODEX_CORE_CONFIG.compaction, enabled: true },
        },
        makeCompactionApi(),
    );

    const rewrittenInput = responseInput(rewritten);
    assert.deepEqual(rewrittenInput.slice(0, 2), [
        { role: "developer", content: "system" },
        { type: "compaction", encrypted_content: "opaque" },
    ]);
    assert.match(worldStateText(rewrittenInput[2]), /<codex_core_world_state>/);
    assert.deepEqual(rewrittenInput.slice(3), [
        environmentContext,
        { role: "user", content: [{ type: "input_text", text: "post tail" }] },
        { role: "user", content: [{ type: "input_text", text: "current payload tail" }] },
    ]);
});

function makeBeforeCompactEvent(
    options: {
        readonly branchEntries?: readonly unknown[];
        readonly firstKeptEntryId?: string;
        readonly reason?: SessionBeforeCompactEvent["reason"];
        readonly previousSummary?: string;
        readonly messagesToSummarize?: readonly unknown[];
        readonly turnPrefixMessages?: readonly unknown[];
    } = {},
): SessionBeforeCompactEvent {
    const branchEntries = options.branchEntries ?? [
        messageEntry("entry-1", null, userMessage("keep this request")),
    ];
    const firstKeptEntryId = options.firstKeptEntryId ?? "entry-1";
    const firstKeptEntryIndex = branchEntries.findIndex(
        (entry) => isRecord(entry) && entry.id === firstKeptEntryId,
    );
    const derivedMessagesToSummarize = branchEntries
        .slice(0, Math.max(0, firstKeptEntryIndex))
        .flatMap((entry) =>
            isRecord(entry) && entry.type === "message" && isRecord(entry.message)
                ? [entry.message]
                : [],
        );
    const preparationBase = {
        firstKeptEntryId,
        messagesToSummarize: options.messagesToSummarize ?? derivedMessagesToSummarize,
        turnPrefixMessages: options.turnPrefixMessages ?? [],
        isSplitTurn: false,
        tokensBefore: 123,
        fileOps: {
            read: new Set<string>(),
            written: new Set<string>(),
            edited: new Set<string>(),
        },
        settings: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 20_000 },
    };
    const preparation =
        options.previousSummary === undefined
            ? preparationBase
            : { ...preparationBase, previousSummary: options.previousSummary };
    const event = {
        type: "session_before_compact",
        branchEntries,
        preparation,
        reason: options.reason ?? "manual",
        willRetry: false,
        signal: new AbortController().signal,
    };

    return testDouble<SessionBeforeCompactEvent>(event);
}

function nativeCompactionEntry(options: {
    readonly id: string;
    readonly parentId?: string | null;
    readonly firstKeptEntryId: string;
    readonly model?: string;
    readonly compHash?: string | undefined;
}) {
    const worldState = worldStateInput("window: 1");

    return {
        type: "compaction",
        id: options.id,
        parentId: options.parentId ?? null,
        timestamp: "2026-01-01T00:00:00.000Z",
        summary: NATIVE_COMPACTION_SHIM_SUMMARY,
        firstKeptEntryId: options.firstKeptEntryId,
        tokensBefore: 123,
        details: {
            strategy: "pi-codex-core-remote-compaction-v2",
            provider: "openai-codex",
            api: "openai-codex-responses",
            model: options.model ?? "gpt-5.5",
            compHash: options.compHash,
            baseUrl: "https://chatgpt.com/backend-api/codex",
            compactedWindow: [{ type: "compaction", encrypted_content: "opaque" }],
            replacementInput: [{ type: "compaction", encrypted_content: "opaque" }, worldState],
            windowNumber: 1,
            windowId: "window-1",
            firstWindowId: "window-1",
            worldState: {
                cwd: "/workspace",
                model: `openai-codex/${options.model ?? "gpt-5.5"}`,
                activeToolNames: ["read"],
                readFiles: [],
                modifiedFiles: [],
                capturedAt: "2026-01-01T00:00:00.000Z",
            },
            createdAt: "2026-01-01T00:00:00.000Z",
        },
    };
}

function worldStateInput(extraLine = "") {
    return {
        role: "user",
        content: [
            {
                type: "input_text",
                text: [
                    "<codex_core_world_state>",
                    "Fresh Pi context after Codex native compaction.",
                    "cwd: /workspace",
                    "model: openai-codex/gpt-5.5",
                    "active tools: read",
                    extraLine,
                    "</codex_core_world_state>",
                ]
                    .filter((line) => line.length > 0)
                    .join("\n"),
            },
        ],
    };
}

function userMessage(text: string) {
    return { role: "user", content: text, timestamp: 0 };
}

function imageOnlyUserMessage(index: number) {
    return {
        role: "user",
        content: [
            {
                type: "image",
                mimeType: "image/png",
                data: Buffer.from(`image-${index}`).toString("base64"),
            },
        ],
        timestamp: 0,
    };
}

function originalDetailPngDataUrl(width: number, height: number, marker: number): string {
    const rowBytes = Math.ceil(width / 8);
    const raw = Buffer.alloc((rowBytes + 1) * height);
    raw[1] = marker;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 1;
    header[9] = 0;
    const bytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", deflateSync(raw)),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);

    return `data:image/png;base64,${bytes.toString("base64")}`;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeBytes = Buffer.from(type, "ascii");
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])), 0);

    return Buffer.concat([length, typeBytes, data, checksum]);
}

function pngCrc32(bytes: Buffer): number {
    let value = 0xffffffff;
    for (const byte of bytes) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
    }

    return (value ^ 0xffffffff) >>> 0;
}

function imageUrlsFromResponseItem(item: ResponsesInputItem | undefined): string[] {
    const content = JsonArrayDecoder.decode(item?.content);
    if (!content) return [];
    return content.flatMap((part) => {
        const object = JsonObjectDecoder.decode(part);
        const imageUrl = JsonStringDecoder.decode(object?.image_url);
        return object?.type === "input_image" && imageUrl !== undefined ? [imageUrl] : [];
    });
}

function assistantMessage(content: readonly JsonValue[]) {
    return {
        role: "assistant",
        provider: "openai-codex",
        api: "openai-codex-responses",
        model: "gpt-5.5",
        content,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} },
        stopReason: "toolUse",
        timestamp: 0,
    };
}

function toolResultMessage(toolCallId: string, text: string) {
    return {
        role: "toolResult",
        toolCallId,
        toolName: "read",
        content: [{ type: "text", text }],
        isError: false,
        timestamp: 0,
    };
}

function makeCodexJwtAccountToken(accountId: string): string {
    const payload = Buffer.from(
        JSON.stringify({
            "https://api.openai.com/auth": { chatgpt_account_id: accountId },
        }),
    ).toString("base64url");
    return `header.${payload}.signature`;
}

function makeCompactionApi(): ExtensionAPI {
    const api = {
        getActiveTools: () => ["read"],
        getAllTools: () => [
            {
                name: "read",
                description: "Read a file.",
                parameters: {
                    type: "object",
                    properties: { path: { type: "string" } },
                    required: ["path"],
                },
                promptGuidelines: [],
                sourceInfo: { type: "extension", name: "test" },
            },
            {
                name: "write",
                description: "Write a file.",
                parameters: { type: "object", properties: {} },
                promptGuidelines: [],
                sourceInfo: { type: "extension", name: "test" },
            },
        ],
    };

    return testDouble<ExtensionAPI>(api);
}

function makeNativeCompactionContext(
    options: {
        readonly contextWindow?: number;
        readonly warnings?: string[];
        readonly sessionId?: string;
        readonly modelId?: string;
        readonly branchEntries?: readonly JsonObject[];
    } = {},
): ExtensionContext {
    const modelId = options.modelId ?? "gpt-5.5";
    const ctx = {
        hasUI: options.warnings !== undefined,
        ui: { notify: (message: string) => options.warnings?.push(message) },
        cwd: "/workspace",
        model: {
            provider: "openai-codex",
            api: "openai-codex-responses",
            id: modelId,
            baseUrl: "https://chatgpt.com/backend-api",
            input: ["text", "image"],
            contextWindow: options.contextWindow ?? 200_000,
            name: modelId,
            reasoning: true,
            maxTokens: 8192,
            cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
        },
        modelRegistry: {
            getApiKeyAndHeaders: async () => ({
                ok: true,
                apiKey: makeCodexJwtAccountToken("account"),
                headers: {},
            }),
            find: (_provider: string, requestedModelId: string) =>
                requestedModelId === modelId
                    ? {
                          provider: "openai-codex",
                          api: "openai-codex-responses",
                          id: modelId,
                          baseUrl: "https://chatgpt.com/backend-api",
                          input: ["text", "image"],
                          contextWindow: options.contextWindow ?? 200_000,
                      }
                    : undefined,
        },
        sessionManager: {
            getSessionId: () => options.sessionId ?? "session-1",
            getBranch: () => options.branchEntries ?? [],
        },
        getSystemPrompt: () => "system prompt",
    };

    return testDouble<ExtensionContext>(ctx);
}

function makeAutoCompactionContext(
    compactCalls: unknown[],
    idle: { readonly value: boolean },
    options: {
        readonly modelId?: string;
        readonly contextWindow?: number;
        readonly sessionId?: string;
        readonly usageTokens?: () => number;
        readonly latestEntryId?: () => string;
        readonly pendingMessages?: () => boolean;
    } = {},
): ExtensionContext {
    const contextWindow = options.contextWindow ?? 100;
    const ctx = {
        hasUI: false,
        cwd: "/workspace",
        isIdle: () => idle.value,
        hasPendingMessages: () => options.pendingMessages?.() ?? false,
        model: options.modelId
            ? {
                  provider: "openai-codex",
                  api: "openai-codex-responses",
                  id: options.modelId,
                  contextWindow,
              }
            : undefined,
        getContextUsage: () => {
            const tokens = options.usageTokens?.() ?? 90;
            return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
        },
        compact: (compactOptions: Parameters<ExtensionContext["compact"]>[0]) => {
            compactCalls.push(compactOptions);
            compactOptions?.onComplete?.({
                summary: "ok",
                firstKeptEntryId: "entry",
                tokensBefore: 90,
            });
        },
        sessionManager: {
            getSessionId: () => options.sessionId ?? "auto-session-1",
            getBranch: () => [{ type: "message", id: options.latestEntryId?.() ?? "entry-auto" }],
        },
    };

    return testDouble<ExtensionContext>(ctx);
}

type StaleAutoCompactionFixture = {
    readonly context: ExtensionContext;
    readonly invalidate: () => void;
};

function makeStaleAutoCompactionFixture(compactCalls: unknown[]): StaleAutoCompactionFixture {
    let valid = true;

    const baseContext = makeAutoCompactionContext(
        compactCalls,
        { value: true },
        {
            sessionId: "stale-auto-session",
        },
    );
    const context: ExtensionContext = {
        ...baseContext,
        isIdle: () => {
            if (!valid) throw new Error("Extension context is stale");
            return true;
        },
    };

    return {
        context,
        invalidate: () => {
            valid = false;
        },
    };
}

function makeCompactionContext(
    options: {
        readonly warnings?: string[];
        readonly sessionId?: string;
        readonly modelId?: string;
        readonly branchEntries?: readonly JsonObject[];
    } = {},
): ExtensionContext {
    const modelId = options.modelId ?? "gpt-5.4-mini";
    const contextFields = {
        cwd: "/workspace",
        model: {
            provider: "openai-codex",
            api: "openai-codex-responses",
            id: modelId,
            baseUrl: "https://chatgpt.com/backend-api",
            input: ["text", "image"],
            contextWindow: 200_000,
        },
        sessionManager: {
            getSessionId: () => options.sessionId ?? "session-1",
            getBranch: () =>
                options.branchEntries ?? [
                    messageEntry("pre", null, userMessage("pre kept")),
                    nativeCompactionEntry({
                        id: "compact",
                        parentId: "pre",
                        firstKeptEntryId: "pre",
                        model: "gpt-5.4-mini",
                    }),
                    messageEntry("tail", "compact", userMessage("post tail")),
                ],
        },
    };

    const ctx = options.warnings
        ? {
              hasUI: true,
              ui: { notify: (message: string) => options.warnings?.push(message) },
              ...contextFields,
          }
        : { hasUI: false, ...contextFields };

    return testDouble<ExtensionContext>(ctx);
}

function decodeRequestBody(init: RequestInit | undefined): JsonValue {
    const body = init?.body;
    const textBody = JsonStringDecoder.decode(body);
    let bytes: Buffer;
    if (textBody !== undefined) {
        bytes = Buffer.from(textBody);
    } else {
        assert.ok(body instanceof Uint8Array);
        bytes = Buffer.from(body);
    }

    const contentEncoding = new Headers(init?.headers).get("content-encoding");
    assert.ok(contentEncoding === null || contentEncoding === "zstd");
    const serialized =
        contentEncoding === "zstd" ? zstdDecompressSync(bytes).toString() : bytes.toString();

    return JsonValueDecoder.Parse(JSON.parse(serialized));
}

function isRecord<Value>(value: Value): value is Value & JsonObject {
    return JsonObjectDecoder.decode(value) !== undefined;
}

function responseInput(value: unknown): JsonValue[] {
    return [...JsonArrayDecoder.Parse(JsonObjectDecoder.Parse(value).input)];
}

function worldStateText(item: unknown): string {
    const content = JsonArrayDecoder.decode(JsonObjectDecoder.decode(item)?.content);
    if (!content) return "";
    return content
        .flatMap((part) => {
            const text = JsonStringDecoder.decode(JsonObjectDecoder.decode(part)?.text);
            return text === undefined ? [] : [text];
        })
        .join("\n");
}

function textFromResponseItem(item: unknown): string {
    const content = JsonObjectDecoder.decode(item)?.content;
    const directText = JsonStringDecoder.decode(content);
    if (directText !== undefined) return directText;

    const parts = JsonArrayDecoder.decode(content);
    if (!parts) return "";
    return parts
        .flatMap((part) => {
            const text = JsonStringDecoder.decode(JsonObjectDecoder.decode(part)?.text);
            return text === undefined ? [] : [text];
        })
        .join("\n");
}
