import { promisify } from "node:util";

import { Type } from "typebox";

import {
    CodexHttpRequestFailed,
    CodexInvalidJson,
    CodexNetworkUnavailable,
    CodexRequestCancelled,
    CodexStreamRetryable,
    CodexUnexpectedResponse,
    fail,
    isAbortCause as isCodexAbortCause,
    ok,
    type CodexFailure,
    type CodexResult,
} from "../codex/failures.ts";
import { parseRetryAfterHeaders, parseRetryAfterMs } from "../codex/retry-after.ts";
import { waitWithScheduler, type CodexRuntime, type ScheduledTask } from "../runtime.ts";
import { compileSchema } from "../schema-parsing.ts";
import {
    isRemoteCompactionOutputItem,
    JsonObjectDecoder,
    JsonStringDecoder,
} from "./responses-input.ts";
import type {
    JsonObject,
    RemoteCompactionV2Request,
    RemoteCompactionV2Response,
    ResponsesInputItem,
} from "./types.ts";

const DiagnosticScalarDecoder = compileSchema(Type.Union([Type.String(), Type.Number()]));
const NonNegativeIntegerDecoder = compileSchema(Type.Integer({ minimum: 0 }));
const MAX_SSE_TAIL_CHARS = 1_000_000;
const MAX_SSE_EVENT_CHARS = 2_000_000;
const MAX_HTTP_ERROR_BODY_BYTES = 8 * 1024;
const REMOTE_COMPACTION_STREAM_IDLE_TIMEOUT_MS = 300_000;
const MAX_REMOTE_COMPACTION_STREAM_RETRIES = 2;
const REMOTE_COMPACTION_RETRY_INITIAL_DELAY_MS = 200;

type ServerSentEvent = {
    readonly event: string;
    readonly data: readonly string[];
};

type LinkedAttemptController = {
    readonly controller: AbortController;
    readonly dispose: () => void;
};

type RemoteCompactionRetryAdvice = {
    deadlineMs?: number;
};

type RemoteCompactionV2Collector = {
    readonly consume: (event: ServerSentEvent) => CodexResult<void>;
    readonly isComplete: () => boolean;
    readonly finish: () => CodexResult<RemoteCompactionV2Response>;
};

type ServerSentEventDrainResult = {
    readonly blocks: readonly string[];
    readonly tail: string;
};

export async function executeRemoteCompactionV2(
    runtime: { readonly responsesUrl: string; readonly headers: Headers },
    request: RemoteCompactionV2Request,
    options: {
        readonly signal: AbortSignal;
        readonly services: CodexRuntime;
    },
): Promise<CodexResult<RemoteCompactionV2Response>> {
    const { services, signal } = options;
    const encodedRequest = await encodeRemoteCompactionRequest(request, runtime.headers);
    for (let attempt = 0; ; attempt += 1) {
        if (signal.aborted) return cancelledRemoteCompaction(signal.reason);

        const linkedAttempt = createLinkedAttemptController(signal);

        const retryAdvice: RemoteCompactionRetryAdvice = {};
        let result: CodexResult<RemoteCompactionV2Response>;
        try {
            result = await executeRemoteCompactionV2Attempt(
                runtime.responsesUrl,
                encodedRequest,
                linkedAttempt.controller,
                signal,
                services,
                retryAdvice,
            );
            if (result.isErr() && !linkedAttempt.controller.signal.aborted) {
                linkedAttempt.controller.abort(result.error);
            }
        } catch (cause: unknown) {
            if (!linkedAttempt.controller.signal.aborted) linkedAttempt.controller.abort(cause);
            throw cause;
        } finally {
            linkedAttempt.dispose();
        }

        if (
            result.isOk() ||
            !isRetryableRemoteCompactionFailure(result.error) ||
            attempt === MAX_REMOTE_COMPACTION_STREAM_RETRIES
        ) {
            return result;
        }

        let delayMs = REMOTE_COMPACTION_RETRY_INITIAL_DELAY_MS * 2 ** attempt;
        if (
            result.error._tag === "CodexStreamRetryable" &&
            result.error.retryAfterMs !== undefined
        ) {
            delayMs = result.error.retryAfterMs;
        }

        if (retryAdvice.deadlineMs !== undefined) {
            delayMs = Math.max(0, retryAdvice.deadlineMs - services.clock.nowMs());
        }

        try {
            await waitWithScheduler(services.scheduler, delayMs, { signal });
        } catch (cause: unknown) {
            return cancelledRemoteCompaction(cause);
        }
    }
}

