import type {
    Api,
    AssistantMessage,
    Model,
    SimpleStreamOptions,
    TextContent,
} from "@earendil-works/pi-ai";
import type {
    AgentSettledEvent,
    BeforeAgentStartEvent,
    ExtensionAPI,
    ExtensionContext,
    ModelSelectEvent,
    SessionEntry,
    SessionInfoChangedEvent,
    SessionShutdownEvent,
    SessionStartEvent,
    SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { preparePickerPayload } from "./picker-request.ts";
import {
    formatPickerModelReference,
    loadAutonameSessionSettings,
    type ExtensionSettings,
    type PickerModelReference,
} from "./settings.ts";
import {
    AUTONAME_STATE_ENTRY_TYPE,
    buildConversationContext,
    buildRepositoryContext,
    createSessionNamingState,
    getNamingRequest,
    getPendingNamingPhase,
    hasReachedTrigger,
    isOpaqueNamingPrompt,
    markSessionNamingComplete,
    measureSession,
    normalizeSessionName,
    parseStoredSessionNamingState,
    renderNamingPrompt,
    type NamingPhase,
    type SessionMetrics,
    type SessionNamingState,
    type StoredSessionNamingStateResult,
} from "./session-naming.ts";

type NamingContext = Pick<
    ExtensionContext,
    "cwd" | "hasUI" | "model" | "sessionManager" | "isProjectTrusted"
> & {
    readonly ui: Pick<ExtensionContext["ui"], "notify">;
    readonly modelRegistry: Pick<ExtensionContext["modelRegistry"], "find" | "getApiKeyAndHeaders">;
};

type NamingEventHandlers = {
    readonly session_start: (event: SessionStartEvent, ctx: NamingContext) => void;
    readonly session_info_changed: (event: SessionInfoChangedEvent, ctx: NamingContext) => void;
    readonly session_tree: (event: SessionTreeEvent, ctx: NamingContext) => void;
    readonly model_select: (event: ModelSelectEvent, ctx: NamingContext) => void;
    readonly before_agent_start: (event: BeforeAgentStartEvent, ctx: NamingContext) => void;
    readonly agent_settled: (event: AgentSettledEvent, ctx: NamingContext) => Promise<void>;
    readonly session_shutdown: (event: SessionShutdownEvent, ctx: NamingContext) => Promise<void>;
};

type NamingExtensionApi = Pick<ExtensionAPI, "setSessionName" | "getSessionName" | "exec"> & {
    appendEntry(customType: string, data: SessionNamingState): void;

    on<Event extends keyof NamingEventHandlers>(
        event: Event,
        handler: NamingEventHandlers[Event],
    ): void;
};

type PickSessionNameOutcome =
    | { readonly type: "picked"; readonly name: string }
    | { readonly type: "cancelled" }
    | { readonly type: "modelUnavailable"; readonly diagnostic: string }
    | { readonly type: "authenticationUnavailable"; readonly diagnostic: string }
    | { readonly type: "requestFailed"; readonly diagnostic: string }
    | { readonly type: "timeout"; readonly diagnostic: string }
    | { readonly type: "invalidOutput"; readonly diagnostic: string };

type ActiveNamingAttempt = {
    readonly controller: AbortController;
    readonly sessionGeneration: number;
    readonly nameRevision: number;
    readonly nameAtStart: string | undefined;
    readonly leafIdAtStart: string | null;
};

type PickSessionNameOptions = {
    readonly settings: ExtensionSettings;
    readonly phase: NamingPhase;
    readonly entries: readonly SessionEntry[];
    readonly pendingPrompt: string | undefined;
    readonly ctx: NamingContext;
    readonly signal: AbortSignal;
    readonly repositoryContext: string;
};

type NamingCheckpoint =
    | { readonly type: "prompt"; readonly prompt: string }
    | { readonly type: "settled" };

type AuthenticationResolution =
    | {
          readonly type: "resolved";

          readonly auth: Awaited<
              ReturnType<ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"]>
          >;
      }
    | { readonly type: "cancelled" }
    | { readonly type: "failed" };

type RestoredNamingState = {
    readonly state: SessionNamingState;
    readonly storedStateIssue: "invalid" | "unsupportedVersion" | undefined;
};

function resolvePickerModel(
    reference: PickerModelReference,
    ctx: NamingContext,
): Model<Api> | undefined {
    if (reference.type === "current") {
        if (ctx.model === undefined) {
            return undefined;
        }

        return ctx.modelRegistry.find(ctx.model.provider, ctx.model.id);
    }

    return ctx.modelRegistry.find(reference.provider, reference.id);
}

/**
 * Inspect the latest stored naming state on the active branch. The newest
 * matching entry owns recovery: invalid or future-version state is surfaced
 * instead of silently reviving an older baseline.
 */
function maybeFindStoredNamingState(
    entries: readonly SessionEntry[],
): StoredSessionNamingStateResult | { readonly type: "notFound" } {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry?.type !== "custom" || entry.customType !== AUTONAME_STATE_ENTRY_TYPE) {
            continue;
        }

        return parseStoredSessionNamingState(entry.data);
    }

    return { type: "notFound" };
}

