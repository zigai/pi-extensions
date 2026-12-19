import { execFile, spawn } from "node:child_process";
import path from "node:path";

import {
    copyToClipboard,
    type CompactOptions,
    type ExtensionAPI,
    type ExtensionContext,
    type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
    openAnchoredPopover,
    type AnchoredPopoverOptions,
    type PopoverAnchor,
    type PopoverItem,
} from "@zigai/pi-tui-mouse";

import type { ContextUsage, FooterSlotId } from "./footer-model.ts";
import { getSupportedThinkingLevels } from "./thinking-display.ts";

export type InteractiveFooterSlot =
    | "path"
    | "branch"
    | "provider"
    | "model"
    | "thinking"
    | "context";

export type FooterThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]> | "max";

export type FooterAvailableModel = ReturnType<
    ExtensionContext["modelRegistry"]["getAvailable"]
>[number];

export type GitBranchEntry = {
    readonly name: string;
    readonly current: boolean;
    readonly relativeDate: string;
};

export type GitWorktreeEntry = {
    readonly path: string;
    readonly branch: string | undefined;
};

export type FooterGitRunner = {
    listBranches(cwd: string): Promise<readonly GitBranchEntry[]>;
    listWorktrees(cwd: string): Promise<readonly GitWorktreeEntry[]>;
    switchBranch(cwd: string, branch: string): Promise<{ ok: true } | { ok: false; error: string }>;
};

export type FooterSystemRunner = {
    isInTmux(): boolean;
    copyText(text: string): Promise<void>;
    openTmuxWindow(cwd: string): Promise<void>;
    openFolder(cwd: string): Promise<void>;
};

export type FooterPickerContext = {
    readonly cwd: string;
    readonly hasUI: boolean;
    readonly model: FooterAvailableModel | undefined;

    readonly modelRegistry: {
        getAvailable(): FooterAvailableModel[];
        getProviderDisplayName(provider: string): string;
    };

    readonly sessionManager?: {
        getEntries(): SessionEntry[];
    };

    getContextUsage(): ContextUsage;
    compact(options?: CompactOptions): void;

    readonly ui: {
        notify(message: string, type?: "info" | "warning" | "error"): void;
        input(title: string, placeholder?: string): Promise<string | undefined>;
        custom: ExtensionContext["ui"]["custom"];
    };
};

export type FooterPickerApi = {
    getThinkingLevel(): FooterThinkingLevel;
    setThinkingLevel(level: FooterThinkingLevel): void;
    setModel(model: FooterAvailableModel): Promise<boolean>;
};

export type FooterPopoverOpener = <TValue>(
    options: AnchoredPopoverOptions<TValue>,
) => Promise<TValue | undefined>;

export type FooterPickerController = {
    openSlotPicker(
        slot: InteractiveFooterSlot,
        anchor: PopoverAnchor,
        onAfterBranchSwitch?: () => void,
    ): Promise<void>;
};

type BranchSelectionValue =
    | { readonly kind: "branch"; readonly name: string; readonly current: boolean }
    | { readonly kind: "worktree"; readonly name: string; readonly worktreePath: string };

type PathAction = "copy" | "tmux-window" | "open-folder";
type ContextAction = "compact" | "compact-focus";

type SessionTokenTotals = {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
};

const INTERACTIVE_SLOTS = new Set<string>([
    "path",
    "branch",
    "provider",
    "model",
    "thinking",
    "context",
]);

