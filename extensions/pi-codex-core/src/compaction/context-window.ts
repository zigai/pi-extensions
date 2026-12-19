// Pi exposes no per-model effective-window percentage, so keep Codex's default headroom.
const USABLE_CONTEXT_PERCENT = 95;

export function usableContextWindow(contextWindow: number | null | undefined): number | undefined {
    if (
        contextWindow === null ||
        contextWindow === undefined ||
        !Number.isFinite(contextWindow) ||
        contextWindow <= 0
    )
        return undefined;

    return Math.floor((contextWindow * USABLE_CONTEXT_PERCENT) / 100);
}