function createZeroMetrics(): SessionMetrics {
    return {
        messages: 0,
        turns: 0,
        toolCalls: 0,
        tokens: 0,
    };
}

function timeoutDiagnostic(timeoutMs: number): string {
    const seconds = timeoutMs / 1000;
    return `Session naming timed out after ${seconds} second${seconds === 1 ? "" : "s"}.`;
}

function restoreNamingState(
    entries: readonly SessionEntry[],
    currentName: string | undefined,
    missingStateBaseline: "current" | "zero",
    nowMs: number,
): RestoredNamingState {
    const currentMetrics = measureSession(entries);
    const stored = maybeFindStoredNamingState(entries);
    if (stored.type === "found") {
        if (stored.state.initialNameSet === (currentName !== undefined)) {
            return { state: stored.state, storedStateIssue: undefined };
        }

        return {
            state: createSessionNamingState({
                initialNameSet: currentName !== undefined,
                baseline: currentMetrics,
                baselineAtMs: nowMs,
            }),
            storedStateIssue: undefined,
        };
    }

    const baseline =
        currentName !== undefined || missingStateBaseline === "current"
            ? currentMetrics
            : createZeroMetrics();

    return {
        state: createSessionNamingState({
            initialNameSet: currentName !== undefined,
            baseline,
            baselineAtMs: nowMs,
        }),
        storedStateIssue:
            stored.type === "invalid" || stored.type === "unsupportedVersion"
                ? stored.type
                : undefined,
    };
}

/**
 * Wait for Pi's non-cancellable authentication lookup within the caller's
 * cancellation lifetime. The late dependency promise remains observed so a
 * post-cancellation rejection cannot become unhandled.
 */
async function resolveAuthentication(
    ctx: NamingContext,
    model: Model<Api>,
    signal: AbortSignal,
): Promise<AuthenticationResolution> {
    if (signal.aborted) {
        return { type: "cancelled" };
    }

    return new Promise((resolve) => {
        let completed = false;
        const handleAbort = (): void => {
            if (completed) {
                return;
            }

            completed = true;
            resolve({ type: "cancelled" });
        };

        const finish = (resolution: AuthenticationResolution): void => {
            if (completed) {
                return;
            }

            completed = true;
            signal.removeEventListener("abort", handleAbort);
            resolve(resolution);
        };

        signal.addEventListener("abort", handleAbort, { once: true });

        let authenticationPromise: ReturnType<
            ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"]
        >;

        try {
            authenticationPromise = ctx.modelRegistry.getApiKeyAndHeaders(model);
        } catch {
            finish({ type: "failed" });
            return;
        }

        void authenticationPromise.then(
            (auth) => finish({ type: "resolved", auth }),
            () => finish({ type: "failed" }),
        );
    });
}

interface ModelRuntimeComplete {
    completeSimple(
        model: Model<Api>,
        context: {
            messages: {
                role: "user";
                content: TextContent[];
                timestamp: number;
            }[];
        },
        options?: SimpleStreamOptions,
    ): Promise<AssistantMessage>;
}

function hasCompleteSimple(value: unknown): value is ModelRuntimeComplete {
    return (
        typeof value === "object" &&
        value !== null &&
        "completeSimple" in value &&
        typeof value.completeSimple === "function"
    );
}

async function completePickerModel(
    ctx: NamingContext,
    model: Model<Api>,
    prompt: string,
    streamOptions: SimpleStreamOptions,
): Promise<AssistantMessage> {
    const context = {
        messages: [
            {
                role: "user" as const,
                content: [{ type: "text" as const, text: prompt }],
                timestamp: Date.now(),
            },
        ],
    };
    const registry: object = ctx.modelRegistry;
    if ("runtime" in registry && hasCompleteSimple(registry.runtime)) {
        return registry.runtime.completeSimple(model, context, streamOptions);
    }

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    return completeSimple(model, context, streamOptions);
}

