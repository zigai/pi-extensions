import type {
    ExtensionAPI,
    ExtensionContext,
    MessageStartEvent,
    MessageUpdateEvent,
    MessageEndEvent,
    ExtensionEvent,
} from "@earendil-works/pi-coding-agent";
import {
    activateChromeItem,
    isShortcutId,
    type ChromeItemTriggerSource,
    type PopoverAnchor,
} from "@zigai/pi-tui-mouse";

import {
    getActiveLoaderSegmentAnchor,
    installLoaderPatch,
    setStatusBarActiveSegmentInteraction,
    setStatusBarRunTimer,
} from "./loader-patch.ts";
import { setRightMessagesConfig } from "./right-message.ts";
import {
    DEFAULT_RIGHT_MESSAGES_CONFIG,
    DEFAULT_SPINNER_INTERVAL_MS,
    loadStatusBarSettings,
    type LoadedStatusBarConfig,
    type StatusBarShortcutSettings,
} from "./settings.ts";
import {
    getStatusBarSegmentAction,
    getStatusBarSnapshot,
    setStatusBarBaseConfig,
    subscribeStatusBarUpdates,
} from "./status-bar-api.ts";
import { isProviderOutputEvent, TurnTokenThroughputTracker } from "./token-throughput.ts";
import {
    clearWorkedForWidget,
    formatDuration,
    getWorkedForSegmentAnchor,
    getWorkedForStateFromBranch,
    resetWorkedForWidgetCache,
    setWorkedForWidget,
    WORKED_FOR_STATE_ENTRY,
    type WorkedForState,
    type WorkedForWidgetContext,
} from "./worked-for-widget.ts";

type StatusBarContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "isIdle" | "hasUI"> &
    WorkedForWidgetContext & {
        readonly sessionManager: Parameters<
            typeof getWorkedForStateFromBranch
        >[0]["sessionManager"];

        readonly ui: WorkedForWidgetContext["ui"] &
            Pick<ExtensionContext["ui"], "notify" | "setWorkingIndicator">;
    };

type StatusBarMessage = Pick<MessageStartEvent["message"], "role">;

type StatusBarEndMessage =
    | (Pick<Extract<MessageEndEvent["message"], { role: "assistant" }>, "role"> & {
          readonly stopReason?: string;

          readonly usage: Pick<
              Extract<MessageEndEvent["message"], { role: "assistant" }>["usage"],
              "output" | "reasoning"
          >;
      })
    | { readonly role: Exclude<StatusBarMessage["role"], "assistant"> };

const reportedConfigErrors = new Set<string>();

function reportConfigErrors(ctx: StatusBarContext, loaded: LoadedStatusBarConfig): void {
    for (const error of loaded.errors) {
        if (reportedConfigErrors.has(error)) continue;
        reportedConfigErrors.add(error);
        ctx.ui.notify(`[pi-status-bar] ${error}`, "error");
    }
}

export function registerStatusBarSegmentShortcuts(
    pi: Pick<ExtensionAPI, "registerShortcut">,
    shortcuts: StatusBarShortcutSettings,
    onTrigger: (segmentId: string, ctx: ExtensionContext) => void,
): void {
    for (const [segmentId, key] of Object.entries(shortcuts)) {
        if (key === null || !isShortcutId(key)) continue;

        const description =
            getStatusBarSegmentAction(segmentId)?.description ??
            `Open status-bar segment ${segmentId}`;

        pi.registerShortcut(key, {
            description,
            handler(ctx) {
                onTrigger(segmentId, ctx);
            },
        });
    }
}