type EncodedRemoteCompactionRequest = {
    readonly body: BodyInit;
    readonly headers: Headers;
};

async function encodeRemoteCompactionRequest(
    request: RemoteCompactionV2Request,
    sourceHeaders: Headers,
): Promise<EncodedRemoteCompactionRequest> {
    const serialized = JSON.stringify(request);
    const headers = new Headers(sourceHeaders);
    headers.set("Accept", "text/event-stream");

    try {
        const zlib = process.getBuiltinModule("node:zlib");
        const body = await promisify(zlib.zstdCompress)(serialized, {
            params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 },
        });

        headers.set("Content-Encoding", "zstd");

        return { body, headers };
    } catch {
        headers.delete("Content-Encoding");
        return { body: serialized, headers };
    }
}

async function executeRemoteCompactionV2Attempt(
    responsesUrl: string,
    request: EncodedRemoteCompactionRequest,
    attemptController: AbortController,
    parentSignal: AbortSignal,
    services: CodexRuntime,
    retryAdvice: RemoteCompactionRetryAdvice,
): Promise<CodexResult<RemoteCompactionV2Response>> {
    const signal = attemptController.signal;
    let response: Response;
    try {
        response = await services.fetch(responsesUrl, {
            method: "POST",
            headers: request.headers,
            signal,
            body: request.body,
        });
    } catch (cause: unknown) {
        if (isCodexAbortCause(cause) || parentSignal.aborted) {
            return fail(
                new CodexRequestCancelled({
                    operation: "nativeCompaction",
                    message: "Codex remote compaction request was cancelled.",
                    cause,
                }),
            );
        }

        return fail(
            new CodexNetworkUnavailable({
                operation: "nativeCompaction",
                provider: "openai-codex",
                message: "Codex remote compaction network request failed.",
                cause,
            }),
        );
    }

    if (!response.ok) {
        const receivedAt = services.clock.nowMs();
        const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"), receivedAt);
        if (retryAfterMs !== undefined) retryAdvice.deadlineMs = receivedAt + retryAfterMs;

        let detail: string | undefined;
        try {
            detail = await readSafeHttpErrorDetail(
                response,
                request.headers.get("Authorization"),
                signal,
                services,
                attemptController,
            );
        } catch (cause: unknown) {
            return cancelledRemoteCompaction(cause);
        }

        return fail(
            new CodexHttpRequestFailed({
                operation: "nativeCompaction",
                provider: "openai-codex",
                status: response.status,
                message: `Codex remote compaction failed with HTTP ${response.status}.${detail ? ` ${detail}` : ""}`,
            }),
        );
    }

    try {
        if (!response.body) {
            const text = await readRemoteCompactionResponseText(
                response,
                signal,
                services,
                attemptController,
            );
            return collectRemoteCompactionV2Output(text, services.clock.nowMs, retryAdvice);
        }

        return await collectRemoteCompactionV2OutputFromStream(
            response.body,
            signal,
            services,
            attemptController,
            retryAdvice,
        );
    } catch (cause: unknown) {
        if (cause instanceof RemoteCompactionIdleTimeout) {
            return fail(
                new CodexNetworkUnavailable({
                    operation: "nativeCompaction",
                    provider: "openai-codex",
                    message: "Codex remote compaction stream timed out while idle.",
                    cause,
                }),
            );
        }

        if (cause instanceof RemoteCompactionTransportFailure) {
            return fail(
                new CodexNetworkUnavailable({
                    operation: "nativeCompaction",
                    provider: "openai-codex",
                    message: "Codex remote compaction stream failed.",
                    cause: cause.cause,
                }),
            );
        }

        if (isCodexAbortCause(cause) || parentSignal.aborted) {
            return cancelledRemoteCompaction(cause);
        }

        throw cause;
    }
}