async function pickSessionName(options: PickSessionNameOptions): Promise<PickSessionNameOutcome> {
    const { settings, phase, entries, pendingPrompt, ctx, signal, repositoryContext } = options;
    const timeoutSignal = AbortSignal.timeout(settings.timeoutMs);
    const operationSignal = AbortSignal.any([signal, timeoutSignal]);
    const model = resolvePickerModel(settings.model, ctx);
    if (model === undefined) {
        return {
            type: "modelUnavailable",
            diagnostic: `Session naming skipped: picker model "${formatPickerModelReference(settings.model)}" is not available.`,
        };
    }

    const authentication = await resolveAuthentication(ctx, model, operationSignal);
    if (authentication.type === "cancelled") {
        return timeoutSignal.aborted
            ? { type: "timeout", diagnostic: timeoutDiagnostic(settings.timeoutMs) }
            : { type: "cancelled" };
    }

    if (authentication.type === "failed") {
        return {
            type: "authenticationUnavailable",
            diagnostic:
                "Session naming skipped because picker model authentication could not be resolved.",
        };
    }

    const { auth } = authentication;

    if (operationSignal.aborted) {
        return timeoutSignal.aborted
            ? { type: "timeout", diagnostic: timeoutDiagnostic(settings.timeoutMs) }
            : { type: "cancelled" };
    }

    if (!auth.ok) {
        return {
            type: "authenticationUnavailable",
            diagnostic: `Session naming skipped: picker model "${formatPickerModelReference(settings.model)}" has no available authentication.`,
        };
    }

    // auth.ok may legitimately carry only headers, or no credentials at all
    // (header-only and credential-free local providers); apiKey is optional
    // in the model registry contract.

    const prompt = renderNamingPrompt(
        settings.prompt,
        {
            repositoryContext,
            conversation: buildConversationContext(entries, {
                phase,
                scope: settings.conversationScope,
                pendingPrompt,
            }),
            currentName: ctx.sessionManager.getSessionName() ?? "(unnamed)",
            cwd: ctx.cwd,
            reason: phase,
        },
        settings.nameConstraints.minLength,
        settings.nameConstraints.maxLength,
    );

    try {
        const streamOptions: SimpleStreamOptions = {};
        if (auth.apiKey !== undefined) {
            streamOptions.apiKey = auth.apiKey;
        }

        if (auth.headers !== undefined) {
            streamOptions.headers = auth.headers;
        }

        if (auth.env !== undefined) {
            streamOptions.env = auth.env;
        }

        if (settings.reasoningEffort !== "off") {
            streamOptions.reasoning = settings.reasoningEffort;
        }

        // Request headers decide whether the picker model requires the
        // Responses Lite payload shape, so the resolved auth headers must
        // accompany every payload inspection.
        streamOptions.onPayload = (payload) => preparePickerPayload(model, payload, auth.headers);
        streamOptions.signal = operationSignal;

        const response = await completePickerModel(ctx, model, prompt, streamOptions);
        if (response.stopReason === "aborted") {
            if (timeoutSignal.aborted) {
                return { type: "timeout", diagnostic: timeoutDiagnostic(settings.timeoutMs) };
            }

            return { type: "cancelled" };
        }

        if (response.stopReason === "error") {
            return {
                type: "requestFailed",
                diagnostic:
                    "Session naming failed because the picker model could not complete its request.",
            };
        }

        const rawName = response.content
            .filter((block): block is TextContent => block.type === "text")
            .map((block) => block.text)
            .join("\n");
        const name = normalizeSessionName(
            rawName,
            settings.nameConstraints.minLength,
            settings.nameConstraints.maxLength,
        );
        if (name === undefined) {
            return {
                type: "invalidOutput",
                diagnostic:
                    "Session naming skipped because the picker model returned an unusable name.",
            };
        }

        return { type: "picked", name };
    } catch {
        if (timeoutSignal.aborted) {
            return { type: "timeout", diagnostic: timeoutDiagnostic(settings.timeoutMs) };
        }

        if (signal.aborted) {
            return { type: "cancelled" };
        }

        return {
            type: "requestFailed",
            diagnostic:
                "Session naming failed because the picker model request could not be completed.",
        };
    }
}

