import { stripVTControlCharacters } from "node:util";
import {
    initTheme,
    getMarkdownTheme,
    AssistantMessageComponent,
    ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
    Container,
    HStack,
    Text,
    TuiMainScreen,
    VStack,
    type Component,
} from "@earendil-works/pi-tui";
import {
    TRANSCRIPT_PRESENTATION,
    prepareTranscriptPresentation,
} from "@zigai/pi-extension-internals";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { configureAssistantSeparatorPatch } from "../../src/pi/patches/assistant-separator.ts";
import { VirtualTerminal } from "../support/virtual-terminal.ts";

const ASSISTANT_SEPARATOR_RENDER_KEY = Symbol.for("zigai.pi-glowup.assistant-separator.render");

type FakeAssistantContent = AssistantMessage["content"][number];

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
    return {
        role: "assistant",
        content,
        api: "anthropic",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
    };
}

type FakeAssistantInstance = {
    readonly hasToolCalls?: boolean;
    readonly contentContainer?: Container;
    [ASSISTANT_SEPARATOR_RENDER_KEY]?: boolean;
};

type FakeAssistantPrototype = {
    render(this: FakeAssistantInstance, width: number): string[];

    updateContent?(
        this: FakeAssistantInstance,
        message: AssistantMessage,
        isStreaming?: boolean,
    ): void;
};

type FakeContainerPrototype = {
    readonly children: Component[];
    render(width: number): string[];
};

function installAssistantSeparatorPatch(prototype: FakeAssistantPrototype): void {
    configureAssistantSeparatorPatch(true, prototype);
}

class LabelComponent implements Component {
    constructor(private readonly label: string) {}

    render(_width: number): string[] {
        return [this.label];
    }

    invalidate(): void {}
}

function createPrototype(lines: readonly string[] = ["assistant text"]): FakeAssistantPrototype {
    return {
        render(_width: number): string[] {
            return [...lines];
        },
    };
}

function isVisibleContent(content: FakeAssistantContent): boolean {
    if (content.type === "text") {
        return content.text.trim() !== "";
    }

    if (content.type === "thinking") {
        return content.thinking.trim() !== "";
    }

    return false;
}

function createPrototypeWithContentUpdates(): FakeAssistantPrototype {
    return {
        render(_width: number): string[] {
            return [];
        },
        updateContent(message: AssistantMessage): void {
            if (message.content.some(isVisibleContent)) {
                this.contentContainer?.addChild(new LabelComponent("initial-spacer"));
            }

            for (const [index, content] of message.content.entries()) {
                if (content.type === "text" && content.text.trim() !== "") {
                    this.contentContainer?.addChild(new LabelComponent(`text:${content.text}`));

                    continue;
                }

                if (content.type === "thinking" && content.thinking.trim() !== "") {
                    this.contentContainer?.addChild(
                        new LabelComponent(`thinking:${content.thinking}`),
                    );

                    if (message.content.slice(index + 1).some(isVisibleContent)) {
                        this.contentContainer?.addChild(
                            new LabelComponent("after-thinking-spacer"),
                        );
                    }
                }
            }
        },
    };
}

