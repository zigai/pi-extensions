import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CodexCoreConfig } from "../config/config.ts";
import { defaultCodexRuntime, type CodexRuntime } from "../runtime.ts";
import type {
    AgentEndCompactionMessage,
    AutoCompactionSessionState,
    ScheduleCodexAutoCompactionOptions,
} from "./types.ts";

export class CodexAutoCompactionScheduler {
    private readonly runtime: CodexRuntime;
    private readonly sessions = new Map<string, AutoCompactionSessionState>();

    constructor(runtime: CodexRuntime = defaultCodexRuntime) {
        this.runtime = runtime;
    }

    schedule(
        ctx: ExtensionContext,
        config: CodexCoreConfig,
        options: ScheduleCodexAutoCompactionOptions = {},
    ): boolean {
        if (!config.compaction.enabled || !config.compaction.auto) return false;

        const sessionId = ctx.sessionManager.getSessionId();
        const latestEntryId = ctx.sessionManager.getBranch().at(-1)?.id;
        const state = this.sessions.get(sessionId);
        if (latestAssistantWasInterrupted(options.completedMessages)) {
            state?.timer?.cancel();
            this.sessions.set(sessionId, {
                lastTriggeredEntryId: state?.lastTriggeredEntryId,
                blockedEntryId: latestEntryId,
                inFlight: state?.inFlight ?? false,
            });
            return false;
        }

        if (state?.blockedEntryId === latestEntryId) return false;
        if (state?.timer || state?.inFlight) return false;

        const timer = this.runtime.scheduler.set(0, () => {
            const latestState = this.sessions.get(sessionId);
            if (latestState?.timer === timer) {
                this.sessions.set(sessionId, { ...latestState, timer: undefined });
            }

            try {
                this.maybeTrigger(ctx, config);
            } catch {
                this.clearSession(sessionId);
            }
        });

        this.sessions.set(sessionId, {
            lastTriggeredEntryId: state?.lastTriggeredEntryId,
            blockedEntryId: state?.blockedEntryId,
            inFlight: state?.inFlight ?? false,
            timer,
        });

        return true;
    }

    cancelAll(): void {
        for (const state of this.sessions.values()) {
            if (state.timer) state.timer.cancel();
        }

        this.sessions.clear();
    }

    clearSession(sessionId: string): void {
        const state = this.sessions.get(sessionId);
        state?.timer?.cancel();
        this.sessions.delete(sessionId);
    }

    maybeTrigger(ctx: ExtensionContext, config: CodexCoreConfig): boolean {
        if (!config.compaction.enabled || !config.compaction.auto) return false;
        if (!ctx.isIdle()) return false;
        if (ctx.hasPendingMessages()) return false;

        const usage = ctx.getContextUsage();
        if (!usage) return false;

        const usagePercent = usage.percent;
        if (usagePercent === null || usagePercent < config.compaction.thresholdPercent) {
            return false;
        }

        const sessionId = ctx.sessionManager.getSessionId();
        const branch = ctx.sessionManager.getBranch();
        const latestEntry = branch.at(-1);
        if (latestEntry?.type === "compaction") return false;

        const latestEntryId = latestEntry?.id;
        const state = this.sessions.get(sessionId);
        if (state?.inFlight) return false;
        if (state?.blockedEntryId === latestEntryId) return false;
        if (state?.lastTriggeredEntryId === latestEntryId) return false;

        this.sessions.set(sessionId, {
            lastTriggeredEntryId: latestEntryId,
            blockedEntryId: state?.blockedEntryId,
            inFlight: true,
            timer: state?.timer,
        });

        try {
            ctx.compact({
                onComplete: () => this.finish(sessionId),
                onError: () => this.finish(sessionId),
            });

            return true;
        } catch {
            this.finish(sessionId);
            return false;
        }
    }

    private finish(sessionId: string): void {
        const state = this.sessions.get(sessionId);
        if (!state) return;

        this.sessions.set(sessionId, { ...state, inFlight: false });
    }
}

function latestAssistantWasInterrupted(
    messages: readonly AgentEndCompactionMessage[] | undefined,
): boolean {
    if (messages === undefined) return false;

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message?.role === "assistant") {
            return message.stopReason === "error" || message.stopReason === "aborted";
        }
    }

    return false;
}