class AutonameSessionController {
    private readonly pi: NamingExtensionApi;
    private settings: ExtensionSettings | undefined;
    private namingState: SessionNamingState | undefined;
    private sessionGeneration = 0;
    private nameRevision = 0;
    private sessionAbortController: AbortController | undefined;
    private activeAttempt: ActiveNamingAttempt | undefined;
    private pickerDiagnosticShown = false;
    private storedStateDiagnosticShown = false;
    private pendingAutoName: string | undefined;
    private namingBlockedReason: "modelUnavailable" | undefined;
    private lastFailedAttempt:
        | { readonly metrics: SessionMetrics; readonly atMs: number }
        | undefined;
    private readonly backgroundNamingTasks = new Set<Promise<void>>();

    constructor(pi: NamingExtensionApi) {
        this.pi = pi;
    }

    startSession(ctx: NamingContext): void {
        this.sessionAbortController?.abort();
        this.sessionAbortController = new AbortController();
        this.invalidateActiveAttempt();
        this.sessionGeneration += 1;
        this.nameRevision = 0;
        this.pickerDiagnosticShown = false;
        this.storedStateDiagnosticShown = false;
        this.pendingAutoName = undefined;
        this.namingBlockedReason = undefined;
        this.lastFailedAttempt = undefined;

        const loaded = loadAutonameSessionSettings(ctx);
        this.settings = loaded.settings;

        if (ctx.hasUI) {
            for (const diagnostic of loaded.diagnostics) {
                ctx.ui.notify(diagnostic.message, diagnostic.severity);
            }
        }

        const restored = restoreNamingState(
            ctx.sessionManager.getBranch(),
            ctx.sessionManager.getSessionName(),
            "zero",
            Date.now(),
        );
        this.namingState = restored.state;

        if (restored.storedStateIssue !== undefined && ctx.hasUI) {
            this.storedStateDiagnosticShown = true;
            ctx.ui.notify(
                restored.storedStateIssue === "unsupportedVersion"
                    ? "Session naming state was written by an unsupported version and was ignored."
                    : "Invalid session naming state was ignored.",
                "warning",
            );
        }
    }

    onSessionInfoChanged(name: string | undefined, ctx: NamingContext): void {
        if (this.pendingAutoName !== undefined && name === this.pendingAutoName) {
            this.pendingAutoName = undefined;
            return;
        }

        this.pendingAutoName = undefined;

        // A user-initiated rename invalidates any in-flight naming attempt:
        // the picked name was computed against the previous name state, and
        // applying it would overwrite the user's change.
        this.nameRevision += 1;
        this.invalidateActiveAttempt();

        const currentMetrics = measureSession(ctx.sessionManager.getBranch());
        this.namingState = createSessionNamingState({
            initialNameSet: name !== undefined,
            baseline: currentMetrics,
            baselineAtMs: Date.now(),
        });
        this.pi.appendEntry(AUTONAME_STATE_ENTRY_TYPE, this.namingState);
    }

    onSessionTree(ctx: NamingContext): void {
        // Branch navigation moves to a different conversation: invalidate any
        // in-flight attempt (its name would apply to a branch it never
        // inspected), then restore state from the newly active branch. A
        // branch without usable state is rebased onto its current activity.
        this.invalidateActiveAttempt();
        this.lastFailedAttempt = undefined;

        const restored = restoreNamingState(
            ctx.sessionManager.getBranch(),
            ctx.sessionManager.getSessionName(),
            "current",
            Date.now(),
        );
        this.namingState = restored.state;

        if (
            restored.storedStateIssue !== undefined &&
            !this.storedStateDiagnosticShown &&
            ctx.hasUI
        ) {
            this.storedStateDiagnosticShown = true;
            ctx.ui.notify(
                restored.storedStateIssue === "unsupportedVersion"
                    ? "Session naming state was written by an unsupported version and was ignored."
                    : "Invalid session naming state was ignored.",
                "warning",
            );
        }

        this.pi.appendEntry(AUTONAME_STATE_ENTRY_TYPE, this.namingState);
    }

    onModelSelect(): void {
        // A model change may make a previously unavailable picker model usable.
        this.namingBlockedReason = undefined;
    }

