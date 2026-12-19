import assert from "node:assert/strict";
import type { CompactOptions, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
    getKeybindings,
    rgbColor,
    stripTerminalSequences,
    visibleWidth,
    type TuiInputListener,
    type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
    AnchoredPopoverComponent,
    type HoverTui,
    type PopoverAnchor,
    type PopoverTheme,
} from "@zigai/pi-tui-mouse";
import { test } from "vitest";

import {
    buildContextHeaderLines,
    createFooterPickerController,
    parseGitBranchesOutput,
    parseGitWorktreesOutput,
    sortPickerModels,
    type FooterAvailableModel,
    type FooterGitRunner,
    type FooterPickerApi,
    type FooterPickerContext,
    type FooterPopoverOpener,
    type FooterSystemRunner,
    type FooterThinkingLevel,
    type InteractiveFooterSlot,
} from "../src/footer-pickers.ts";
import { registerFooterSlot } from "../src/api.ts";
import type { FooterSlotId } from "../src/footer-model.ts";
import { registerFooterPickerShortcuts } from "../src/index.ts";
import { createFooterComponent, type PlainFooterTheme } from "../src/footer-rendering.ts";
import { DEFAULT_FOOTER_CONFIG } from "../src/settings.ts";

function createMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 44,
        width: 160,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