class RemoteCompactionIdleTimeout extends Error {
    constructor() {
        super(
            `Remote compaction stream was idle for ${REMOTE_COMPACTION_STREAM_IDLE_TIMEOUT_MS}ms.`,
        );
        this.name = "RemoteCompactionIdleTimeout";
    }
}

class RemoteCompactionTransportFailure extends Error {
    override readonly cause: unknown;

    constructor(message: string, cause: unknown) {
        super(message);
        this.name = "RemoteCompactionTransportFailure";
        this.cause = cause;
    }
}

function createLinkedAttemptController(parentSignal: AbortSignal): LinkedAttemptController {
    const controller = new AbortController();
    const onParentAbort = () =>
        controller.abort(parentSignal.reason ?? new DOMException("Aborted", "AbortError"));
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });

    return {
        controller,
        dispose: () => parentSignal.removeEventListener("abort", onParentAbort),
    };
}

function isRetryableRemoteCompactionFailure(error: CodexFailure): boolean {
    if (error._tag === "CodexNetworkUnavailable" || error._tag === "CodexStreamRetryable")
        return true;
    if (error._tag !== "CodexHttpRequestFailed") return false;
    return error.status === 408 || error.status === 409 || error.status >= 500;
}

function cancelledRemoteCompaction<T>(cause: unknown): CodexResult<T> {
    return fail(
        new CodexRequestCancelled({
            operation: "nativeCompaction",
            message: "Codex remote compaction request was cancelled.",
            cause,
        }),
    );
}

async function withRemoteCompactionIdleTimeout<T>(
    operation: Promise<T>,
    signal: AbortSignal,
    services: CodexRuntime,
    onTimeout: (cause: RemoteCompactionIdleTimeout) => void,
): Promise<T> {
    if (signal.aborted) {
        const abortReason =
            signal.reason instanceof Error
                ? signal.reason
                : new DOMException("Aborted", "AbortError");
        return Promise.reject(abortReason);
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let timeoutTask: ScheduledTask | undefined;
        const settle = (complete: () => void) => {
            if (settled) return;

            settled = true;
            timeoutTask?.cancel();
            signal.removeEventListener("abort", onAbort);
            complete();
        };

        const onAbort = () => {
            const abortReason =
                signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException("Aborted", "AbortError");

            settle(() => reject(abortReason));
        };

        signal.addEventListener("abort", onAbort, { once: true });
        operation.then(
            (value) => settle(() => resolve(value)),
            (cause: unknown) =>
                settle(() => reject(cause instanceof Error ? cause : new Error(String(cause)))),
        );
        timeoutTask = services.scheduler.set(REMOTE_COMPACTION_STREAM_IDLE_TIMEOUT_MS, () => {
            const cause = new RemoteCompactionIdleTimeout();

            settle(() => reject(cause));
            onTimeout(cause);
        });

        // oxlint-disable-next-line typescript/no-unnecessary-condition -- SAFETY: settled can be mutated synchronously during scheduler registration.
        if (settled) timeoutTask.cancel();
    });
}

async function readRemoteCompactionResponseText(
    response: Response,
    signal: AbortSignal,
    services: CodexRuntime,
    attemptController: AbortController,
): Promise<string> {
    const text = response.text().catch((cause: unknown) => {
        if (isCodexAbortCause(cause) || signal.aborted) throw cause;
        throw new RemoteCompactionTransportFailure(
            "Remote compaction response body read failed.",
            cause,
        );
    });

    return withRemoteCompactionIdleTimeout(text, signal, services, (cause) =>
        attemptController.abort(cause),
    );
}