describe("assistant separator patch", () => {
    it.each(["dark", "light"])(
        "uses a dimmed, non-bold theme rule color (%s)",
        async (themeName) => {
            initTheme(themeName);
            const prototype = createPrototype();
            const terminal = new VirtualTerminal(20, 10);
            installAssistantSeparatorPatch(prototype);
            try {
                const separator = prototype.render.call(
                    { [ASSISTANT_SEPARATOR_RENDER_KEY]: true },
                    6,
                )[1];
                expect(separator).toBeDefined();
                terminal.write(
                    `\u001b[1;35m${separator}\r\n${getMarkdownTheme().hr("reference")}\r\nafter`,
                );
                await terminal.settle(0);
                const rule = terminal.requireRowContaining("──────");
                const reference = terminal.requireRowContaining("reference").cells[0];
                expect(reference).toBeDefined();

                for (const cell of rule.cells.slice(0, 6)) {
                    expect(cell.foreground).toBe(reference?.foreground);
                    expect(cell.isForegroundDefault).toBe(false);
                    expect(cell.isDim).toBe(true);
                    expect(cell.isBold).toBe(false);
                }

                const after = terminal.requireRowContaining("after").cells[0];
                expect(after?.isBold).toBe(false);
                expect(after?.isDim).toBe(false);
                expect(after?.isForegroundDefault).toBe(true);
            } finally {
                configureAssistantSeparatorPatch(false, prototype);
                terminal.dispose();
            }
        },
    );

    it("separates restored tool history constructed before activation", () => {
        initTheme("dark");
        configureAssistantSeparatorPatch(false);
        const chat = new Container();
        const terminal = new VirtualTerminal(20, 10);
        const tool = new ToolExecutionComponent(
            "sample",
            "completed-sample",
            {},
            undefined,
            { renderCall: () => new Text("completed tool", 0, 0) },
            new TuiMainScreen(terminal),
            "/generic",
        );
        const reply = new AssistantMessageComponent(
            assistantMessage([{ type: "text", text: "next reply" }]),
        );
        chat.addChild(tool);
        chat.addChild(reply);
        try {
            configureAssistantSeparatorPatch(true);
            const lines = chat.render(20).map((line) => stripVTControlCharacters(line).trimEnd());
            expect(lines.slice(lines.indexOf(" next reply") - 3)).toEqual([
                "",
                "────────────────────",
                "",
                " next reply",
            ]);
        } finally {
            configureAssistantSeparatorPatch(false);
        }
    });

    it.each([
        {
            name: "a final answer after reasoning",
            precededByTool: true,
            toolCall: false,
            expected: ["", "RULE", "", " weighing options", "", "RULE", "", " final answer"],
        },
        {
            name: "a narrated tool call",
            precededByTool: true,
            toolCall: true,
            expected: ["", "RULE", "", " weighing options", "", " final answer"],
        },
        {
            name: "an ordinary reply",
            precededByTool: false,
            toolCall: false,
            expected: ["", " weighing options", "", " final answer"],
        },
    ])("places separators around reasoning for $name", ({ precededByTool, toolCall, expected }) => {
        initTheme("dark");
        configureAssistantSeparatorPatch(true);
        const chat = new Container();
        const terminal = new VirtualTerminal(20, 10);

        const content: AssistantMessage["content"] = [
            { type: "thinking", thinking: "weighing options" },
            { type: "text", text: "final answer" },
        ];
        if (toolCall) content.push({ type: "toolCall", id: "call", name: "sample", arguments: {} });

        if (precededByTool)
            chat.addChild(
                new ToolExecutionComponent(
                    "sample",
                    "completed-sample",
                    {},
                    undefined,
                    { renderCall: () => new Text("completed tool", 0, 0) },
                    new TuiMainScreen(terminal),
                    "/generic",
                ),
            );

        const reply = new AssistantMessageComponent(assistantMessage(content));
        chat.addChild(reply);
        try {
            const lines = chat
                .render(20)
                .map((line) => stripVTControlCharacters(line).trimEnd())
                .map((line) => (line === "─".repeat(20) ? "RULE" : line));
            expect(lines.slice(-expected.length)).toEqual(expected);

            if (!precededByTool) expect(lines).toEqual(expected);
        } finally {
            configureAssistantSeparatorPatch(false);
            terminal.dispose();
        }
    });

    it.each([true, false])(
        "prepares separate transcript cards without rendering hidden native history (restored: %s)",
        (restored) => {
            initTheme("dark");
            configureAssistantSeparatorPatch(false);

            if (!restored) configureAssistantSeparatorPatch(true);

            const chat = new Container();
            const terminal = new VirtualTerminal(40, 20);
            const tool = new ToolExecutionComponent(
                "sample",
                "completed-sample",
                {},
                undefined,
                { renderCall: () => new Text("completed tool", 0, 0) },
                new TuiMainScreen(terminal),
                "/generic",
            );
            tool.updateResult(
                {
                    content: [{ type: "text", text: "first result\nlast result" }],
                    isError: false,
                },
                false,
            );
            tool.setExpanded(true);
            const reply = new AssistantMessageComponent(
                assistantMessage([{ type: "text", text: "next reply" }]),
            );
            chat.addChild(tool);
            chat.addChild(reply);
            const cards = new VStack(
                chat.children.map((component) => new HStack([{ component, grow: 1 }])),
            );
            const toolLines = tool.render(40);
            const renderNative = chat.render.bind(chat);
            chat.render = () => {
                throw new Error("Hidden native rendering is forbidden");
            };
            const renderCards = (): string[] => {
                prepareTranscriptPresentation(chat);

                return cards.render(40).map((line) => stripVTControlCharacters(line).trimEnd());
            };
            try {
                configureAssistantSeparatorPatch(true);
                const cold = renderCards();
                expect(cold).toContain("────────────────────────────────────────");
                expect(cold).toContain(" next reply");
                expect(cold.some((line) => line.includes("last result"))).toBe(true);
                renderNative(40);
                expect(renderCards()).toEqual(cold);
                expect(chat.children).toEqual([tool, reply]);
                expect(tool.render(40)).toEqual(toolLines);

                configureAssistantSeparatorPatch(false);
                expect(renderCards()).not.toContain("────────────────────────────────────────");
                configureAssistantSeparatorPatch(true);
                expect(renderCards()).toEqual(cold);
            } finally {
                chat.render = renderNative;
                configureAssistantSeparatorPatch(false);
            }
        },
    );

    it("preserves another source presentation provider when enabled and restored", () => {
        let preparations = 0;
        const container = {
            children: [],
            [TRANSCRIPT_PRESENTATION](): void {
                preparations += 1;
            },
            render(): never {
                throw new Error("Hidden native rendering is forbidden");
            },
        };
        const assistant = createPrototype();
        try {
            configureAssistantSeparatorPatch(true, assistant, container);
            prepareTranscriptPresentation(container);
            expect(preparations).toBe(1);
            configureAssistantSeparatorPatch(false, assistant, container);
            prepareTranscriptPresentation(container);
            expect(preparations).toBe(2);
        } finally {
            configureAssistantSeparatorPatch(false, assistant, container);
        }
    });

    it("does not add a separator before an ordinary assistant reply", () => {
        const prototype = createPrototype();
        installAssistantSeparatorPatch(prototype);

        expect(prototype.render.call({}, 6)).toEqual(["assistant text"]);
    });

    it("surrounds the separator with blank lines when marked after a tool", () => {
        const prototype = createPrototype();
        installAssistantSeparatorPatch(prototype);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([
            "",
            `\u001b[22m\u001b[2m${getMarkdownTheme().hr("──────")}\u001b[0m`,
            "",
            "assistant text",
        ]);
    });

    it("reuses Pi's existing leading blank line below a marked separator", () => {
        const prototype = createPrototype(["", "assistant text"]);
        installAssistantSeparatorPatch(prototype);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([
            "",
            `\u001b[22m\u001b[2m${getMarkdownTheme().hr("──────")}\u001b[0m`,
            "",
            "assistant text",
        ]);
    });

    it("keeps the separator within the current render width when content is wider", () => {
        const prototype = createPrototype(["short", "assistant content that exceeds local width"]);
        installAssistantSeparatorPatch(prototype);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)[1]).toBe(
            `\u001b[22m\u001b[2m${getMarkdownTheme().hr("──────")}\u001b[0m`,
        );
    });

    it("adds a blank line before thinking that follows assistant text with real AssistantMessageComponent", () => {
        initTheme("dark");
        configureAssistantSeparatorPatch(true);
        try {
            const component = new AssistantMessageComponent({
                role: "assistant",
                content: [
                    { type: "text", text: "normal update" },
                    { type: "thinking", thinking: "Considering probe implementation" },
                ],
                api: "anthropic",
                provider: "anthropic",
                model: "claude-3-5-sonnet",
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            });
            const lines = component.render(80);
            expect(lines.length).toBeGreaterThan(0);
            const textIndex = lines.findIndex((line) => line.includes("normal update"));
            const thinkingIndex = lines.findIndex((line) =>
                line.includes("Considering probe implementation"),
            );
            expect(textIndex).toBeGreaterThan(-1);
            expect(thinkingIndex).toBe(textIndex + 2);
            expect(stripVTControlCharacters(lines[textIndex + 1] ?? "missing").trim()).toBe("");
        } finally {
            configureAssistantSeparatorPatch(false);
        }
    });

    it("handles consecutive thinking blocks and text-to-thinking transitions in real AssistantMessageComponent", () => {
        initTheme("dark");
        configureAssistantSeparatorPatch(true);
        try {
            const component = new AssistantMessageComponent({
                role: "assistant",
                content: [
                    { type: "text", text: "text A" },
                    { type: "thinking", thinking: "thinking X" },
                    { type: "thinking", thinking: "" },
                    { type: "thinking", thinking: "thinking Y" },
                    { type: "text", text: "text B" },
                    { type: "thinking", thinking: "thinking Z" },
                ],
                api: "anthropic",
                provider: "anthropic",
                model: "claude-3-5-sonnet",
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            });

            const expected = [
                "",
                "text A",
                "",
                "thinking X",
                "",
                "thinking Y",
                "",
                "text B",
                "",
                "thinking Z",
            ];
            expect(
                component.render(80).map((line) => stripVTControlCharacters(line).trim()),
            ).toEqual(expected);

            component.invalidate();
            expect(
                component.render(80).map((line) => stripVTControlCharacters(line).trim()),
            ).toEqual(expected);

            component.setHideThinkingBlock(true);
            expect(
                component.render(80).map((line) => stripVTControlCharacters(line).trim()),
            ).toEqual(["", "text A", "", "Thinking...", "", "text B", "", "Thinking..."]);

            component.setHideThinkingBlock(false);
            expect(
                component.render(80).map((line) => stripVTControlCharacters(line).trim()),
            ).toEqual(expected);
        } finally {
            configureAssistantSeparatorPatch(false);
        }
    });

    it("forwards streaming state through active, containerless and disabled wrappers", () => {
        const received: Array<boolean | undefined> = [];
        const prototype: FakeAssistantPrototype = {
            render: () => [],
            updateContent(_message, isStreaming) {
                received.push(isStreaming);
            },
        };
        installAssistantSeparatorPatch(prototype);
        const instance = { contentContainer: new Container() };
        const message = assistantMessage([]);
        prototype.updateContent?.call(instance, message, true);
        prototype.updateContent?.call({}, message, false);

        // Retain the wrapper to exercise another extension's captured delegation after disable.
        const wrapped = prototype.updateContent?.bind(instance);
        configureAssistantSeparatorPatch(false, prototype);
        wrapped?.(message, true);
        expect(received).toEqual([true, false, true]);
    });

    it("delegates unchanged when the private content container is incompatible", () => {
        const instance = {
            contentContainer: {
                addChild() {
                    throw new Error("not a Container");
                },
            },
        };
        const received: Array<typeof instance> = [];
        const prototype = {
            updateContent(this: typeof instance, _message: AssistantMessage): void {
                received.push(this);
            },
        };
        configureAssistantSeparatorPatch(true, prototype);
        try {
            prototype.updateContent.call(instance, assistantMessage([]));
            expect(received).toEqual([instance]);
            expect(received[0]).toBe(instance);
        } finally {
            configureAssistantSeparatorPatch(false, prototype);
        }
    });

    it("restores the exact content-container method when an update fails", () => {
        const contentContainer = new Container();
        const failure = new Error("update failed");
        const instance = { contentContainer };
        const prototype = {
            updateContent(this: typeof instance, _message: AssistantMessage): void {
                expect(this).toBe(instance);
                this.contentContainer.addChild(new LabelComponent("before failure"));

                throw failure;
            },
        };
        configureAssistantSeparatorPatch(true, prototype);
        try {
            expect(() => prototype.updateContent.call(instance, assistantMessage([]))).toThrow(
                failure,
            );

            contentContainer.addChild(new LabelComponent("after failure"));
            expect(contentContainer.render(20)).toEqual(["before failure", "after failure"]);
        } finally {
            configureAssistantSeparatorPatch(false, prototype);
        }
    });

    it("renders one separator after repeat installation", () => {
        const prototype = createPrototype();

        installAssistantSeparatorPatch(prototype);
        installAssistantSeparatorPatch(prototype);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([
            "",
            `\u001b[22m\u001b[2m${getMarkdownTheme().hr("──────")}\u001b[0m`,
            "",
            "assistant text",
        ]);
    });

    it("stops adding separators and thinking spacing when disabled", () => {
        const prototype = createPrototypeWithContentUpdates();
        const containerPrototype: FakeContainerPrototype = {
            children: [],
            render(_width: number): string[] {
                return [];
            },
        };
        const message = assistantMessage([
            { type: "text", text: "first" },
            { type: "thinking", thinking: "next" },
        ]);
        configureAssistantSeparatorPatch(true, prototype, containerPrototype);
        const enabled = new Container();
        prototype.updateContent?.call({ contentContainer: enabled }, message);
        expect(enabled.render(20)).toContain("");
        configureAssistantSeparatorPatch(false, prototype, containerPrototype);

        const disabled = new Container();
        prototype.updateContent?.call({ contentContainer: disabled }, message);
        expect(disabled.render(20)).toEqual(["initial-spacer", "text:first", "thinking:next"]);
        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([]);
    });

    it("does not clobber assistant and chat wrappers installed later", () => {
        const prototype = createPrototypeWithContentUpdates();
        const containerPrototype: FakeContainerPrototype = {
            children: [new LabelComponent("child")],
            render(width: number): string[] {
                return this.children.flatMap((child) => child.render(width));
            },
        };
        configureAssistantSeparatorPatch(true, prototype, containerPrototype);
        const patchedPrototype: FakeAssistantPrototype = { ...prototype };
        const patchedContainerPrototype: FakeContainerPrototype = { ...containerPrototype };
        const patchedRenderDescriptor = Object.getOwnPropertyDescriptor(prototype, "render");
        const patchedChatRenderDescriptor = Object.getOwnPropertyDescriptor(
            containerPrototype,
            "render",
        );
        if (patchedRenderDescriptor === undefined || patchedChatRenderDescriptor === undefined) {
            throw new Error("expected Glowup assistant wrappers");
        }

        Object.defineProperty(patchedPrototype, "render", patchedRenderDescriptor);
        Object.defineProperty(patchedContainerPrototype, "render", patchedChatRenderDescriptor);
        prototype.render = function renderWithLaterWrapper(
            this: FakeAssistantInstance,
            width: number,
        ): string[] {
            return ["foreign", ...patchedPrototype.render.call(this, width)];
        };
        containerPrototype.render = function renderWithLaterChatWrapper(
            this: FakeContainerPrototype,
            width: number,
        ): string[] {
            return ["foreign-chat", ...patchedContainerPrototype.render.call(this, width)];
        };
        configureAssistantSeparatorPatch(false, prototype, containerPrototype);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([
            "foreign",
        ]);

        expect(containerPrototype.render(20)).toEqual(["foreign-chat", "child"]);

        configureAssistantSeparatorPatch(true, prototype, containerPrototype);
        const contentContainer = new Container();
        prototype.updateContent?.call(
            { contentContainer },
            assistantMessage([
                { type: "text", text: "first" },
                { type: "thinking", thinking: "next" },
            ]),
        );

        expect(contentContainer.render(20)).toEqual([
            "initial-spacer",
            "text:first",
            "",
            "thinking:next",
        ]);

        expect(prototype.render.call({ [ASSISTANT_SEPARATOR_RENDER_KEY]: true }, 6)).toEqual([
            "foreign",
        ]);

        configureAssistantSeparatorPatch(false, prototype, containerPrototype);
    });
});