function createFakeHoverTui() {
    const listeners = new Set<TuiInputListener>();
    let renders = 0;
    const tui: HoverTui = {
        addInputListener(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        requestRender() {
            renders += 1;
        },
    };

    const emit = (data: string) => {
        for (const listener of listeners) listener(data);
    };

    return {
        tui,
        emit,
        get renders() {
            return renders;
        },
    };
}

function createRichTheme(): PlainFooterTheme & PopoverTheme {
    return {
        colors: {
            background: rgbColor(20, 20, 24),
            selectedBg: rgbColor(60, 80, 120),
            text: rgbColor(240, 240, 250),
        },
        getColorMode: () => "truecolor",
        fg(_role, text) {
            return text;
        },
        bg(_role, text) {
            return `\u001b[44m${text}\u001b[49m`;
        },
    };
}

test("parseGitBranchesOutput and parseGitWorktreesOutput parse git refs and porcelain worktrees", () => {
    const branches = parseGitBranchesOutput(
        "*\tmaster\t2 minutes ago\n \tfeat/hover\t1 hour ago\n\n \tfix/bugs\t3 days ago\n",
    );
    assert.deepEqual(branches, [
        { name: "master", current: true, relativeDate: "2 minutes ago" },
        { name: "feat/hover", current: false, relativeDate: "1 hour ago" },
        { name: "fix/bugs", current: false, relativeDate: "3 days ago" },
    ]);

    const worktrees = parseGitWorktreesOutput(
        [
            "worktree /tmp/repo",
            "HEAD 1111111",
            "branch refs/heads/master",
            "",
            "worktree /tmp/worktrees/campaign",
            "HEAD 2222222",
            "branch refs/heads/feat/hover",
            "",
            "worktree /tmp/worktrees/detached",
            "HEAD 3333333",
            "detached",
            "",
        ].join("\n"),
    );
    assert.deepEqual(worktrees, [
        { path: "/tmp/repo", branch: "master" },
        { path: "/tmp/worktrees/campaign", branch: "feat/hover" },
        { path: "/tmp/worktrees/detached", branch: undefined },
    ]);
});

test("buildContextHeaderLines formats used/free window and cumulative cache hit rate", () => {
    const entries: SessionEntry[] = [
        {
            type: "message",
            id: "e1",
            parentId: null,
            timestamp: "2026-12-18T12:00:00.000Z",
            message: {
                role: "assistant",
                content: [{ type: "text", text: "ok" }],
                api: "anthropic-messages",
                provider: "anthropic",
                model: "claude-sonnet",
                usage: {
                    input: 100_000,
                    output: 48_000,
                    cacheRead: 900_000,
                    cacheWrite: 0,
                    totalTokens: 1_048_000,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: 1,
            },
        },
    ];

    const lines = buildContextHeaderLines(
        { tokens: 523_000, contextWindow: 1_000_000, percent: 52.3 },
        1_000_000,
        entries,
    );
    assert.deepEqual(lines, ["523k used · 477k free", "↑1.0M ↓48k · 90% cache"]);
});

test("footer hover highlights interactive slots (including path and context) without shifting width", () => {
    const fakeTui = createFakeHoverTui();
    const clicks: Array<{ slot: FooterSlotId; anchor: PopoverAnchor }> = [];
    const component = createFooterComponent(
        {
            cwd: "/tmp/demo",
            model: {
                provider: "openai",
                id: "gpt-5",
                name: "GPT-5",
                contextWindow: 128_000,
                providerDisplayName: "OpenAI",
            },
            getContextUsage: () => ({
                tokens: 1_000,
                contextWindow: 128_000,
                percent: 0.8,
            }),
            getApiSessionCost: () => 1.25,
        },
        {
            getGitBranch: () => "main",
            getExtensionStatuses: () => new Map(),
            onBranchChange: () => () => {},
        },
        () => "high",
        () => fakeTui.tui.requestRender(),
        DEFAULT_FOOTER_CONFIG,
        createRichTheme(),
        undefined,
        {
            tui: fakeTui.tui,
            interactiveMouse: true,
            onSlotClick(slot, anchor) {
                clicks.push({ slot, anchor });
            },
        },
    );

    try {
        const baselineLine = component.render(120)[0] ?? "";
        const baselinePlain = stripTerminalSequences(baselineLine);
        const baselineWidth = visibleWidth(baselineLine);
        const pathCol = baselinePlain.indexOf("/tmp/demo");
        const branchCol = baselinePlain.indexOf(" main");
        const modelCol = baselinePlain.indexOf("GPT-5");
        const costCol = baselinePlain.indexOf("$1.25");
        const contextCol = baselinePlain.indexOf("0.8%/128k");
        assert.equal(pathCol > 0, true);
        assert.equal(branchCol > pathCol, true);
        assert.equal(costCol > modelCol, true);
        assert.equal(contextCol > costCol, true);
        assert.equal(
            component.handleMouse(createMouseEvent({ x: costCol + 1, screenX: costCol + 1 })),
            undefined,
        );

        const hoverPath = component.handleMouse(
            createMouseEvent({ x: pathCol + 1, screenX: pathCol + 1 }),
        );
        assert.deepEqual(hoverPath, { handled: true, render: true });

        const hoverBranch = component.handleMouse(
            createMouseEvent({ x: branchCol + 1, screenX: branchCol + 1 }),
        );
        assert.deepEqual(hoverBranch, { handled: true, render: true });
        const hoveredLine = component.render(120)[0] ?? "";
        assert.equal(visibleWidth(hoveredLine), baselineWidth);
        assert.equal(stripTerminalSequences(hoveredLine), baselinePlain);
        assert.equal(hoveredLine.includes("\u001b[48;2;"), true);
        fakeTui.emit("\u001b[<35;10;10M");
        assert.equal(fakeTui.renders, 1);
        assert.equal((component.render(120)[0] ?? "").includes("\u001b[48;2;"), false);

        const clickContext = component.handleMouse(
            createMouseEvent({
                type: "click",
                button: "left",
                x: contextCol + 2,
                screenX: contextCol + 2,
                screenY: 44,
            }),
        );
        assert.deepEqual(clickContext, { handled: true, render: true });
        assert.equal(clicks.length, 1);
        assert.equal(clicks[0]?.slot, "context");
        assert.equal(clicks[0]?.anchor.col, contextCol);
        assert.equal(clicks[0]?.anchor.row, 44);
    } finally {
        component.dispose();
    }
});

test("footer pickers handle path, branch+worktrees, model, provider, thinking, and context actions", async () => {
    const models: FooterAvailableModel[] = [
        {
            provider: "openai",
            id: "gpt-5",
            name: "GPT-5",
            api: "openai-responses",
            baseUrl: "https://api.openai.com",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 16_000,
        },
        {
            provider: "openai",
            id: "gpt-5-mini",
            name: "GPT-5 Mini",
            api: "openai-responses",
            baseUrl: "https://api.openai.com",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 16_000,
        },
        {
            provider: "anthropic",
            id: "claude-sonnet",
            name: "Claude Sonnet",
            api: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 16_000,
        },
    ];

    let activeModel: FooterAvailableModel = models[0];
    let thinkingLevel: FooterThinkingLevel = "high";
    let inTmux = true;
    let nextInputAnswer: string | undefined;
    const notifications: Array<{ text: string; level: string }> = [];
    const openedScreens: string[][] = [];
    const nextActions: Array<Array<string>> = [];
    const copiedTexts: string[] = [];
    const openedTmuxPaths: string[] = [];
    const openedFolders: string[] = [];
    const compactCalls: Array<CompactOptions | undefined> = [];
    const fakeTui = createFakeHoverTui();
    const fakeTheme = createRichTheme();
    const openPopover: FooterPopoverOpener = async (options) => {
        let result: (typeof options.items)[number]["value"] | undefined;
        const component = new AnchoredPopoverComponent(
            fakeTui.tui,
            fakeTheme,
            getKeybindings(),
            options,
            (value) => {
                result = value;
            },
        );
        openedScreens.push(component.render(44).map(stripTerminalSequences));

        const keys = nextActions.shift() ?? ["\u001b"];
        for (const key of keys) {
            component.handleInput(key);
        }

        return result;
    };

    const fakeContext: FooterPickerContext = {
        cwd: "/tmp/repo",
        hasUI: true,
        get model() {
            return activeModel;
        },
        modelRegistry: {
            getAvailable: () => models,
            getProviderDisplayName(provider: string) {
                if (provider === "openai") return "OpenAI";
                if (provider === "anthropic") return "Anthropic";
                return provider;
            },
        },
        sessionManager: {
            getEntries: () => [],
        },
        getContextUsage: () => ({
            tokens: 64_000,
            contextWindow: 128_000,
            percent: 50,
        }),
        compact(options) {
            compactCalls.push(options);
        },
        ui: {
            notify(text: string, level = "info") {
                notifications.push({ text, level });
            },
            async input() {
                return nextInputAnswer;
            },
            async custom() {
                return Promise.reject(new Error("unexpected direct ui.custom call"));
            },
        },
    };
    const pi: FooterPickerApi = {
        getThinkingLevel: () => thinkingLevel,
        setThinkingLevel(level) {
            thinkingLevel = level;
        },
        async setModel(model) {
            activeModel = model;
            return true;
        },
    };
    const switchedBranches: string[] = [];
    const gitRunner: FooterGitRunner = {
        async listBranches() {
            return [
                { name: "main", current: true, relativeDate: "1m ago" },
                { name: "feat/mouse", current: false, relativeDate: "5m ago" },
                { name: "fix/campaign", current: false, relativeDate: "10m ago" },
            ];
        },
        async listWorktrees() {
            return [
                { path: "/tmp/repo", branch: "main" },
                { path: "/tmp/worktrees/campaign", branch: "fix/campaign" },
            ];
        },
        async switchBranch(_cwd, branch) {
            switchedBranches.push(branch);
            return { ok: true };
        },
    };
    const systemRunner: FooterSystemRunner = {
        isInTmux: () => inTmux,
        async copyText(text) {
            copiedTexts.push(text);
        },
        async openTmuxWindow(cwd) {
            openedTmuxPaths.push(cwd);
        },
        async openFolder(cwd) {
            openedFolders.push(cwd);
        },
    };
    const controller = createFooterPickerController(
        fakeContext,
        pi,
        () => {},
        gitRunner,
        openPopover,
        systemRunner,
    );

    // Model picker: current provider only, no slugs, no /filter line
    nextActions.push(["\u001b[B", "\r"]);
    await controller.openSlotPicker("model", { col: 20, row: 44 });
    assert.equal(activeModel.id, "gpt-5-mini");
    assert.equal(
        openedScreens[0]?.some((line) => line.includes("Claude Sonnet")),
        false,
    );
    assert.equal(
        openedScreens[0]?.some((line) => line.includes("gpt-5-mini")),
        false,
    );
    assert.equal(
        openedScreens[0]?.some((line) => line.includes("/ filter")),
        false,
    );

    // Provider picker: direct switch on 1-model provider, chain on multi-model provider
    nextActions.push(["\u001b[B", "\r"]);
    await controller.openSlotPicker("provider", { col: 10, row: 44 });
    assert.equal(activeModel.provider, "anthropic");
    assert.equal(activeModel.id, "claude-sonnet");
    nextActions.push(["\u001b[A", "\r"], ["\r"]);
    await controller.openSlotPicker("provider", { col: 10, row: 44 });
    assert.equal(activeModel.provider, "openai");
    assert.equal(activeModel.id, "gpt-5");

    // Thinking picker: text-only labels
    nextActions.push(["\u001b[A", "\r"]);
    await controller.openSlotPicker("thinking", { col: 40, row: 44 });
    assert.equal(thinkingLevel, "medium");
    const thinkingScreen = openedScreens[4] ?? [];
    assert.equal(
        thinkingScreen.some((line) => line.includes("■") || line.includes("□")),
        false,
    );

    // Branch picker: local branch switches in place via fuzzy search
    let refreshed = 0;
    nextActions.push(["f", "m", "\r"]);
    await controller.openSlotPicker("branch", { col: 5, row: 44 }, () => {
        refreshed += 1;
    });
    assert.deepEqual(switchedBranches, ["feat/mouse"]);
    assert.equal(refreshed, 1);

    // Branch picker: worktree branch opens a tmux window when inside tmux
    nextActions.push(["c", "a", "m", "p", "\r"]);
    await controller.openSlotPicker("branch", { col: 5, row: 44 });
    assert.deepEqual(openedTmuxPaths, ["/tmp/worktrees/campaign"]);

    // Branch picker: worktree branch copies path when outside tmux
    inTmux = false;
    nextActions.push(["c", "a", "m", "p", "\r"]);
    await controller.openSlotPicker("branch", { col: 5, row: 44 });
    assert.deepEqual(copiedTexts, ["/tmp/worktrees/campaign"]);

    // Path picker: Copy path + Open folder + New tmux window (when in tmux)
    inTmux = true;
    nextActions.push(["\r"]);
    await controller.openSlotPicker("path", { col: 1, row: 44 });
    assert.deepEqual(copiedTexts, ["/tmp/worktrees/campaign", "/tmp/repo"]);
    nextActions.push(["\u001b[B", "\r"]);
    await controller.openSlotPicker("path", { col: 1, row: 44 });
    assert.deepEqual(openedTmuxPaths, ["/tmp/worktrees/campaign", "/tmp/repo"]);
    nextActions.push(["\u001b[B", "\u001b[B", "\r"]);
    await controller.openSlotPicker("path", { col: 1, row: 44 });
    assert.deepEqual(openedFolders, ["/tmp/repo"]);

    // Context picker: header stats + Compact + Compact with focus
    nextActions.push(["\r"]);
    await controller.openSlotPicker("context", { col: 90, row: 44 });
    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0]?.customInstructions, undefined);
    const contextScreen = openedScreens.at(-1) ?? [];
    assert.equal(
        contextScreen.some((line) => line.includes("64k used · 64k free")),
        true,
    );

    nextInputAnswer = "preserve mouse hover design";
    nextActions.push(["\u001b[B", "\r"]);
    await controller.openSlotPicker("context", { col: 90, row: 44 });
    assert.equal(compactCalls.length, 2);
    assert.equal(compactCalls[1]?.customInstructions, "preserve mouse hover design");
});