async function readSafeHttpErrorDetail(
    response: Response,
    authorization: string | null,
    signal: AbortSignal,
    services: CodexRuntime,
    attemptController: AbortController,
): Promise<string | undefined> {
    const credential = authorization?.replace(/^Bearer\s+/iu, "");
    const requestId = safeDiagnosticValue(response.headers.get("x-request-id"), credential);
    let payload: unknown;

    try {
        const body = await readResponseTextPrefix(
            response,
            MAX_HTTP_ERROR_BODY_BYTES,
            signal,
            services,
            attemptController,
        );
        payload = JSON.parse(body);
    } catch (cause: unknown) {
        if (signal.reason instanceof RemoteCompactionIdleTimeout) {
            return requestId ? `request_id=${requestId}` : undefined;
        }

        if (isCodexAbortCause(cause) || signal.aborted) throw cause;
        return requestId ? `request_id=${requestId}` : undefined;
    }

    const root = JsonObjectDecoder.decode(payload);
    if (!root) return requestId ? `request_id=${requestId}` : undefined;

    const nestedError = JsonObjectDecoder.decode(root.error);
    const error = nestedError ?? root;
    const type = safeDiagnosticValue(error.type, credential);
    const code = safeDiagnosticValue(error.code, credential);
    const message = safeDiagnosticValue(error.message ?? error.detail, credential, 500);
    const fields = [
        type ? `type=${type}` : undefined,
        code ? `code=${code}` : undefined,
        message ? `message=${message}` : undefined,
        requestId ? `request_id=${requestId}` : undefined,
    ].filter((field): field is string => field !== undefined);

    return fields.length > 0 ? fields.join(" ") : undefined;
}

async function readResponseTextPrefix(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    services: CodexRuntime,
    attemptController: AbortController,
): Promise<string> {
    if (!response.body) return "";

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remaining = maxBytes;
    let text = "";

    try {
        for (;;) {
            const { value, done } = await readRemoteCompactionStreamChunk(
                reader,
                signal,
                services,
                attemptController,
            );

            if (done) return text + decoder.decode();
            if (value.length === 0) continue;

            const retained = value.subarray(0, remaining);
            text += decoder.decode(retained, { stream: retained.length === value.length });
            remaining -= retained.length;
            if (remaining === 0) {
                await cancelStreamReader(reader);
                return text + decoder.decode();
            }
        }
    } catch (cause: unknown) {
        await cancelStreamReader(reader);
        throw cause;
    }
}

async function readRemoteCompactionStreamChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
    services: CodexRuntime,
    attemptController: AbortController,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    const read = reader.read().catch((cause: unknown) => {
        if (isCodexAbortCause(cause) || signal.aborted) throw cause;
        throw new RemoteCompactionTransportFailure("Remote compaction stream read failed.", cause);
    });

    return withRemoteCompactionIdleTimeout(read, signal, services, (cause) =>
        attemptController.abort(cause),
    );
}

