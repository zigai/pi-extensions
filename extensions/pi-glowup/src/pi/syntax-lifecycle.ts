import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type GlowupConfig } from "../config/normalize.ts";
import { DebugFileLogger, type DebugLogFields } from "../diagnostics/logger.ts";
import {
    clearSyntaxHighlightCache,
    configureSyntaxInitialization,
    onSyntaxHighlightComplete,
    refreshSyntaxHighlighting,
    type SyntaxInitializationOptions,
} from "../rendering/syntax/highlighter.ts";
import {
    createSyntaxHighlightStore,
    type SyntaxHighlightStore,
} from "../rendering/syntax/highlight-store.ts";
import { getGlowupSyntaxCacheDirectory } from "../config/load.ts";
import type { ToolRowRegistry } from "./session.ts";

const SYNTAX_WARMUP_DELAY_MS = 5_000;

type SyntaxHighlightingLifecycleOptions = {
    readonly config: GlowupConfig;
    readonly cwd: string | undefined;
    readonly reportWarning: (message: string) => void;
};

function syntaxInitializationOptions(
    options: SyntaxHighlightingLifecycleOptions,
    highlightStore: SyntaxHighlightStore,
): SyntaxInitializationOptions {
    const projectLanguageDetection =
        options.cwd === undefined
            ? { enabled: options.config.syntax.projectLanguageDetection.enabled }
            : {
                  enabled: options.config.syntax.projectLanguageDetection.enabled,
                  cwd: options.cwd,
              };

    return {
        preloadLanguages: options.config.syntax.preloadLanguages,
        projectLanguageDetection,
        reportWarning: options.reportWarning,
        highlightStore,
    };
}

async function loadSyntaxHighlighting(
    initialization: SyntaxInitializationOptions,
    reportWarning: (message: string) => void,
): Promise<void> {
    try {
        await refreshSyntaxHighlighting(process.env, initialization);
    } catch (cause: unknown) {
        reportWarning(`[pi-glowup] Syntax preload failed: ${errorMessage(cause)}`);
    }
}

function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
}

export function createSyntaxLifecycle(options: {
    readonly generation: () => number;
    readonly debugLogger: DebugFileLogger;
    readonly diagnosticSnapshot: () => DebugLogFields;
    readonly reportWarning: (message: string) => void;
    readonly toolRows: ToolRowRegistry;
}) {
    const { debugLogger, diagnosticSnapshot, reportWarning, generation, toolRows } = options;
    const pendingSyntaxTasks = new Set<Promise<void>>();
    const highlightStore = createSyntaxHighlightStore(
        getGlowupSyntaxCacheDirectory(),
        reportWarning,
    );
    let pendingSyntaxStart:
        | {
              readonly generation: number;
              readonly initialization: SyntaxInitializationOptions;
              readonly reportWarning: (message: string) => void;
              readonly context: ExtensionContext;
          }
        | undefined;
    let syntaxTimer: NodeJS.Timeout | undefined;
    let stopCompletionNotifications: (() => void) | undefined;

    const startPendingSyntaxHighlighting = (): void => {
        const pending = pendingSyntaxStart;
        if (pending === undefined) return;

        pendingSyntaxStart = undefined;

        if (syntaxTimer !== undefined) {
            clearTimeout(syntaxTimer);
            syntaxTimer = undefined;
        }

        const syntaxTask = loadSyntaxHighlighting(pending.initialization, pending.reportWarning);
        pendingSyntaxTasks.add(syntaxTask);
        void syntaxTask
            .then(() => {
                if (generation() !== pending.generation) return;

                toolRows.refresh(pending.context);
                debugLogger.record("session_start", () => ({
                    phase: "after_syntax",
                    ...diagnosticSnapshot(),
                }));
            })
            .catch((cause: unknown) => {
                if (generation() !== pending.generation) return;

                reportWarning(`[pi-glowup] Syntax refresh failed: ${errorMessage(cause)}`);
            })
            .finally(() => {
                pendingSyntaxTasks.delete(syntaxTask);
            });
    };

    const scheduleSyntaxHighlighting = (
        options: SyntaxHighlightingLifecycleOptions,
        context: ExtensionContext,
    ): void => {
        if (syntaxTimer !== undefined) clearTimeout(syntaxTimer);
        stopCompletionNotifications?.();

        const currentGeneration = generation();

        stopCompletionNotifications = onSyntaxHighlightComplete(() => {
            if (generation() === currentGeneration) toolRows.requestRender(context);
        });

        // Renders may start highlighting before the warm-up refresh. Matching inputs let
        // that refresh keep the highlighter and its stored results.
        const initialization = syntaxInitializationOptions(options, highlightStore);
        configureSyntaxInitialization(process.env, initialization);

        pendingSyntaxStart = {
            generation: generation(),
            initialization,
            reportWarning: options.reportWarning,
            context,
        };
        syntaxTimer = setTimeout(startPendingSyntaxHighlighting, SYNTAX_WARMUP_DELAY_MS);
        syntaxTimer.unref();
    };

    function cancel(): void {
        stopCompletionNotifications?.();
        stopCompletionNotifications = undefined;
        clearSyntaxHighlightCache();
        pendingSyntaxStart = undefined;

        if (syntaxTimer !== undefined) {
            clearTimeout(syntaxTimer);
            syntaxTimer = undefined;
        }
    }

    async function settle(): Promise<void> {
        while (pendingSyntaxTasks.size > 0) await Promise.allSettled([...pendingSyntaxTasks]);
    }

    return { startPendingSyntaxHighlighting, scheduleSyntaxHighlighting, cancel, settle };
}