    startBackgroundNaming(ctx: NamingContext, checkpoint: NamingCheckpoint): void {
        const taskGeneration = this.sessionGeneration;
        const task = this.maybeNameSession(ctx, checkpoint);
        this.backgroundNamingTasks.add(task);
        void task
            .catch(() => {
                if (
                    taskGeneration === this.sessionGeneration &&
                    this.sessionAbortController?.signal.aborted === false &&
                    !this.pickerDiagnosticShown &&
                    ctx.hasUI
                ) {
                    this.pickerDiagnosticShown = true;
                    ctx.ui.notify("Session naming failed unexpectedly.", "warning");
                }
            })
            .finally(() => {
                this.backgroundNamingTasks.delete(task);
            });
    }

    async maybeNameSession(ctx: NamingContext, checkpoint: NamingCheckpoint): Promise<void> {
        if (
            this.settings === undefined ||
            this.namingState === undefined ||
            !this.settings.enabled ||
            this.activeAttempt !== undefined
        ) {
            return;
        }

        if (this.namingBlockedReason !== undefined) {
            return;
        }

        const pending = getPendingNamingPhase(this.settings, this.namingState);
        if (
            pending === undefined ||
            (checkpoint.type === "prompt" &&
                (pending.phase !== "initial" || this.settings.initialNaming.timing !== "prompt"))
        ) {
            return;
        }

        const nowMs = Date.now();
        if (pending.trigger === "minutes") {
            const { baseline, baselineAtMs } = this.namingState;
            if (
                !hasReachedTrigger(
                    "minutes",
                    pending.threshold,
                    baseline,
                    baseline,
                    baselineAtMs,
                    nowMs,
                )
            ) {
                return;
            }

            if (
                this.lastFailedAttempt !== undefined &&
                !hasReachedTrigger(
                    "minutes",
                    pending.threshold,
                    baseline,
                    this.lastFailedAttempt.metrics,
                    this.lastFailedAttempt.atMs,
                    nowMs,
                )
            ) {
                return;
            }
        }

        const measuredMetrics = measureSession(ctx.sessionManager.getBranch());
        const currentMetrics =
            checkpoint.type === "prompt"
                ? { ...measuredMetrics, messages: measuredMetrics.messages + 1 }
                : measuredMetrics;
        const request = getNamingRequest(this.settings, this.namingState, currentMetrics, nowMs);
        if (
            request === undefined ||
            this.sessionAbortController === undefined ||
            (checkpoint.type === "prompt" &&
                (request.phase !== "initial" || this.settings.initialNaming.timing !== "prompt"))
        ) {
            return;
        }

        // After a failed attempt, retry only when the trigger is reached again
        // relative to the failed attempt (fresh activity or elapsed minutes).
        // This bounds repeated paid picker requests after persistent failures.
        if (this.lastFailedAttempt !== undefined) {
            const threshold =
                request.phase === "initial"
                    ? this.settings.initialNaming.threshold
                    : this.settings.refreshNaming.threshold;
            if (
                !hasReachedTrigger(
                    request.trigger,
                    threshold,
                    currentMetrics,
                    this.lastFailedAttempt.metrics,
                    this.lastFailedAttempt.atMs,
                    nowMs,
                )
            ) {
                return;
            }
        }

        const sessionAbort = this.sessionAbortController;
        const attempt: ActiveNamingAttempt = {
            controller: new AbortController(),
            sessionGeneration: this.sessionGeneration,
            nameRevision: this.nameRevision,
            nameAtStart: this.pi.getSessionName(),
            leafIdAtStart: ctx.sessionManager.getLeafId(),
        };

        this.activeAttempt = attempt;

        try {
            const entries = ctx.sessionManager.buildContextEntries();
            const operationSignal = AbortSignal.any([
                sessionAbort.signal,
                attempt.controller.signal,
            ]);
            let repositoryContext = buildRepositoryContext(ctx.cwd);
            const visibleInitialPrompt =
                checkpoint.type === "prompt"
                    ? checkpoint.prompt
                    : buildConversationContext(entries, {
                          phase: "initial",
                          scope: "minimized",
                      }).replace(/^USER:\n/u, "");
            if (request.phase === "initial" && isOpaqueNamingPrompt(visibleInitialPrompt)) {
                try {
                    const gitStatus = await this.pi.exec(
                        "git",
                        ["status", "--short", "--branch", "--untracked-files=normal"],
                        { cwd: ctx.cwd, signal: operationSignal, timeout: 2_000 },
                    );
                    if (gitStatus.code === 0) {
                        repositoryContext = buildRepositoryContext(ctx.cwd, gitStatus.stdout);
                    }
                } catch {
                    // Workspace metadata is optional. Naming continues with the
                    // repository identity when git is absent, slow, or cancelled.
                }
            }

            if (
                this.activeAttempt !== attempt ||
                attempt.controller.signal.aborted ||
                sessionAbort.signal.aborted
            ) {
                return;
            }

            const outcome = await pickSessionName({
                settings: this.settings,
                phase: request.phase,
                entries,
                pendingPrompt: checkpoint.type === "prompt" ? checkpoint.prompt : undefined,
                ctx,
                signal: operationSignal,
                repositoryContext,
            });

            const branchStillContainsAttempt =
                attempt.leafIdAtStart === null ||
                ctx.sessionManager.getBranch().some((entry) => entry.id === attempt.leafIdAtStart);
            const attemptIsCurrent =
                this.activeAttempt === attempt &&
                attempt.sessionGeneration === this.sessionGeneration &&
                attempt.nameRevision === this.nameRevision &&
                attempt.nameAtStart === this.pi.getSessionName() &&
                branchStillContainsAttempt &&
                !attempt.controller.signal.aborted &&
                !sessionAbort.signal.aborted;
            if (!attemptIsCurrent) {
                return;
            }

            if ("diagnostic" in outcome && !this.pickerDiagnosticShown) {
                this.pickerDiagnosticShown = true;

                if (ctx.hasUI) {
                    ctx.ui.notify(outcome.diagnostic, "warning");
                } else {
                    console.error("AUTONAME DIAGNOSTIC:", outcome.diagnostic);
                }
            }

            if (outcome.type === "picked") {
                if (outcome.name !== this.pi.getSessionName()) {
                    this.pendingAutoName = outcome.name;

                    try {
                        this.pi.setSessionName(outcome.name);
                    } catch (cause: unknown) {
                        this.pendingAutoName = undefined;
                        throw cause;
                    }
                }

                this.namingState = markSessionNamingComplete(currentMetrics, Date.now());
                this.pi.appendEntry(AUTONAME_STATE_ENTRY_TYPE, this.namingState);
                this.lastFailedAttempt = undefined;
                return;
            }

            switch (outcome.type) {
                case "cancelled":
                    break;
                case "modelUnavailable":
                    // Deterministic within a session: settings and the model
                    // registry did not change. Suppress further attempts until
                    // a model or settings change (model_select or session_start).
                    this.namingBlockedReason = outcome.type;
                    this.lastFailedAttempt = undefined;
                    break;
                case "authenticationUnavailable":
                case "requestFailed":
                case "timeout":
                case "invalidOutput":
                    this.lastFailedAttempt = { metrics: currentMetrics, atMs: Date.now() };
                    break;
            }
        } finally {
            if (this.activeAttempt === attempt) {
                this.activeAttempt = undefined;
            }
        }
    }