function safeDiagnosticValue(
    value: unknown,
    credential: string | undefined,
    maxCharacters = 128,
): string | undefined {
    const diagnosticValue = DiagnosticScalarDecoder.decode(value);
    if (diagnosticValue === undefined) return undefined;

    let text = String(diagnosticValue);
    if (credential !== undefined && credential.length > 0) {
        text = text.replaceAll(credential, "[redacted]");
    }

    const normalized = text
        .replaceAll(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
        .replaceAll(/\bsk-[A-Za-z0-9_-]+\b/g, "[redacted]")
        .replaceAll(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]")
        .replaceAll(/\s+/g, " ")
        .trim();
    if (normalized.length === 0) return undefined;
    return Array.from(normalized).slice(0, maxCharacters).join("");
}

async function collectRemoteCompactionV2OutputFromStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    services: CodexRuntime,
    attemptController: AbortController,
    retryAdvice: RemoteCompactionRetryAdvice,
): Promise<CodexResult<RemoteCompactionV2Response>> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const collector = createRemoteCompactionV2Collector(services.clock.nowMs, retryAdvice);
    let buffer = "";

    try {
        for (;;) {
            const { value, done } = await readRemoteCompactionStreamChunk(
                reader,
                signal,
                services,
                attemptController,
            );

            if (done) break;

            // The undrained tail holds no delimiter, so a new one can start at most three
            // characters before the appended text.
            const scanStart = Math.max(0, buffer.length - 3);

            buffer += decoder.decode(value, { stream: true });

            const drained = drainCompleteServerSentEventBlocks(buffer, scanStart);
            if (drained.blocks.length === 0 && buffer.length > MAX_SSE_TAIL_CHARS) {
                await cancelStreamReader(reader);
                return fail(createOversizedRemoteCompactionStreamError());
            }

            buffer = drained.tail;

            for (const block of drained.blocks) {
                if (block.length > MAX_SSE_EVENT_CHARS) {
                    await cancelStreamReader(reader);
                    return fail(createOversizedRemoteCompactionStreamError());
                }

                const event = parseServerSentEventBlock(block);
                if (!event) continue;

                const consumed = collector.consume(event);
                if (consumed.isErr()) {
                    await cancelStreamReader(reader);
                    return fail(consumed.error);
                }

                if (collector.isComplete()) {
                    await cancelStreamReader(reader);
                    return collector.finish();
                }
            }
        }
    } catch (cause: unknown) {
        await cancelStreamReader(reader);
        throw cause;
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
        if (buffer.length > MAX_SSE_EVENT_CHARS)
            return fail(createOversizedRemoteCompactionStreamError());

        const event = parseServerSentEventBlock(buffer);
        if (event) {
            const consumed = collector.consume(event);
            if (consumed.isErr()) return fail(consumed.error);
        }
    }

    return collector.finish();
}

async function cancelStreamReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
        await reader.cancel();
    } catch {
        // The original stream result or failure is more useful than cancellation cleanup errors.
    }
}

function collectRemoteCompactionV2Output(
    sseText: string,
    nowMs: () => number,
    retryAdvice: RemoteCompactionRetryAdvice,
): CodexResult<RemoteCompactionV2Response> {
    const collector = createRemoteCompactionV2Collector(nowMs, retryAdvice);
    for (const event of parseServerSentEvents(sseText)) {
        const consumed = collector.consume(event);
        if (consumed.isErr()) return fail(consumed.error);
    }

    return collector.finish();
}

function createRemoteCompactionV2Collector(
    nowMs: () => number,
    retryAdvice: RemoteCompactionRetryAdvice,
): RemoteCompactionV2Collector {
    let outputItemCount = 0;
    const compactionItems: ResponsesInputItem[] = [];
    let completed = false;
    let responseId: string | undefined;
    let createdAt: number | string | undefined;
    let serviceTier: string | undefined;
    let usage: RemoteCompactionV2Response["usage"];

    return {
        consume(event: ServerSentEvent): CodexResult<void> {
            if (event.event === "response.output_item.done") {
                const item = parseEventItem(event.data);
                if (item.isErr()) return fail(item.error);
                if (!item.value) return ok(undefined);

                outputItemCount += 1;

                if (isRemoteCompactionOutputItem(item.value)) {
                    compactionItems.push(item.value);
                }

                return ok(undefined);
            }

            if (event.event === "response.completed") {
                const response = parseEventResponse(event.data);
                if (response.isErr()) return fail(response.error);

                completed = true;
                responseId = JsonStringDecoder.decode(response.value?.id);
                createdAt = parseCreatedAt(response.value);
                serviceTier = JsonStringDecoder.decode(response.value?.service_tier);
                usage = parseCompactionUsage(response.value);
                return ok(undefined);
            }

            if (event.event === "response.failed" || event.event === "response.incomplete") {
                const receivedAt = nowMs();
                const error = parseResponsesStreamFailure(event.data, event.event, receivedAt);
                if (error._tag === "CodexStreamRetryable" && error.retryAfterMs !== undefined) {
                    retryAdvice.deadlineMs = receivedAt + error.retryAfterMs;
                }

                return fail(error);
            }

            return ok(undefined);
        },
        isComplete: () => completed,
        finish(): CodexResult<RemoteCompactionV2Response> {
            if (!completed) {
                return fail(
                    new CodexNetworkUnavailable({
                        operation: "nativeCompaction",
                        provider: "openai-codex",
                        message: "Remote compaction stream closed before response.completed.",
                        cause: new Error(
                            "Remote compaction stream closed before response.completed.",
                        ),
                    }),
                );
            }

            if (compactionItems.length !== 1) {
                return fail(
                    new CodexUnexpectedResponse({
                        operation: "nativeCompaction",
                        provider: "openai-codex",
                        message: `Remote compaction expected exactly one compaction output item, got ${compactionItems.length} from ${outputItemCount} output items.`,
                    }),
                );
            }

            const [compactionOutput] = compactionItems;
            if (!compactionOutput) {
                return fail(
                    new CodexUnexpectedResponse({
                        operation: "nativeCompaction",
                        provider: "openai-codex",
                        message: "Remote compaction output disappeared.",
                    }),
                );
            }

            return ok({ compactionOutput, id: responseId, createdAt, serviceTier, usage });
        },
    };
}

