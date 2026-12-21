import { thinkingDisplay } from "./thinking-display.ts";
import {
    truncateToWidth,
    visibleWidth,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
    createHoverController,
    hasChromeItemAction,
    hitTest,
    styleHoverSegment,
    type HitRect,
    type HoverController,
    type HoverStyleTheme,
    type HoverTui,
    type PopoverAnchor,
} from "@zigai/pi-tui-mouse";

import { isInteractiveFooterSlot } from "./footer-pickers.ts";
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

export type PlainFooterTheme = HoverStyleTheme & {
    fg(role: "muted" | "dim", text: string): string;
};

export type FooterInteractionOptions = {
    readonly tui?: HoverTui;
    readonly interactiveMouse?: boolean;

    readonly onSlotClick?: (
        slot: FooterSlotId,
        anchor: PopoverAnchor,
        onAfterBranchSwitch: () => void,
    ) => void;
};

type FooterSegment = {
    readonly item: FooterItem;
    readonly rendered: string;
    readonly width: number;
};

type FooterSideVariant = {
    readonly segments: readonly FooterSegment[];
    readonly rendered: string;
    readonly width: number;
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
    const rawHome = process.env.HOME ?? process.env.USERPROFILE;
    if (rawHome === undefined) return path;

    const home = rawHome.replace(/[/\\]+$/, "");
    if (
        home.length > 0 &&
        (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`))
    ) {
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
    hoveredSlot: FooterSlotId | undefined,
): string {
    if (variant === "blocks") {
        return renderBlockItem(item);
    }

    if (hoveredSlot !== undefined && item.key === hoveredSlot) {
        return styleHoverSegment(item.text, theme);
    }

    return renderPlainItem(item, theme);
}

function joinRenderedItems(
    rendered: readonly string[],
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
    hoveredSlot: FooterSlotId | undefined,
): FooterSideVariant[] {
    const segments: FooterSegment[] = [];
    for (const key of keys) {
        const item = itemsByKey.get(key);
        if (item !== undefined) {
            const rendered = renderItem(item, variant, theme, hoveredSlot);
            segments.push({ item, rendered, width: visibleWidth(rendered) });
        }
    }

    if (segments.length === 0) {
        return [{ segments: [], rendered: "", width: 0 }];
    }

    const variants: FooterSideVariant[] = [];
    const seen = new Set<string>();

    if (side === "left") {
        for (let count = segments.length; count >= 1; count--) {
            const slice = segments.slice(0, count);
            const rendered = joinRenderedItems(
                slice.map((segment) => segment.rendered),
                variant,
                config,
                theme,
            );
            if (!seen.has(rendered)) {
                seen.add(rendered);
                variants.push({ segments: slice, rendered, width: visibleWidth(rendered) });
            }
        }
    } else {
        for (let start = 0; start < segments.length; start++) {
            const slice = segments.slice(start);
            const rendered = joinRenderedItems(
                slice.map((segment) => segment.rendered),
                variant,
                config,
                theme,
            );
            if (!seen.has(rendered)) {
                seen.add(rendered);
                variants.push({ segments: slice, rendered, width: visibleWidth(rendered) });
            }
        }

        variants.push({ segments: [], rendered: "", width: 0 });
    }

    return variants;
}

function isItemInteractive(item: FooterItem): boolean {
    return isInteractiveFooterSlot(item.key) || hasChromeItemAction(item.action);
}

function collectSideHitZones(
    segments: readonly FooterSegment[],
    startX: number,
    separatorWidth: number,
    renderWidth: number,
    target: HitRect<FooterSlotId>[],
): void {
    let cursorX = startX;

    for (let index = 0; index < segments.length; index += 1) {
        if (index > 0) cursorX += separatorWidth;

        const segment = segments.at(index);
        if (segment === undefined) continue;

        if (cursorX >= renderWidth) break;

        const clampedWidth = Math.min(segment.width, renderWidth - cursorX);
        if (clampedWidth > 0 && isItemInteractive(segment.item)) {
            target.push({
                id: segment.item.key,
                x: cursorX,
                y: 0,
                width: clampedWidth,
                height: 1,
            });
        }

        cursorX += segment.width;
    }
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
            if (thinkingStyle === "squares") return thinkingDisplay(thinkingLevel, ctx.model);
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
        const item: FooterItem = {
            key: slot.id,
            text: slot.text,
        };
        if (slot.action !== undefined) item.action = slot.action;

        items.set(slot.id, item);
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
    interaction?: FooterInteractionOptions,
) {
    let activeGitAheadBehindSource: GitAheadBehindSource | undefined;
    if (config.showGitAheadBehind) {
        activeGitAheadBehindSource = gitAheadBehindSource;
        activeGitAheadBehindSource ??= createGitAheadBehindTracker(ctx.cwd, requestRender);
    }

    const interactiveMouseEnabled =
        config.interactiveMouse && (interaction?.interactiveMouse ?? false);
    let hoverController: HoverController<FooterSlotId> | undefined;
    if (interactiveMouseEnabled) {
        hoverController = createHoverController<FooterSlotId>({
            tui: interaction?.tui,
            clearOnWheel: false,
        });
    }

    let lastHitZones: HitRect<FooterSlotId>[] = [];

    const refreshAfterBranchSwitch = (): void => {
        activeGitAheadBehindSource?.refresh();
        requestRender();
    };

    const unsubscribeBranchChange = footerData.onBranchChange(() => {
        refreshAfterBranchSwitch();
    });
    const unsubscribeSlotUpdates = subscribeFooterSlotUpdates(() => requestRender());

    return {
        dispose() {
            hoverController?.dispose();
            unsubscribeBranchChange();
            unsubscribeSlotUpdates();
            activeGitAheadBehindSource?.dispose();
        },
        invalidate() {},
        getSlotAnchor(slot: FooterSlotId, screenRow: number): PopoverAnchor {
            const match = lastHitZones.find((zone) => zone.id === slot);
            if (match !== undefined) {
                return {
                    col: match.x,
                    row: screenRow,
                    width: match.width,
                };
            }

            return {
                col: 1,
                row: screenRow,
            };
        },
        refreshAfterBranchSwitch,
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
            if (!interactiveMouseEnabled || hoverController === undefined) return undefined;

            if (event.type === "move") {
                return hoverController.handleMove(event, lastHitZones);
            }

            if (event.type === "click" && event.button === "left") {
                const hit = hitTest(lastHitZones, event.x, event.y);
                if (hit === undefined) return undefined;

                hoverController.clear();
                interaction?.onSlotClick?.(
                    hit.id,
                    {
                        col: event.screenX - event.x + hit.x,
                        row: event.screenY,
                        width: hit.width,
                    },
                    refreshAfterBranchSwitch,
                );

                return { handled: true, render: true };
            }

            return undefined;
        },
        render(width: number): string[] {
            // Keep spare terminal cells unused as a guard against ambiguous-width
            // glyphs (notably Nerd Font icons like the branch icon). A footer line
            // that reaches the exact terminal width can soft-wrap into an apparent
            // blank line and make the bottom chrome jump during heavy tool output.
            const renderWidth = Math.max(0, width - 2);
            if (renderWidth === 0) {
                lastHitZones = [];
                return [""];
            }

            const variant: FooterVariant = ACTIVE_FOOTER_VARIANT;
            const separatorWidth = visibleWidth(getSeparator(variant, config, theme));
            const hoveredSlot = hoverController?.hoveredId;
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
                hoveredSlot,
            );
            const rightVariants = buildSideVariants(
                itemsByKey,
                layout.right,
                variant,
                "right",
                config,
                theme,
                hoveredSlot,
            );
            const edgePaddingWidth = 2;

            for (const left of leftVariants) {
                for (const right of rightVariants) {
                    let minimumInnerGap = 0;
                    if (right.rendered.length > 0) {
                        minimumInnerGap = 1;
                    }

                    const requiredWidth =
                        edgePaddingWidth + left.width + minimumInnerGap + right.width;

                    if (requiredWidth > renderWidth) {
                        continue;
                    }

                    const paddingWidth = Math.max(
                        minimumInnerGap,
                        renderWidth - edgePaddingWidth - left.width - right.width,
                    );
                    const nextHitZones: HitRect<FooterSlotId>[] = [];
                    collectSideHitZones(
                        left.segments,
                        1,
                        separatorWidth,
                        renderWidth,
                        nextHitZones,
                    );

                    if (right.rendered.length > 0) {
                        const rightStartX = 1 + left.width + paddingWidth;
                        collectSideHitZones(
                            right.segments,
                            rightStartX,
                            separatorWidth,
                            renderWidth,
                            nextHitZones,
                        );
                    }

                    lastHitZones = nextHitZones;

                    const padding = renderPadding(paddingWidth, variant, theme);
                    if (right.rendered.length > 0) {
                        return [
                            truncateToWidth(
                                ` ${left.rendered}${padding}${right.rendered} `,
                                renderWidth,
                                "",
                            ),
                        ];
                    }

                    return [truncateToWidth(` ${left.rendered}${padding} `, renderWidth, "")];
                }
            }

            const fallbackHitZones: HitRect<FooterSlotId>[] = [];
            const fallbackRight = rightVariants.find((value) => value.rendered.length > 0);
            if (fallbackRight !== undefined) {
                collectSideHitZones(
                    fallbackRight.segments,
                    0,
                    separatorWidth,
                    renderWidth,
                    fallbackHitZones,
                );
                lastHitZones = fallbackHitZones;
                return [truncateToWidth(fallbackRight.rendered, renderWidth, "")];
            }

            const fallbackLeft = leftVariants.find((value) => value.rendered.length > 0);
            if (fallbackLeft !== undefined) {
                collectSideHitZones(
                    fallbackLeft.segments,
                    0,
                    separatorWidth,
                    renderWidth,
                    fallbackHitZones,
                );
                lastHitZones = fallbackHitZones;
                return [truncateToWidth(fallbackLeft.rendered, renderWidth, "")];
            }

            lastHitZones = [];
            return [""];
        },
    };
}