export function createStatusBarLifecycle(
    appendState: (state: WorkedForState) => void,
    onActivateSegment?: (
        segmentId: string,
        source: ChromeItemTriggerSource,
        anchor: PopoverAnchor,
        ctx: StatusBarContext,
    ) => void,
) {
    const deactivateLoaderPatch = installLoaderPatch();
    let runStartedAt: number | undefined;
    const throughput = new TurnTokenThroughputTracker();
    let idleWidgetContext: StatusBarContext | undefined;
    let idleWorkedForText: string | undefined;
    let idleTokensPerSecond: number | undefined;
    let agentRunning = false;
    let spinnerIntervalMs: number | undefined;
    let interactiveMouseEnabled = true;

    function getWidgetInteraction(ctx: StatusBarContext) {
        return {
            interactiveMouse: interactiveMouseEnabled && onActivateSegment !== undefined,
            onSegmentClick(segmentId: string, anchor: PopoverAnchor) {
                onActivateSegment?.(segmentId, "click", anchor, ctx);
            },
        };
    }

    function applyStatusBarResolvedConfig(ctx: StatusBarContext): void {
        const loaded = loadStatusBarSettings(ctx.cwd, ctx.isProjectTrusted());
        interactiveMouseEnabled = loaded.config.interactiveMouse;
        setStatusBarBaseConfig(loaded.config.statusBar);
        setRightMessagesConfig(loaded.config.rightMessages);
        setStatusBarActiveSegmentInteraction(
            interactiveMouseEnabled && onActivateSegment !== undefined,
            (segmentId, anchor) => {
                onActivateSegment?.(segmentId, "click", anchor, ctx);
            },
        );

        reportConfigErrors(ctx, loaded);
    }

    function applyWorkingIndicator(ctx: StatusBarContext): void {
        if (!ctx.hasUI) return;

        const intervalMs =
            getStatusBarSnapshot().active.spinnerIntervalMs ?? DEFAULT_SPINNER_INTERVAL_MS;
        if (spinnerIntervalMs === intervalMs) return;

        ctx.ui.setWorkingIndicator({ intervalMs });
        spinnerIntervalMs = intervalMs;
    }

    function restoreWorkedForState(ctx: StatusBarContext): void {
        const state = getWorkedForStateFromBranch(ctx);
        if (state === undefined) {
            idleWorkedForText = undefined;
            idleTokensPerSecond = undefined;
            return;
        }

        idleWorkedForText = formatDuration(state.durationMs);
        idleTokensPerSecond = state.tokensPerSecond;
    }

    const unsubscribeStatusBarUpdates = subscribeStatusBarUpdates(() => {
        if (idleWidgetContext === undefined) return;

        applyWorkingIndicator(idleWidgetContext);

        if (agentRunning) return;

        setWorkedForWidget(
            idleWidgetContext,
            idleWorkedForText,
            idleTokensPerSecond,
            getWidgetInteraction(idleWidgetContext),
        );
    });

    async function session_start(_event: Pick<ExtensionEvent, "type">, ctx: StatusBarContext) {
        idleWidgetContext = undefined;
        spinnerIntervalMs = undefined;
        applyStatusBarResolvedConfig(ctx);
        applyWorkingIndicator(ctx);
        runStartedAt = undefined;
        setStatusBarRunTimer(undefined);
        throughput.reset();
        agentRunning = false;
        idleWidgetContext = ctx;
        resetWorkedForWidgetCache();
        restoreWorkedForState(ctx);
        setWorkedForWidget(ctx, idleWorkedForText, idleTokensPerSecond, getWidgetInteraction(ctx));
    }

    async function session_tree(_event: Pick<ExtensionEvent, "type">, ctx: StatusBarContext) {
        if (agentRunning) return;

        idleWidgetContext = ctx;
        restoreWorkedForState(ctx);
        setWorkedForWidget(ctx, idleWorkedForText, idleTokensPerSecond, getWidgetInteraction(ctx));
    }

    async function agent_start(_event: Pick<ExtensionEvent, "type">, ctx: StatusBarContext) {
        if (runStartedAt === undefined) {
            runStartedAt = performance.now();
            setStatusBarRunTimer(Date.now());
            throughput.reset();
            idleWorkedForText = undefined;
            idleTokensPerSecond = undefined;
        }

        agentRunning = true;
        idleWidgetContext = ctx;
        clearWorkedForWidget(ctx);
    }

    async function message_start(event: { readonly message: StatusBarMessage }) {
        if (event.message.role === "user") {
            throughput.reset();
            return;
        }

        if (event.message.role === "assistant") {
            throughput.startStep(performance.now());
        }
    }

    async function message_update(event: {
        readonly message: StatusBarMessage;
        readonly assistantMessageEvent: Pick<MessageUpdateEvent["assistantMessageEvent"], "type">;
    }) {
        if (event.message.role !== "assistant") return;
        if (!isProviderOutputEvent(event.assistantMessageEvent.type)) return;

        throughput.markOutput(performance.now());
    }

    async function message_end(event: { readonly message: StatusBarEndMessage }) {
        if (event.message.role !== "assistant") return;

        throughput.finishStep(performance.now(), event.message.usage, event.message.stopReason);
    }

    async function agent_settled(_event: Pick<ExtensionEvent, "type">, ctx: StatusBarContext) {
        if (runStartedAt === undefined || !ctx.isIdle()) return;

        const duration = Math.max(0, performance.now() - runStartedAt);
        const throughputResult = throughput.result();
        let tokensPerSecond: number | undefined;
        if (throughputResult.status === "available") {
            tokensPerSecond = throughputResult.measurement.tokensPerSecond;
        }

        runStartedAt = undefined;
        setStatusBarRunTimer(undefined);
        agentRunning = false;
        idleWidgetContext = ctx;
        idleWorkedForText = formatDuration(duration);
        idleTokensPerSecond = tokensPerSecond;

        const workedForState: WorkedForState = { durationMs: duration, tokensPerSecond };
        appendState(workedForState);
        setWorkedForWidget(ctx, idleWorkedForText, idleTokensPerSecond, getWidgetInteraction(ctx));
    }

    async function session_shutdown(_event: Pick<ExtensionEvent, "type">, ctx: StatusBarContext) {
        if (spinnerIntervalMs !== undefined) ctx.ui.setWorkingIndicator();
        spinnerIntervalMs = undefined;
        idleWidgetContext = undefined;
        runStartedAt = undefined;
        setStatusBarRunTimer(undefined);
        setStatusBarActiveSegmentInteraction(false, undefined);
        throughput.reset();
        agentRunning = false;
        idleWorkedForText = undefined;
        idleTokensPerSecond = undefined;
        setRightMessagesConfig(DEFAULT_RIGHT_MESSAGES_CONFIG);
        clearWorkedForWidget(ctx);
        unsubscribeStatusBarUpdates();
        deactivateLoaderPatch();
    }

    function getSegmentAnchor(segmentId: string): PopoverAnchor {
        const activeAnchor = getActiveLoaderSegmentAnchor(segmentId);
        if (activeAnchor !== undefined) return activeAnchor;

        if (idleWidgetContext !== undefined) {
            const idleAnchor = getWorkedForSegmentAnchor(idleWidgetContext, segmentId);
            if (idleAnchor !== undefined) return idleAnchor;
        }

        return { col: 1, row: 20 };
    }

    return {
        session_start,
        session_tree,
        agent_start,
        message_start,
        message_update,
        message_end,
        agent_settled,
        session_shutdown,
        getSegmentAnchor,
    };
}