function createOversizedRemoteCompactionStreamError(): CodexUnexpectedResponse {
    return new CodexUnexpectedResponse({
        operation: "nativeCompaction",
        provider: "openai-codex",
        message: "Remote compaction stream event exceeded maximum size.",
    });
}

function drainCompleteServerSentEventBlocks(
    buffer: string,
    scanStart: number,
): ServerSentEventDrainResult {
    const blocks: string[] = [];
    const separator = /\r?\n\r?\n/g;
    separator.lastIndex = scanStart;

    let blockStart = 0;

    for (let match = separator.exec(buffer); match !== null; match = separator.exec(buffer)) {
        blocks.push(buffer.slice(blockStart, match.index));
        blockStart = match.index + match[0].length;
    }

    return { blocks, tail: buffer.slice(blockStart) };
}

function parseServerSentEvents(text: string): ServerSentEvent[] {
    return text.split(/\r?\n\r?\n/).flatMap((block) => {
        const event = parseServerSentEventBlock(block);
        return event ? [event] : [];
    });
}

function parseServerSentEventBlock(block: string): ServerSentEvent | undefined {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice("event:".length).trim();
        else if (line.startsWith("data:")) data.push(line.slice("data:".length).trimStart());
    }

    return data.length > 0 ? { event, data } : undefined;
}

function parseEventItem(data: readonly string[]): CodexResult<ResponsesInputItem | undefined> {
    const payload = parseEventPayload(data);
    if (payload.isErr()) return payload;
    return ok(JsonObjectDecoder.decode(payload.value?.item));
}

function parseEventResponse(data: readonly string[]): CodexResult<ResponsesInputItem | undefined> {
    const payload = parseEventPayload(data);
    if (payload.isErr()) return payload;
    return ok(JsonObjectDecoder.decode(payload.value?.response));
}

function parseEventPayload(data: readonly string[]): CodexResult<JsonObject | undefined> {
    const text = data.join("\n").trim();
    if (text.length === 0 || text === "[DONE]") return ok(undefined);
    try {
        const rawPayload: unknown = JSON.parse(text);
        return ok(JsonObjectDecoder.decode(rawPayload));
    } catch (cause: unknown) {
        return fail(
            new CodexInvalidJson({
                operation: "nativeCompaction",
                provider: "openai-codex",
                message: "Remote compaction stream event was not valid JSON.",
                cause,
            }),
        );
    }
}

function parseCreatedAt(response: ResponsesInputItem | undefined): number | string | undefined {
    return DiagnosticScalarDecoder.decode(response?.created_at);
}