const THINKING_LEVEL_ORDER: readonly FooterThinkingLevel[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const GIT_LIST_TIMEOUT_MS = 2_000;
const GIT_SWITCH_TIMEOUT_MS = 5_000;
const SYSTEM_ACTION_TIMEOUT_MS = 3_000;

export function isInteractiveFooterSlot(slotId: FooterSlotId): slotId is InteractiveFooterSlot {
    return INTERACTIVE_SLOTS.has(slotId);
}

function formatTokenCount(count: number): string {
    if (count < 1000) return count.toString();
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;

    const thousands = Math.round(count / 1000);
    if (thousands < 1000) return `${thousands}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

async function execCommand(
    file: string,
    cwd: string,
    args: readonly string[],
    timeoutMs: number,
): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(
            file,
            args,
            { cwd, encoding: "utf8", timeout: timeoutMs },
            (error, stdout, stderr) => {
                if (error !== null) {
                    const detail = stderr.trim();
                    if (detail.length > 0) {
                        reject(new Error(detail));
                    } else {
                        reject(new Error(error.message));
                    }

                    return;
                }

                resolve(stdout);
            },
        );
    });
}

async function spawnDetached(file: string, args: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, {
            detached: true,
            stdio: "ignore",
        });

        let settled = false;

        child.once("error", (error) => {
            if (settled) return;

            settled = true;
            reject(error);
        });

        child.once("spawn", () => {
            if (settled) return;

            settled = true;
            child.unref();
            resolve();
        });
    });
}

export function parseGitBranchesOutput(stdout: string): GitBranchEntry[] {
    const branches: GitBranchEntry[] = [];
    for (const rawLine of stdout.split("\n")) {
        if (rawLine.trim().length === 0) continue;

        const [headFlag = "", name = "", relativeDate = ""] = rawLine.split("\t");
        const trimmedName = name.trim();
        if (trimmedName.length === 0) continue;

        branches.push({
            name: trimmedName,
            current: headFlag.trim() === "*",
            relativeDate: relativeDate.trim(),
        });
    }

    return branches;
}

export function parseGitWorktreesOutput(stdout: string): GitWorktreeEntry[] {
    const worktrees: GitWorktreeEntry[] = [];
    let currentPath: string | undefined;
    let currentBranch: string | undefined;

    const flush = (): void => {
        if (currentPath !== undefined) {
            worktrees.push({ path: currentPath, branch: currentBranch });
        }

        currentPath = undefined;
        currentBranch = undefined;
    };

    for (const rawLine of stdout.split("\n")) {
        const line = rawLine.trim();
        if (line.length === 0) {
            flush();
            continue;
        }

        if (line.startsWith("worktree ")) {
            flush();
            currentPath = line.slice("worktree ".length).trim();
        } else if (line.startsWith("branch refs/heads/")) {
            currentBranch = line.slice("branch refs/heads/".length).trim();
        }
    }

    flush();

    return worktrees;
}

export const defaultFooterGitRunner: FooterGitRunner = {
    async listBranches(cwd: string): Promise<readonly GitBranchEntry[]> {
        const stdout = await execCommand(
            "git",
            cwd,
            [
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(HEAD)\t%(refname:short)\t%(committerdate:relative)",
                "refs/heads",
            ],
            GIT_LIST_TIMEOUT_MS,
        );
        return parseGitBranchesOutput(stdout);
    },

    async listWorktrees(cwd: string): Promise<readonly GitWorktreeEntry[]> {
        try {
            const stdout = await execCommand(
                "git",
                cwd,
                ["worktree", "list", "--porcelain"],
                GIT_LIST_TIMEOUT_MS,
            );
            return parseGitWorktreesOutput(stdout);
        } catch {
            return [];
        }
    },

    async switchBranch(
        cwd: string,
        branch: string,
    ): Promise<{ ok: true } | { ok: false; error: string }> {
        try {
            await execCommand("git", cwd, ["switch", "--", branch], GIT_SWITCH_TIMEOUT_MS);
            return { ok: true };
        } catch (error: unknown) {
            let message = String(error);
            if (error instanceof Error) message = error.message;

            return { ok: false, error: message };
        }
    },
};

export const defaultFooterSystemRunner: FooterSystemRunner = {
    isInTmux(): boolean {
        return process.env.TMUX !== undefined && process.env.TMUX.length > 0;
    },

    async copyText(text: string): Promise<void> {
        await copyToClipboard(text);
    },

    async openTmuxWindow(cwd: string): Promise<void> {
        await execCommand("tmux", cwd, ["new-window", "-c", cwd], SYSTEM_ACTION_TIMEOUT_MS);
    },

    async openFolder(cwd: string): Promise<void> {
        if (process.platform === "darwin") {
            await spawnDetached("open", [cwd]);
            return;
        }

        if (process.platform === "win32") {
            await spawnDetached("explorer", [cwd]);
            return;
        }

        await spawnDetached("xdg-open", [cwd]);
    },
};

function getProviderLabel(ctx: FooterPickerContext, provider: string): string {
    try {
        const name = ctx.modelRegistry.getProviderDisplayName(provider);
        if (name.length > 0) return name;
    } catch {
        // Fall through to raw provider id.
    }

    if (provider === "github-copilot") return "copilot";
    return provider;
}

function getSupportedThinkingLevelsForModel(
    model: FooterAvailableModel | undefined,
): readonly FooterThinkingLevel[] {
    const supported = getSupportedThinkingLevels(model);
    if (supported === undefined) return THINKING_LEVEL_ORDER;

    return THINKING_LEVEL_ORDER.filter((level) => supported.includes(level));
}

type SlugDateInfo = {
    readonly slug: string;
    readonly hasDate: boolean;
    readonly date: number;
};

type ModelSortKey = {
    readonly family: string;
    readonly isUnversionedLatest: boolean;
    readonly version: readonly number[];
    readonly hasDate: boolean;
    readonly date: number;
    readonly label: string;
    readonly id: string;
};

const ISO_DATE_PATTERN = /(?:^|-)(\d{4})-(\d{2})-(\d{2})(?=$|-)/u;
const COMPACT_DATE_PATTERN = /(?:^|-)(20\d{2})(\d{2})(\d{2})(?=$|-)/u;
const MONTH_YEAR_DATE_PATTERN = /(?:^|-)(\d{2})-(20\d{2})(?=$|-)/u;
const BRAND_GLUED_VERSION_PATTERN = /^([a-z]+)(\d+(?:\.\d+)*)?$/u;
const VERSION_TOKEN_PATTERN = /^(?:[vkmr])?(\d+(?:\.\d+)*)o?$/u;
const MINOR_INT_PATTERN = /^\d{1,2}$/u;

function extractDateFromSlug(slug: string): SlugDateInfo {
    const iso = ISO_DATE_PATTERN.exec(slug);
    if (iso !== null) {
        return {
            slug: slug.replace(iso[0], ""),
            hasDate: true,
            date: Number(`${iso[1]}${iso[2]}${iso[3]}`),
        };
    }

    const compact = COMPACT_DATE_PATTERN.exec(slug);
    if (compact !== null) {
        return {
            slug: slug.replace(compact[0], ""),
            hasDate: true,
            date: Number(`${compact[1]}${compact[2]}${compact[3]}`),
        };
    }

    const monthYear = MONTH_YEAR_DATE_PATTERN.exec(slug);
    if (monthYear !== null) {
        return {
            slug: slug.replace(monthYear[0], ""),
            hasDate: true,
            date: Number(`${monthYear[2]}${monthYear[1]}00`),
        };
    }

    return { slug, hasDate: false, date: 0 };
}

function parseVersionParts(raw: string): number[] | undefined {
    const parts = raw.split(".").map((part) => Number.parseInt(part, 10));
    const major = parts.at(0);
    if (major === undefined || Number.isNaN(major) || major >= 100) return undefined;

    for (const part of parts) {
        if (Number.isNaN(part)) return undefined;
    }

    return parts;
}

function buildModelSortKey(model: FooterAvailableModel): ModelSortKey {
    let label = model.id;
    if (model.name.length > 0) {
        label = model.name;
    }

    const raw = model.id.toLowerCase();
    const withoutTilde = raw.replace(/^~/u, "");
    const base = withoutTilde.replace(/:[^/]+$/u, "");
    const lastSlash = base.lastIndexOf("/");
    let vendorPrefix = "";
    let slug = base;

    if (lastSlash >= 0) {
        vendorPrefix = base.slice(0, lastSlash + 1);
        slug = base.slice(lastSlash + 1);
    }

    const dateInfo = extractDateFromSlug(slug);
    const tokens = dateInfo.slug.split("-").filter((token) => token.length > 0);
    const first = tokens.at(0) ?? dateInfo.slug;
    let brand = first;
    let version: number[] = [];
    const glued = BRAND_GLUED_VERSION_PATTERN.exec(first);
    if (glued !== null) {
        const gluedBrand = glued.at(1);
        if (gluedBrand !== undefined) brand = gluedBrand;

        const gluedVersion = glued.at(2);
        if (gluedVersion !== undefined) version = parseVersionParts(gluedVersion) ?? [];
    }

    if (version.length === 0) {
        for (let index = 1; index < tokens.length; index += 1) {
            const token = tokens.at(index);
            if (token === undefined) continue;

            const match = VERSION_TOKEN_PATTERN.exec(token);
            const rawVersion = match?.at(1);
            if (rawVersion === undefined) continue;

            const parsed = parseVersionParts(rawVersion);
            if (parsed === undefined) continue;

            version = parsed;

            if (parsed.length === 1 && !token.endsWith("o")) {
                const nextToken = tokens.at(index + 1);
                if (nextToken !== undefined && MINOR_INT_PATTERN.test(nextToken)) {
                    version.push(Number.parseInt(nextToken, 10));
                }
            }
            break;
        }
    }

    const isUnversionedLatest =
        version.length === 0 && (tokens.includes("latest") || raw.startsWith("~"));

    return {
        family: `${vendorPrefix}${brand}`,
        isUnversionedLatest,
        version,
        hasDate: dateInfo.hasDate,
        date: dateInfo.date,
        label,
        id: model.id,
    };
}

function compareVersionsDesc(left: readonly number[], right: readonly number[]): number {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        const leftPart = left.at(index) ?? 0;
        const rightPart = right.at(index) ?? 0;
        if (leftPart !== rightPart) return rightPart - leftPart;
    }

    return 0;
}

export function sortPickerModels<TModel extends FooterAvailableModel>(
    models: readonly TModel[],
): TModel[] {
    const keyed = models.map((model) => ({ model, key: buildModelSortKey(model) }));

    keyed.sort((left, right) => {
        const a = left.key;
        const b = right.key;
        const familyDiff = a.family.localeCompare(b.family);
        if (familyDiff !== 0) return familyDiff;

        if (a.isUnversionedLatest !== b.isUnversionedLatest) {
            if (a.isUnversionedLatest) return -1;
            return 1;
        }

        const aHasVersion = a.version.length > 0;
        const bHasVersion = b.version.length > 0;
        if (aHasVersion !== bHasVersion) {
            if (aHasVersion) return -1;
            return 1;
        }

        const versionDiff = compareVersionsDesc(a.version, b.version);
        if (versionDiff !== 0) return versionDiff;

        if (a.hasDate !== b.hasDate) {
            if (!a.hasDate) return -1;
            return 1;
        }

        if (a.date !== b.date) return b.date - a.date;

        const labelDiff = a.label.localeCompare(b.label, undefined, {
            sensitivity: "base",
            numeric: true,
        });
        if (labelDiff !== 0) return labelDiff;

        return a.id.localeCompare(b.id);
    });

    return keyed.map((entry) => entry.model);
}

function buildModelItems(
    models: readonly FooterAvailableModel[],
    activeModel: FooterAvailableModel | undefined,
): PopoverItem<FooterAvailableModel>[] {
    return sortPickerModels(models).map((model) => {
        let displayName = model.id;
        if (model.name.length > 0) {
            displayName = model.name;
        }

        const active =
            activeModel !== undefined &&
            activeModel.provider === model.provider &&
            activeModel.id === model.id;

        return {
            id: `${model.provider}/${model.id}`,
            value: model,
            label: displayName,
            active,
            searchText: `${displayName} ${model.id}`,
        };
    });
}

function findCurrentWorktreePath(
    cwd: string,
    worktrees: readonly GitWorktreeEntry[],
): string | undefined {
    const resolvedCwd = path.resolve(cwd);
    let bestMatch: string | undefined;

    for (const worktree of worktrees) {
        const resolvedWorktree = path.resolve(worktree.path);
        const isSameOrParent =
            resolvedCwd === resolvedWorktree ||
            resolvedCwd.startsWith(`${resolvedWorktree}${path.sep}`);
        if (!isSameOrParent) continue;

        if (bestMatch === undefined || resolvedWorktree.length > bestMatch.length) {
            bestMatch = resolvedWorktree;
        }
    }

    return bestMatch;
}

function sumSessionTokens(entries: readonly SessionEntry[]): SessionTokenTotals {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;

    for (const entry of entries) {
        let usage:
            | {
                  input: number;
                  output: number;
                  cacheRead: number;
                  cacheWrite: number;
              }
            | undefined;

        if (entry.type === "usage") {
            usage = entry.usage;
        } else if (entry.type === "compaction" || entry.type === "branch_summary") {
            usage = entry.usage;
        } else if (entry.type === "message") {
            if (entry.message.role === "assistant") {
                usage = entry.message.usage;
            } else if (entry.message.role === "toolResult") {
                usage = entry.message.usage;
            }
        }

        if (usage === undefined) continue;

        input += usage.input;
        output += usage.output;
        cacheRead += usage.cacheRead;
        cacheWrite += usage.cacheWrite;
    }

    return { input, output, cacheRead, cacheWrite };
}

export function buildContextHeaderLines(
    usage: ContextUsage,
    fallbackWindow: number | undefined,
    entries: readonly SessionEntry[],
): string[] {
    const lines: string[] = [];
    const contextWindow = usage?.contextWindow ?? fallbackWindow ?? 0;
    if (usage?.tokens !== null && usage?.tokens !== undefined && contextWindow > 0) {
        const remaining = Math.max(0, contextWindow - usage.tokens);
        lines.push(`${formatTokenCount(usage.tokens)} used · ${formatTokenCount(remaining)} free`);
    } else if (contextWindow > 0) {
        lines.push(`? used · ${formatTokenCount(contextWindow)} window`);
    }

    const totals = sumSessionTokens(entries);
    const totalInput = totals.input + totals.cacheRead + totals.cacheWrite;
    if (totalInput > 0) {
        const cachePercent = Math.round((totals.cacheRead / totalInput) * 100);
        lines.push(
            `↑${formatTokenCount(totalInput)} ↓${formatTokenCount(totals.output)} · ${cachePercent}% cache`,
        );
    } else if (totals.output > 0) {
        lines.push(`↑0 ↓${formatTokenCount(totals.output)}`);
    }

    return lines;
}

export function createFooterPickerController(
    ctx: FooterPickerContext,
    pi: FooterPickerApi,
    requestRender: () => void,
    gitRunner: FooterGitRunner = defaultFooterGitRunner,
    openPopover: FooterPopoverOpener = async (options) => openAnchoredPopover(ctx.ui, options),
    systemRunner: FooterSystemRunner = defaultFooterSystemRunner,
): FooterPickerController {
    let pickerOpen = false;

    const applyModelSelection = async (model: FooterAvailableModel): Promise<void> => {
        const switched = await pi.setModel(model);
        if (!switched) {
            ctx.ui.notify(`Could not switch to ${model.provider}/${model.id}`, "error");
            return;
        }

        requestRender();
    };

    const pickModelForProvider = async (
        provider: string,
        models: readonly FooterAvailableModel[],
        anchor: PopoverAnchor,
    ): Promise<void> => {
        if (models.length === 0) {
            ctx.ui.notify(`No available models for ${getProviderLabel(ctx, provider)}`, "info");
            return;
        }

        const selected = await openPopover({
            title: getProviderLabel(ctx, provider),
            items: buildModelItems(models, ctx.model),
            anchor,
            searchable: true,
            emptyText: "No matching models",
        });
        if (selected === undefined) return;

        await applyModelSelection(selected);
    };

    const openPathPicker = async (anchor: PopoverAnchor): Promise<void> => {
        const items: PopoverItem<PathAction>[] = [
            { id: "copy", value: "copy", label: "Copy path" },
        ];
        if (systemRunner.isInTmux()) {
            items.push({ id: "tmux-window", value: "tmux-window", label: "New tmux window" });
        }

        items.push({ id: "open-folder", value: "open-folder", label: "Open folder" });

        const title = path.basename(ctx.cwd) || ctx.cwd;
        const selected = await openPopover({
            title,
            items,
            anchor,
            searchable: false,
            minWidth: 22,
        });
        if (selected === undefined) return;

        try {
            if (selected === "copy") {
                await systemRunner.copyText(ctx.cwd);
                ctx.ui.notify(`Copied ${ctx.cwd}`, "info");
            } else if (selected === "tmux-window") {
                await systemRunner.openTmuxWindow(ctx.cwd);
            } else {
                await systemRunner.openFolder(ctx.cwd);
            }
        } catch (error: unknown) {
            let message = String(error);
            if (error instanceof Error) message = error.message;

            ctx.ui.notify(`Path action failed: ${message}`, "error");
        }
    };

    const openBranchPicker = async (
        anchor: PopoverAnchor,
        onAfterBranchSwitch?: () => void,
    ): Promise<void> => {
        let branches: readonly GitBranchEntry[];
        let worktrees: readonly GitWorktreeEntry[];
        try {
            [branches, worktrees] = await Promise.all([
                gitRunner.listBranches(ctx.cwd),
                gitRunner.listWorktrees(ctx.cwd),
            ]);
        } catch (error: unknown) {
            let message = String(error);
            if (error instanceof Error) message = error.message;

            ctx.ui.notify(`Could not list git branches: ${message}`, "error");

            return;
        }

        const currentWorktreePath = findCurrentWorktreePath(ctx.cwd, worktrees);
        const otherWorktreeByBranch = new Map<string, GitWorktreeEntry>();
        const detachedWorktrees: GitWorktreeEntry[] = [];

        for (const worktree of worktrees) {
            const resolved = path.resolve(worktree.path);
            if (resolved === currentWorktreePath) continue;

            if (worktree.branch !== undefined) {
                otherWorktreeByBranch.set(worktree.branch, worktree);
            } else {
                detachedWorktrees.push(worktree);
            }
        }

        const items: PopoverItem<BranchSelectionValue>[] = branches.map((branch) => {
            const otherWorktree = otherWorktreeByBranch.get(branch.name);
            if (otherWorktree !== undefined) {
                const wtName = path.basename(otherWorktree.path) || otherWorktree.path;

                return {
                    id: `wt:${branch.name}`,
                    value: {
                        kind: "worktree",
                        name: branch.name,
                        worktreePath: otherWorktree.path,
                    },
                    label: branch.name,
                    detail: `wt: ${wtName}`,
                    active: false,
                    searchText: `${branch.name} ${wtName}`,
                };
            }

            return {
                id: `branch:${branch.name}`,
                value: { kind: "branch", name: branch.name, current: branch.current },
                label: branch.name,
                detail: branch.relativeDate,
                active: branch.current,
                searchText: branch.name,
            };
        });

        for (const worktree of detachedWorktrees) {
            const wtName = path.basename(worktree.path) || worktree.path;

            items.push({
                id: `wt-detached:${worktree.path}`,
                value: { kind: "worktree", name: wtName, worktreePath: worktree.path },
                label: wtName,
                detail: "wt (detached)",
                active: false,
                searchText: `${wtName} ${worktree.path}`,
            });
        }

        if (items.length === 0) {
            ctx.ui.notify("No local git branches found", "info");
            return;
        }

        const selected = await openPopover({
            title: "Branch",
            items,
            anchor,
            searchable: true,
            emptyText: "No matching branches",
        });
        if (selected === undefined) return;

        if (selected.kind === "worktree") {
            try {
                if (systemRunner.isInTmux()) {
                    await systemRunner.openTmuxWindow(selected.worktreePath);
                    ctx.ui.notify(`Opened tmux window in ${selected.worktreePath}`, "info");
                } else {
                    await systemRunner.copyText(selected.worktreePath);
                    ctx.ui.notify(`Copied worktree path: ${selected.worktreePath}`, "info");
                }
            } catch (error: unknown) {
                let message = String(error);
                if (error instanceof Error) message = error.message;

                ctx.ui.notify(`Could not open worktree: ${message}`, "error");
            }

            return;
        }

        if (selected.current) return;

        const switched = await gitRunner.switchBranch(ctx.cwd, selected.name);
        if (!switched.ok) {
            ctx.ui.notify(`Could not switch to ${selected.name}: ${switched.error}`, "error");
            return;
        }

        onAfterBranchSwitch?.();
        requestRender();
        ctx.ui.notify(`Switched to branch ${selected.name}`, "info");
    };

    const openThinkingPicker = async (anchor: PopoverAnchor): Promise<void> => {
        if (ctx.model !== undefined && !ctx.model.reasoning) {
            ctx.ui.notify("Current model does not support thinking levels", "info");
            return;
        }

        const currentLevel = pi.getThinkingLevel();
        const levels = getSupportedThinkingLevelsForModel(ctx.model);
        const items: PopoverItem<FooterThinkingLevel>[] = levels.map((level) => ({
            id: level,
            value: level,
            label: level,
            active: level === currentLevel,
            searchText: level,
        }));
        const selected = await openPopover({
            title: "Thinking",
            items,
            anchor,
            searchable: false,
            minWidth: 18,
        });
        if (selected === undefined || selected === currentLevel) return;

        pi.setThinkingLevel(selected);
        requestRender();
    };

    const openModelPicker = async (anchor: PopoverAnchor): Promise<void> => {
        const currentProvider = ctx.model?.provider;
        if (currentProvider === undefined) {
            ctx.ui.notify("No active provider", "info");
            return;
        }

        const providerModels = ctx.modelRegistry
            .getAvailable()
            .filter((model) => model.provider === currentProvider);
        await pickModelForProvider(currentProvider, providerModels, anchor);
    };

    const openProviderPicker = async (anchor: PopoverAnchor): Promise<void> => {
        const available = ctx.modelRegistry.getAvailable();
        if (available.length === 0) {
            ctx.ui.notify("No available providers", "info");
            return;
        }

        const byProvider = new Map<string, FooterAvailableModel[]>();
        for (const model of available) {
            let group = byProvider.get(model.provider);
            if (group === undefined) {
                group = [];
                byProvider.set(model.provider, group);
            }

            group.push(model);
        }

        const items: PopoverItem<string>[] = [];
        for (const [provider, models] of byProvider) {
            let detail = `${models.length} models`;
            if (models.length === 1) detail = "1 model";

            const displayName = getProviderLabel(ctx, provider);

            items.push({
                id: provider,
                value: provider,
                label: displayName,
                detail,
                active: provider === ctx.model?.provider,
                searchText: `${displayName} ${provider}`,
            });
        }

        const selectedProvider = await openPopover({
            title: "Provider",
            items,
            anchor,
            searchable: true,
            emptyText: "No matching providers",
        });
        if (selectedProvider === undefined) return;

        const models = byProvider.get(selectedProvider) ?? [];
        const singleModel = models.at(0);
        if (models.length === 1 && singleModel !== undefined) {
            await applyModelSelection(singleModel);
            return;
        }

        await pickModelForProvider(selectedProvider, models, anchor);
    };

    const openContextPicker = async (anchor: PopoverAnchor): Promise<void> => {
        const entries = ctx.sessionManager?.getEntries() ?? [];
        const headerLines = buildContextHeaderLines(
            ctx.getContextUsage(),
            ctx.model?.contextWindow,
            entries,
        );

        const items: PopoverItem<ContextAction>[] = [
            { id: "compact", value: "compact", label: "Compact" },
            { id: "compact-focus", value: "compact-focus", label: "Compact with focus…" },
        ];

        const selected = await openPopover({
            title: "Context",
            headerLines,
            items,
            anchor,
            searchable: false,
            minWidth: 26,
        });
        if (selected === undefined) return;

        const onError = (error: Error): void => {
            ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
        };

        if (selected === "compact") {
            ctx.compact({ onError });
            return;
        }

        const instructions = await ctx.ui.input(
            "Compaction focus",
            "Optional instructions for what to preserve",
        );
        if (instructions === undefined) return;

        const trimmed = instructions.trim();
        if (trimmed.length > 0) {
            ctx.compact({ customInstructions: trimmed, onError });
        } else {
            ctx.compact({ onError });
        }
    };

    return {
        async openSlotPicker(
            slot: InteractiveFooterSlot,
            anchor: PopoverAnchor,
            onAfterBranchSwitch?: () => void,
        ): Promise<void> {
            if (pickerOpen || !ctx.hasUI) return;

            pickerOpen = true;

            try {
                if (slot === "path") {
                    await openPathPicker(anchor);
                } else if (slot === "branch") {
                    await openBranchPicker(anchor, onAfterBranchSwitch);
                } else if (slot === "thinking") {
                    await openThinkingPicker(anchor);
                } else if (slot === "model") {
                    await openModelPicker(anchor);
                } else if (slot === "provider") {
                    await openProviderPicker(anchor);
                } else {
                    await openContextPicker(anchor);
                }
            } finally {
                pickerOpen = false;
            }
        },
    };
}