test("thinking picker lists and applies max for models whose thinkingLevelMap enables it", async () => {
    const model: FooterAvailableModel = {
        provider: "opencode-go",
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
        reasoning: true,
        thinkingLevelMap: {
            off: null,
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            max: "max",
        },
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_000,
    };
    let thinkingLevel: FooterThinkingLevel = "low";
    const setLevels: FooterThinkingLevel[] = [];
    const openedScreens: string[][] = [];
    const fakeTui = createFakeHoverTui();
    const openPopover: FooterPopoverOpener = async (options) => {
        let result: (typeof options.items)[number]["value"] | undefined;
        const component = new AnchoredPopoverComponent(
            fakeTui.tui,
            createRichTheme(),
            getKeybindings(),
            options,
            (value) => {
                result = value;
            },
        );
        openedScreens.push(component.render(44).map(stripTerminalSequences));

        for (const key of ["\u001b[B", "\u001b[B", "\r"]) {
            component.handleInput(key);
        }

        return result;
    };

    const fakeContext: FooterPickerContext = {
        cwd: "/tmp/repo",
        hasUI: true,
        model,
        modelRegistry: {
            getAvailable: () => [model],
            getProviderDisplayName: (provider: string) => provider,
        },
        getContextUsage: () => undefined,
        compact() {},
        ui: {
            notify() {},
            async input() {
                return undefined;
            },
            async custom() {
                return Promise.reject(new Error("unexpected direct ui.custom call"));
            },
        },
    };
    const pi: FooterPickerApi = {
        getThinkingLevel: () => thinkingLevel,
        setThinkingLevel(level) {
            setLevels.push(level);
            thinkingLevel = level;
        },
        async setModel() {
            return true;
        },
    };
    const controller = createFooterPickerController(
        fakeContext,
        pi,
        () => {},
        undefined,
        openPopover,
    );

    await controller.openSlotPicker("thinking", { col: 40, row: 44 });

    const screen = openedScreens[0] ?? [];
    const labels = screen.flatMap((line) => {
        const match = /^│ [● ] (\S+)\s*│$/u.exec(line);
        const label = match?.at(1);
        if (label === undefined) return [];

        return [label];
    });
    assert.deepEqual(labels, ["low", "high", "max"]);
    assert.deepEqual(setLevels, ["max"]);
});