function parseCompactionUsage(
    response: ResponsesInputItem | undefined,
): RemoteCompactionV2Response["usage"] {
    const usage = JsonObjectDecoder.decode(response?.usage);
    if (!usage) return undefined;

    const inputTokens = nonNegativeTokenCount(usage.input_tokens);
    const outputTokens = nonNegativeTokenCount(usage.output_tokens);
    const inputTokenDetails = JsonObjectDecoder.decode(usage.input_tokens_details);
    const outputTokenDetails = JsonObjectDecoder.decode(usage.output_tokens_details);
    const cacheRead = nonNegativeTokenCount(inputTokenDetails?.cached_tokens) ?? 0;
    const cacheWrite = nonNegativeTokenCount(inputTokenDetails?.cache_write_tokens) ?? 0;
    const reasoning = nonNegativeTokenCount(outputTokenDetails?.reasoning_tokens);
    const totalTokens = nonNegativeTokenCount(usage.total_tokens);
    if (
        inputTokens === undefined &&
        outputTokens === undefined &&
        totalTokens === undefined &&
        cacheRead === 0 &&
        cacheWrite === 0
    )
        return undefined;

    const input = Math.max(0, (inputTokens ?? 0) - cacheRead - cacheWrite);
    const output = outputTokens ?? 0;
    const parsed: NonNullable<RemoteCompactionV2Response["usage"]> = {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: totalTokens ?? input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    if (reasoning !== undefined) parsed.reasoning = reasoning;

    return parsed;
}

function nonNegativeTokenCount(value: JsonObject[string]): number | undefined {
    return NonNegativeIntegerDecoder.decode(value);
}

const FATAL_RESPONSES_ERROR_CODES = new Set([
    "context_length_exceeded",
    "insufficient_quota",
    "usage_not_included",
    "cyber_policy",
    "misalignment_policy_violation",
    "invalid_prompt",
    "bio_policy",
    "invalid_request",
    "invalid_request_error",
    "invalid_argument",
    "invalid_input",
    "content_policy_violation",
]);

function parseResponsesStreamFailure(
    data: readonly string[],
    event: string,
    nowMs: number,
): CodexFailure {
    const response = parseEventResponse(data);
    if (response.isErr()) return response.error;

    const error = JsonObjectDecoder.decode(response.value?.error);
    const code = JsonStringDecoder.decode(error?.code);
    const type = JsonStringDecoder.decode(error?.type);
    const detail = JsonStringDecoder.decode(error?.message)?.trim();
    const message = detail
        ? `${event}: ${detail}`
        : `${event} event received during remote compaction v2`;

    if (
        event === "response.failed" &&
        error &&
        type !== "invalid_request_error" &&
        !FATAL_RESPONSES_ERROR_CODES.has(code ?? "")
    ) {
        return new CodexStreamRetryable({
            operation: "nativeCompaction",
            provider: "openai-codex",
            message,
            code,
            retryAfterMs: parseStreamRetryDelay(error, code, detail, nowMs),
        });
    }

    return new CodexUnexpectedResponse({
        operation: "nativeCompaction",
        provider: "openai-codex",
        message,
    });
}

function parseStreamRetryDelay(
    error: JsonObject,
    code: string | undefined,
    detail: string | undefined,
    nowMs: number,
): number | undefined {
    const headerDelayMs = parseRetryAfterHeaders(error.headers, nowMs);
    if (headerDelayMs !== undefined) return headerDelayMs;
    if (code === "rate_limit_exceeded" || code === "slow_down") return parseRateLimitDelay(detail);
    return undefined;
}

function parseRateLimitDelay(message: string | undefined): number | undefined {
    const match = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|seconds?|s)/i.exec(message ?? "");
    if (!match) return undefined;

    const delayMs = Number(match[1]) * (match[2]?.toLowerCase() === "ms" ? 1 : 1000);
    return Number.isFinite(delayMs) && delayMs <= 2_147_483_647 ? Math.floor(delayMs) : undefined;
}