    async shutdown(): Promise<void> {
        this.sessionAbortController?.abort();
        this.sessionAbortController = undefined;
        this.invalidateActiveAttempt();
        this.namingState = undefined;
        this.settings = undefined;
        this.sessionGeneration += 1;
        this.pendingAutoName = undefined;
        this.namingBlockedReason = undefined;
        this.lastFailedAttempt = undefined;
        await Promise.allSettled(this.backgroundNamingTasks);
        this.backgroundNamingTasks.clear();
    }

    private invalidateActiveAttempt(): void {
        this.activeAttempt?.controller.abort();
        this.activeAttempt = undefined;
    }
}

export default function extension(pi: NamingExtensionApi): void {
    const controller = new AutonameSessionController(pi);

    pi.on("session_start", (_event, ctx) => {
        controller.startSession(ctx);
    });

    pi.on("session_info_changed", (event, ctx) => {
        controller.onSessionInfoChanged(event.name, ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
        controller.onSessionTree(ctx);
    });

    pi.on("model_select", () => {
        controller.onModelSelect();
    });

    pi.on("before_agent_start", (event, ctx) => {
        if (event.messageType !== "user") {
            return;
        }

        const imageSummary =
            event.images === undefined || event.images.length === 0
                ? ""
                : `\n[${event.images.length} image${event.images.length === 1 ? "" : "s"} attached]`;

        controller.startBackgroundNaming(ctx, {
            type: "prompt",
            prompt: event.prompt + imageSummary,
        });
    });

    pi.on("agent_settled", async (_event, ctx) => {
        await controller.maybeNameSession(ctx, { type: "settled" });
    });

    pi.on("session_shutdown", async () => {
        await controller.shutdown();
    });
}