test("registerFooterPickerShortcuts registers only configured non-null shortcuts", () => {
    const registered: Array<{ shortcut: string; description?: string }> = [];
    registerFooterPickerShortcuts(
        {
            registerShortcut(shortcut, options) {
                registered.push({ shortcut, description: options.description });
            },
        },
        {
            path: "alt+p",
            branch: "alt+b",
            provider: null,
            model: "alt+m",
            thinking: null,
            context: "alt+c",
        },
        () => {},
    );

    assert.deepEqual(registered, [
        { shortcut: "alt+p", description: "Open footer path actions menu" },
        { shortcut: "alt+b", description: "Open footer git branch picker" },
        { shortcut: "alt+m", description: "Open footer model picker" },
        { shortcut: "alt+c", description: "Open footer context usage menu" },
    ]);
});

test("sortPickerModels puts newest versions first within each model family", () => {
    const stubModel = (
        id: string,
        name: string,
        provider = "openai-codex",
    ): FooterAvailableModel => ({
        provider,
        id,
        name,
        api: "openai-responses",
        baseUrl: "https://api.example.com",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_000,
    });

    const codex = sortPickerModels([
        stubModel("gpt-5.6-luna", "GPT-5.6 Luna"),
        stubModel("gpt-5.6-sol", "GPT-5.6 Sol"),
        stubModel("gpt-6-astra", "GPT-6 Astra"),
        stubModel("gpt-6.1-sol", "GPT-6.1 Sol"),
        stubModel("gpt-6.2-sol", "GPT-6.2 Sol"),
        stubModel("gpt-6.2-astra", "GPT-6.2 Astra"),
        stubModel("gpt-6.3-astra", "GPT-6.3 Astra"),
    ]);
    assert.deepEqual(
        codex.map((model) => model.id),
        [
            "gpt-6.3-astra",
            "gpt-6.2-astra",
            "gpt-6.2-sol",
            "gpt-6.1-sol",
            "gpt-6-astra",
            "gpt-5.6-luna",
            "gpt-5.6-sol",
        ],
    );

    const anthropic = sortPickerModels([
        stubModel("claude-fable-5-1", "Claude Fable 5.1", "anthropic"),
        stubModel("claude-fable-5-2", "Claude Fable 5.2", "anthropic"),
        stubModel("claude-opus-4-5-20251101", "Claude Opus 4.5", "anthropic"),
        stubModel("claude-opus-4-5", "Claude Opus 4.5 (latest)", "anthropic"),
        stubModel("claude-sonnet-5-5", "Claude Sonnet 5.5", "anthropic"),
        stubModel("claude-opus-5-5", "Claude Opus 5.5", "anthropic"),
    ]);
    assert.deepEqual(
        anthropic.map((model) => model.id),
        [
            "claude-opus-5-5",
            "claude-sonnet-5-5",
            "claude-fable-5-2",
            "claude-fable-5-1",
            "claude-opus-4-5",
            "claude-opus-4-5-20251101",
        ],
    );

    const mixed = sortPickerModels([
        stubModel("qwen3.7-plus", "Qwen 3.7 Plus", "opencode-go"),
        stubModel("qwen3.8-max", "Qwen 3.8 Max", "opencode-go"),
        stubModel("qwen4-max", "Qwen 4 Max", "opencode-go"),
        stubModel("deepseek-v4-pro", "DeepSeek V4 Pro", "opencode-go"),
        stubModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "opencode-go"),
        stubModel("kimi-k3", "Kimi K3", "opencode-go"),
        stubModel("kimi-k3.1-pro", "Kimi K3.1 Pro", "opencode-go"),
        stubModel("nvidia/nemotron-3-ultra-550b-a55b:free", "Nemotron 3 Ultra", "openrouter"),
        stubModel("nvidia/nemotron-3.5-super-vl:free", "Nemotron 3.5 Super VL", "openrouter"),
        stubModel("z-ai/glm-5.3:free", "GLM 5.3", "openrouter"),
        stubModel("~z-ai/glm-latest:free", "GLM Latest", "openrouter"),
    ]);
    assert.deepEqual(
        mixed.map((model) => model.id),
        [
            "deepseek-v4.1-flash",
            "deepseek-v4-pro",
            "kimi-k3.1-pro",
            "kimi-k3",
            "nvidia/nemotron-3.5-super-vl:free",
            "nvidia/nemotron-3-ultra-550b-a55b:free",
            "qwen4-max",
            "qwen3.8-max",
            "qwen3.7-plus",
            "~z-ai/glm-latest:free",
            "z-ai/glm-5.3:free",
        ],
    );
});