export default function statusBarExtension(
    pi: Pick<ExtensionAPI, "on" | "appendEntry"> & Partial<Pick<ExtensionAPI, "registerShortcut">>,
): void {
    let activeExtensionContext: ExtensionContext | undefined;
    let overlayOpen = false;

    const triggerSegment = async (
        segmentId: string,
        source: ChromeItemTriggerSource,
        anchor: PopoverAnchor,
        ctx: ExtensionContext,
    ): Promise<void> => {
        if (overlayOpen || !ctx.hasUI) return;

        const action = getStatusBarSegmentAction(segmentId);
        if (action === undefined) return;

        overlayOpen = true;

        try {
            await activateChromeItem(action, { source, anchor, ctx });
        } finally {
            overlayOpen = false;
        }
    };

    const handlers = createStatusBarLifecycle(
        (state) => pi.appendEntry(WORKED_FOR_STATE_ENTRY, state),
        (segmentId, source, anchor) => {
            if (activeExtensionContext === undefined) return;

            void triggerSegment(segmentId, source, anchor, activeExtensionContext);
        },
    );

    const initialShortcuts = loadStatusBarSettings(process.cwd(), false).config.shortcuts;

    if (pi.registerShortcut !== undefined) {
        const registerShortcut = pi.registerShortcut.bind(pi);

        registerStatusBarSegmentShortcuts(
            { registerShortcut },
            initialShortcuts,
            (segmentId, ctx) => {
                const anchor = handlers.getSegmentAnchor(segmentId);
                void triggerSegment(segmentId, "shortcut", anchor, ctx);
            },
        );
    }

    pi.on("session_start", async (event, ctx) => {
        activeExtensionContext = ctx;
        await handlers.session_start(event, ctx);
    });

    pi.on("session_tree", async (event, ctx) => {
        activeExtensionContext = ctx;
        await handlers.session_tree(event, ctx);
    });

    pi.on("agent_start", async (event, ctx) => {
        activeExtensionContext = ctx;
        await handlers.agent_start(event, ctx);
    });
    pi.on("message_start", handlers.message_start);
    pi.on("message_update", handlers.message_update);
    pi.on("message_end", handlers.message_end);
    pi.on("agent_settled", async (event, ctx) => {
        activeExtensionContext = ctx;
        await handlers.agent_settled(event, ctx);
    });

    pi.on("session_shutdown", async (event, ctx) => {
        activeExtensionContext = undefined;
        await handlers.session_shutdown(event, ctx);
    });
}
