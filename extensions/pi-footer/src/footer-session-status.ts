import type {
    ExtensionAPI,
    ExtensionContext,
    SessionEntry,
    ToolInfo,
} from "@earendil-works/pi-coding-agent";

import type { ContextUsage, FooterContext, FooterRoute } from "./footer-model.ts";

export function getNativeMcpServerCount(
    tools: readonly Pick<ToolInfo, "sourceInfo" | "namespace" | "exposure">[],
): number | undefined {
    const servers = new Set<string>();
    for (const tool of tools) {
        if (tool.sourceInfo.path !== "builtin:mcp" || tool.exposure === "hidden") continue;
        if (tool.namespace !== undefined) servers.add(tool.namespace.name);
    }

    if (servers.size === 0) return undefined;
    return servers.size;
}

type FooterSessionManager = NonNullable<FooterContext["sessionManager"]>;

type FooterRouteRevision = {
    readonly manager: WeakRef<FooterSessionManager>;
    readonly sessionId: string;
    readonly leafId: string | null;
    readonly route: FooterRoute | undefined;
};

const footerRouteRevisions = new WeakMap<FooterContext, FooterRouteRevision>();

function copyFooterRoute(route: FooterRoute | undefined): FooterRoute | undefined {
    if (route === undefined) return undefined;

    return { ...route };
}

function projectFooterRoute(manager: FooterSessionManager): FooterRoute | undefined {
    const messages = manager.buildSessionProjection().messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role !== "assistant") continue;
        if (message.stopReason === "error" || message.stopReason === "aborted") continue;
        if (message.api === "pi-virtual") continue;
        return {
            provider: message.provider,
            id: message.model,
            thinkingLevel: message.thinkingLevel,
        };
    }

    return undefined;
}

export function getFooterRoute(ctx: FooterContext): FooterRoute | undefined {
    if (ctx.routedModel !== undefined) return ctx.routedModel;
    if (ctx.model?.api !== "pi-virtual" || ctx.sessionManager === undefined) return undefined;

    const manager = ctx.sessionManager;
    if (manager.getSessionId === undefined || manager.getLeafId === undefined)
        return projectFooterRoute(manager);

    // Canonical appends, context edits and branch navigation change this revision.
    // The context keys the footer lifetime; only route scalars survive a lookup.
    const sessionId = manager.getSessionId();
    const leafId = manager.getLeafId();
    const previous = footerRouteRevisions.get(ctx);
    if (
        previous?.manager.deref() === manager &&
        previous.sessionId === sessionId &&
        previous.leafId === leafId
    )
        return copyFooterRoute(previous.route);

    const route = projectFooterRoute(manager);
    footerRouteRevisions.set(ctx, {
        manager: new WeakRef(manager),
        sessionId,
        leafId,
        route,
    });

    return copyFooterRoute(route);
}

// Kimi Coding plans authenticate with an API key but bill as a flat subscription.
const SUBSCRIPTION_API_KEY_PROVIDERS = new Set(["kimi-coding"]);

function getEntryCost(entry: SessionEntry): number {
    if (entry.type === "usage") return entry.usage.cost.total;

    if (entry.type === "branch_summary" || entry.type === "compaction") {
        return entry.usage?.cost.total ?? 0;
    }

    if (entry.type !== "message") return 0;
    if (entry.message.role === "assistant") return entry.message.usage.cost.total;
    if (entry.message.role === "toolResult") return entry.message.usage?.cost.total ?? 0;
    return 0;
}

export function sumSessionCost(entries: readonly SessionEntry[]): number {
    let total = 0;
    for (const entry of entries) total += getEntryCost(entry);

    return total;
}

export function isApiKeyBilled<Model extends { provider: string }>(
    context: {
        model: Model | undefined;

        modelRegistry: {
            find(provider: string, id: string): Model | undefined;
            isUsingOAuth(model: Model): boolean;
        };
    },
    route: FooterRoute | undefined,
): boolean {
    let model = context.model;
    if (route !== undefined) model = context.modelRegistry.find(route.provider, route.id) ?? model;
    if (model === undefined) return false;
    if (SUBSCRIPTION_API_KEY_PROVIDERS.has(model.provider)) return false;

    return !context.modelRegistry.isUsingOAuth(model);
}

// Every session append moves the leaf, so session and leaf identify the entry set.
function getSessionRevisionKey(sessionManager: ExtensionContext["sessionManager"]): string {
    return `${sessionManager.getSessionId()}\0${sessionManager.getLeafId() ?? ""}`;
}

function createContextUsageReader(ctx: ExtensionContext): () => ContextUsage {
    let cached: { key: string; model: ExtensionContext["model"]; usage: ContextUsage } | undefined;
    return () => {
        const key = getSessionRevisionKey(ctx.sessionManager);
        const model = ctx.model;
        if (cached?.key === key && cached.model === model) return cached.usage;

        const usage = ctx.getContextUsage();
        cached = { key, model, usage };
        return usage;
    };
}

function createSessionCostReader(sessionManager: ExtensionContext["sessionManager"]): () => number {
    let cachedKey: string | undefined;
    let cachedCost = 0;

    return () => {
        const key = getSessionRevisionKey(sessionManager);
        if (key !== cachedKey) {
            cachedCost = sumSessionCost(sessionManager.getEntries());
            cachedKey = key;
        }

        return cachedCost;
    };
}

export function createLiveFooterContext(
    ctx: ExtensionContext,
    pi: Pick<ExtensionAPI, "getAllTools">,
): FooterContext & Pick<ExtensionContext, "ui"> {
    const readSessionCost = createSessionCostReader(ctx.sessionManager);
    const readContextUsage = createContextUsageReader(ctx);
    const liveContext: FooterContext & Pick<ExtensionContext, "ui"> = {
        get cwd() {
            return ctx.cwd;
        },
        get model() {
            return ctx.model;
        },
        modelRegistry: ctx.modelRegistry,
        sessionManager: ctx.sessionManager,
        ui: ctx.ui,
        getContextUsage: readContextUsage,
        getMcpServerCount: () => getNativeMcpServerCount(pi.getAllTools()),
        getApiSessionCost() {
            if (!isApiKeyBilled(ctx, getFooterRoute(liveContext))) return undefined;
            return readSessionCost();
        },
    };

    return liveContext;
}