test("custom footer slots with onActivate or component support hover, click, setAction, and shortcuts", () => {
    const fakeTui = createFakeHoverTui();
    const clicks: Array<{ slot: string; anchor: PopoverAnchor }> = [];
    const customSlot = registerFooterSlot({
        id: "demo.quota",
        defaultSide: "right",
        text: "80% quota",
        description: "Open demo quota panel",
        component: () => ({ render: () => ["Quota"], invalidate() {} }),
    });

    const component = createFooterComponent(
        {
            cwd: "/tmp/demo",
            model: {
                provider: "openai",
                id: "gpt-5",
                name: "GPT-5",
                contextWindow: 128_000,
                providerDisplayName: "OpenAI",
            },
            getContextUsage: () => ({
                tokens: 1_000,
                contextWindow: 128_000,
                percent: 0.8,
            }),
        },
        {
            getGitBranch: () => "main",
            getExtensionStatuses: () => new Map(),
            onBranchChange: () => () => {},
        },
        () => "high",
        () => fakeTui.tui.requestRender(),
        DEFAULT_FOOTER_CONFIG,
        createRichTheme(),
        undefined,
        {
            tui: fakeTui.tui,
            interactiveMouse: true,
            onSlotClick(slot, anchor) {
                clicks.push({ slot, anchor });
            },
        },
    );

    try {
        const line = component.render(140)[0] ?? "";
        const plain = stripTerminalSequences(line);
        const quotaCol = plain.indexOf("80% quota");
        assert.equal(quotaCol > 0, true);

        const hoverRes = component.handleMouse(
            createMouseEvent({ x: quotaCol + 2, screenX: quotaCol + 2 }),
        );
        assert.deepEqual(hoverRes, { handled: true, render: true });
        assert.equal((component.render(140)[0] ?? "").includes("\u001b[48;2;"), true);

        const clickRes = component.handleMouse(
            createMouseEvent({
                type: "click",
                button: "left",
                x: quotaCol + 2,
                screenX: quotaCol + 2,
                screenY: 44,
            }),
        );
        assert.deepEqual(clickRes, { handled: true, render: true });
        assert.equal(clicks[0]?.slot, "demo.quota");
        assert.equal(clicks[0]?.anchor.col, quotaCol);

        // Clearing action makes slot non-interactive
        customSlot.setAction(undefined);
        component.render(140);
        assert.equal(
            component.handleMouse(createMouseEvent({ x: quotaCol + 2, screenX: quotaCol + 2 })),
            undefined,
        );

        // Custom slot shortcut registration uses slot description
        customSlot.setAction({
            description: "Open demo quota panel",
            onActivate() {},
        });
        const registered: Array<{ shortcut: string; description?: string }> = [];
        registerFooterPickerShortcuts(
            {
                registerShortcut(shortcut, options) {
                    registered.push({ shortcut, description: options.description });
                },
            },
            {
                path: null,
                branch: null,
                provider: null,
                model: null,
                thinking: null,
                context: null,
                "demo.quota": "alt+q",
            },
            () => {},
        );

        assert.deepEqual(registered, [{ shortcut: "alt+q", description: "Open demo quota panel" }]);
    } finally {
        component.dispose();
        customSlot.dispose();
    }
});
