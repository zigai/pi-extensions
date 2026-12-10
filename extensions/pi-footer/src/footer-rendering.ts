import { thinkingDisplay } from "./thinking-display.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { getFooterSlotSnapshots, subscribeFooterSlotUpdates } from "./footer-slot-api.ts";
import { getFooterRoute } from "./footer-session-status.ts";
import {
    createGitAheadBehindTracker,
    formatGitAheadBehind,
    type GitAheadBehindSource,
} from "./git-ahead-behind.ts";
import { DEFAULT_FOOTER_CONFIG, type FooterConfig } from "./settings.ts";
import type {
    ContextUsage,
    FooterContext,
    FooterData,
    FooterItem,
    FooterLayout,
    FooterSlotId,
    FooterSlotSnapshot,
    FooterSide,
    FooterVariant,
} from "./footer-model.ts";

const ACTIVE_FOOTER_VARIANT = "plain" as const;
const BRANCH_ICON = "";

export type PlainFooterTheme = {
    fg(role: "muted" | "dim", text: string): string;
};

function sanitizeStatusText(text: string): string {
    return text
        .replace(/[\r\n\t]/g, " ")
        .replace(/ +/g, " ")
        .trim();
}

function formatTokens(count: number): string {
    if (count < 1000) return count.toString();
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;

    const thousands = Math.round(count / 1000);
    if (thousands < 1000) return `${thousands}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

function collapseHome(path: string): string {
    const home = process.env.HOME ?? process.env.USERPROFILE;
    if (home !== undefined && home.length > 0 && path.startsWith(home)) {
        return `~${path.slice(home.length)}`;
    }

    return path;
}

function renderBlockItem(item: FooterItem): string {
    return ` ${item.text} `;
}

function renderThemeText(
    text: string,
    role: "muted" | "dim",
    theme: PlainFooterTheme | undefined,
): string {
    if (theme === undefined) return text;
    return theme.fg(role, text);
}

function renderPlainItem(item: FooterItem, theme: PlainFooterTheme | undefined): string {
    return renderThemeText(item.text, "muted", theme);
}

function getFallbackProviderDisplayName(provider: string): string {
    switch (provider) {
        case "github-copilot":
            return "copilot";
        default:
            return provider;
    }
}

function getProviderDisplayName(ctx: FooterContext, provider: string): string {
    const snapshotDisplayName = ctx.model?.providerDisplayName;
    if (snapshotDisplayName !== undefined && snapshotDisplayName.length > 0) {
        return snapshotDisplayName;
    }

    try {
        const registryDisplayName = ctx.modelRegistry?.getProviderDisplayName(provider);
        if (registryDisplayName !== undefined && registryDisplayName.length > 0) {
            return registryDisplayName;
        }
    } catch {
        return getFallbackProviderDisplayName(provider);
    }

    return getFallbackProviderDisplayName(provider);
}

function getContextText(usage: ContextUsage, fallbackWindow?: number): string {
    const contextWindow = usage?.contextWindow ?? fallbackWindow ?? 0;
    const contextPercent = usage?.percent;
    if (contextPercent === null || contextPercent === undefined) {
        return `?/${formatTokens(contextWindow)}`;
    }

    return `${contextPercent.toFixed(1)}%/${formatTokens(contextWindow)}`;
}

function getMcpText(ctx: FooterContext, footerData: FooterData): string | null {
    const statuses = Array.from(footerData.getExtensionStatuses().values())
        .map(sanitizeStatusText)
        .filter((status) => status.length > 0);

    const mcpStatus = statuses.find((status) => /^MCP:/i.test(status));
    if (mcpStatus !== undefined && mcpStatus.length > 0) return mcpStatus;

    const serverCount = ctx.getMcpServerCount?.() ?? ctx.mcpServers?.length;
    if (serverCount !== undefined) {
        return `MCP: ${serverCount} servers`;
    }

    return null;
}

function getSeparator(
    variant: FooterVariant,
    config: FooterConfig,
    theme: PlainFooterTheme | undefined,
): string {
    if (variant === "blocks") return "";

    return renderThemeText(` ${config.separator} `, "dim", theme);
}

function renderItem(
    item: FooterItem,
    variant: FooterVariant,
    theme: PlainFooterTheme | undefined,
): string {
    if (variant === "blocks") {
        return renderBlockItem(item);
    }

    return renderPlainItem(item, theme);
}

function joinRenderedItems(
    rendered: string[],
    variant: FooterVariant,
    config: FooterConfig,
    theme: PlainFooterTheme | undefined,
): string {
    return rendered.join(getSeparator(variant, config, theme));
}

function buildSideVariants(
    itemsByKey: ReadonlyMap<FooterSlotId, FooterItem>,
    keys: readonly FooterSlotId[],
    variant: FooterVariant,
    side: FooterSide,
    config: FooterConfig,
    theme: PlainFooterTheme | undefined,
): string[] {
    const renderedItems: string[] = [];
    for (const key of keys) {
        const item = itemsByKey.get(key);
        if (item !== undefined) renderedItems.push(renderItem(item, variant, theme));
    }

    if (renderedItems.length === 0) {
        return [""];
    }

    const variants: string[] = [];
    const seen = new Set<string>();

    if (side === "left") {
        for (let count = renderedItems.length; count >= 1; count--) {
            const rendered = joinRenderedItems(
                renderedItems.slice(0, count),
                variant,
                config,
                theme,
            );
            if (!seen.has(rendered)) {
                seen.add(rendered);
                variants.push(rendered);
            }
        }
    } else {
        for (let start = 0; start < renderedItems.length; start++) {
            const rendered = joinRenderedItems(renderedItems.slice(start), variant, config, theme);
            if (!seen.has(rendered)) {
                seen.add(rendered);
                variants.push(rendered);
            }
        }

        variants.push("");
    }

    return variants;
}

function renderPadding(
    width: number,
    variant: FooterVariant,
    theme: PlainFooterTheme | undefined,
): string {
    if (width <= 0) return "";

    const padding = " ".repeat(width);
    if (variant === "plain") {
        return renderThemeText(padding, "muted", theme);
    }

    return padding;
}

function getModelLabel(ctx: FooterContext): string {
    let modelLabel = ctx.model?.name ?? ctx.model?.id ?? "no-model";
    const route = getFooterRoute(ctx);
    if (route !== undefined) {
        modelLabel += ` → ${route.id}`;
        if (route.thinkingLevel !== undefined) modelLabel += ` • ${route.thinkingLevel}`;
    }

    return modelLabel;
}

function getBranchText(
    footerData: FooterData,
    gitAheadBehindSource: GitAheadBehindSource | undefined,
): string | undefined {
    const branch = footerData.getGitBranch();
    if (branch === null || branch.length === 0) return undefined;

    const gitAheadBehind = gitAheadBehindSource?.getGitAheadBehind();
    let branchText = `${BRANCH_ICON} ${branch}`;
    if (gitAheadBehind !== undefined) {
        branchText += ` ${formatGitAheadBehind(gitAheadBehind)}`;
    }

    return branchText;
}

function getCostText(ctx: FooterContext): string | undefined {
    const apiSessionCost = ctx.getApiSessionCost?.();
    if (apiSessionCost === undefined || apiSessionCost <= 0) return undefined;

    return `$${apiSessionCost.toFixed(2)}`;
}

function getBuiltinSlotText(
    slotId: FooterSlotId,
    ctx: FooterContext,
    footerData: FooterData,
    thinkingLevel: string,
    thinkingStyle: FooterConfig["thinkingStyle"],
    gitAheadBehindSource: GitAheadBehindSource | undefined,
): string | undefined {
    switch (slotId) {
        case "path":
            return collapseHome(ctx.cwd);
        case "provider":
            return getProviderDisplayName(ctx, ctx.model?.provider ?? "no-provider");
        case "model":
            return getModelLabel(ctx);
        case "thinking":
            if (thinkingStyle === "squares") return thinkingDisplay(thinkingLevel);
            return thinkingLevel;
        case "context":
            return getContextText(ctx.getContextUsage(), ctx.model?.contextWindow);
        case "branch":
            return getBranchText(footerData, gitAheadBehindSource);
        case "cost":
            return getCostText(ctx);
        case "mcp": {
            const mcpText = getMcpText(ctx, footerData);
            if (mcpText === null || mcpText.length === 0) return undefined;
            return mcpText;
        }
        default:
            return undefined;
    }
}

function buildFooterItems(
    ctx: FooterContext,
    footerData: FooterData,
    slotIds: Iterable<FooterSlotId>,
    thinkingLevel: string,
    thinkingStyle: FooterConfig["thinkingStyle"],
    customSlots: readonly FooterSlotSnapshot[],
    gitAheadBehindSource: GitAheadBehindSource | undefined,
): Map<FooterSlotId, FooterItem> {
    const items = new Map<FooterSlotId, FooterItem>();
    for (const slotId of slotIds) {
        const text = getBuiltinSlotText(
            slotId,
            ctx,
            footerData,
            thinkingLevel,
            thinkingStyle,
            gitAheadBehindSource,
        );
        if (text !== undefined) items.set(slotId, { key: slotId, text });
    }

    for (const slot of customSlots) {
        items.set(slot.id, {
            key: slot.id,
            text: slot.text,
        });
    }

    return items;
}

function resolveFooterLayout(
    configLayout: FooterLayout,
    customSlots: readonly FooterSlotSnapshot[],
): Pick<FooterLayout, "left" | "right"> {
    const hiddenIds = new Set(configLayout.hidden);
    const left: FooterSlotId[] = [];
    const right: FooterSlotId[] = [];

    for (const slotId of configLayout.left) {
        if (!hiddenIds.has(slotId)) {
            left.push(slotId);
        }
    }

    for (const slotId of configLayout.right) {
        if (!hiddenIds.has(slotId)) {
            right.push(slotId);
        }
    }

    const configuredIds = new Set<FooterSlotId>([...hiddenIds, ...left, ...right]);
    for (const slot of customSlots) {
        if (slot.defaultSide === undefined) continue;
        if (configuredIds.has(slot.id)) continue;

        if (slot.defaultSide === "left") {
            left.push(slot.id);
        } else {
            right.push(slot.id);
        }

        configuredIds.add(slot.id);
    }

    return { left, right };
}

export function createFooterComponent(
    ctx: FooterContext,
    footerData: FooterData,
    getThinkingLevel: () => string,
    requestRender: () => void,
    config: FooterConfig = DEFAULT_FOOTER_CONFIG,
    theme?: PlainFooterTheme,
    gitAheadBehindSource?: GitAheadBehindSource,
) {
    let activeGitAheadBehindSource: GitAheadBehindSource | undefined;
    if (config.showGitAheadBehind) {
        activeGitAheadBehindSource = gitAheadBehindSource;
        activeGitAheadBehindSource ??= createGitAheadBehindTracker(ctx.cwd, requestRender);
    }

    const unsubscribeBranchChange = footerData.onBranchChange(() => {
        activeGitAheadBehindSource?.refresh();
        requestRender();
    });
    const unsubscribeSlotUpdates = subscribeFooterSlotUpdates(() => requestRender());

    return {
        dispose() {
            unsubscribeBranchChange();
            unsubscribeSlotUpdates();
            activeGitAheadBehindSource?.dispose();
        },
        invalidate() {},
        render(width: number): string[] {
            // Keep spare terminal cells unused as a guard against ambiguous-width
            // glyphs (notably Nerd Font icons like the branch icon). A footer line
            // that reaches the exact terminal width can soft-wrap into an apparent
            // blank line and make the bottom chrome jump during heavy tool output.
            const renderWidth = Math.max(0, width - 2);
            if (renderWidth === 0) return [""];

            const variant: FooterVariant = ACTIVE_FOOTER_VARIANT;
            const customSlots = getFooterSlotSnapshots();
            const layout = resolveFooterLayout(config.layout, customSlots);
            const itemsByKey = buildFooterItems(
                ctx,
                footerData,
                new Set([...layout.left, ...layout.right]),
                getThinkingLevel(),
                config.thinkingStyle,
                customSlots,
                activeGitAheadBehindSource,
            );
            const leftVariants = buildSideVariants(
                itemsByKey,
                layout.left,
                variant,
                "left",
                config,
                theme,
            );
            const rightVariants = buildSideVariants(
                itemsByKey,
                layout.right,
                variant,
                "right",
                config,
                theme,
            );

            const measuredRightVariants = rightVariants.map((text) => ({
                text,
                width: visibleWidth(text),
            }));
            const edgePaddingWidth = 2;
            for (const left of leftVariants) {
                const leftWidth = visibleWidth(left);
                for (const { text: right, width: rightWidth } of measuredRightVariants) {
                    let minimumInnerGap = 0;
                    if (right.length > 0) {
                        minimumInnerGap = 1;
                    }

                    const requiredWidth =
                        edgePaddingWidth + leftWidth + minimumInnerGap + rightWidth;

                    if (requiredWidth > renderWidth) {
                        continue;
                    }

                    const paddingWidth = Math.max(
                        minimumInnerGap,
                        renderWidth - edgePaddingWidth - leftWidth - rightWidth,
                    );
                    const padding = renderPadding(paddingWidth, variant, theme);
                    if (right.length > 0) {
                        return [truncateToWidth(` ${left}${padding}${right} `, renderWidth, "")];
                    }

                    return [truncateToWidth(` ${left}${padding} `, renderWidth, "")];
                }
            }

            const fallbackRight = rightVariants.find((value) => value.length > 0) ?? "";
            if (fallbackRight.length > 0) {
                return [truncateToWidth(fallbackRight, renderWidth, "")];
            }

            const fallbackLeft = leftVariants.find((value) => value.length > 0) ?? "";
            return [truncateToWidth(fallbackLeft, renderWidth, "")];
        },
    };
}
