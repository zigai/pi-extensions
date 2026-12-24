import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { beforeEach, describe, test } from "vitest";

import { assistantMessageRuntime } from "../src/assistant-message-runtime.ts";
import { installResponseRendering } from "../src/response-rendering.ts";
import { markFencesHidden } from "../src/markdown-rendering.ts";

const identity = (text: string): string => text;
const markdownTheme = {
    heading: identity,
    link: identity,
    linkUrl: identity,
    code: identity,
    codeBlock: identity,
    codeBlockBorder: identity,
    quote: identity,
    quoteBorder: identity,
    hr: identity,
    listBullet: identity,
    bold: identity,
    italic: identity,
    strikethrough: identity,
    underline: identity,
} satisfies MarkdownTheme;

// The public root export is the identity Pi virtualizes to its live UI bundle.
const componentValue = assistantMessageRuntime.parse(
    await import("@earendil-works/pi-coding-agent"),
);
if (componentValue === undefined) assert.fail("missing assistant message component");

const AssistantMessageComponent = componentValue;
const assistantMessagePrototype = componentValue.prototype;
const originalAssistantRender = assistantMessagePrototype.render;
const originalAssistantUpdateContent = assistantMessagePrototype.updateContent;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC_REGEX = new RegExp(`${ESC}\\][^${BEL}]*${BEL}`, "g");
const CSI_REGEX = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

function stripAnsi(text: string): string {
    return text.replace(OSC_REGEX, "").replace(CSI_REGEX, "");
}

function renderPlainLines(markdown: string): string[] {
    return new Markdown(markdown, 1, 0, markdownTheme).render(120).map((line) => line.trim());
}

function renderVisibleLines(markdown: string, theme: MarkdownTheme): string[] {
    return new Markdown(markdown, 1, 0, theme).render(80).map((line) => stripAnsi(line).trim());
}

// Level 1-2 headings need style detection because Pi strips their `#` prefix.
const boldHeadingTheme: MarkdownTheme = {
    ...markdownTheme,
    heading: (text: string) => `\x1b[1m${text}\x1b[22m`,
};

const colorHeadingTheme: MarkdownTheme = {
    ...markdownTheme,
    heading: (text: string) => `\x1b[38;5;99m${text}\x1b[39m`,
};

const inlineBoldTheme: MarkdownTheme = {
    ...markdownTheme,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};

const codeColorTheme: MarkdownTheme = {
    ...markdownTheme,
    heading: (text: string) => `\x1b[38;5;99m${text}\x1b[39m`,
    code: (text: string) => `\x1b[38;5;215m${text}\x1b[39m`,
};

const colorHeadingBoldTheme: MarkdownTheme = {
    ...markdownTheme,
    heading: (text: string) => `\x1b[38;5;99m${text}\x1b[39m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};

const italicTheme: MarkdownTheme = {
    ...markdownTheme,
    italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
};

describe("Markdown formatting", () => {
    beforeEach(async () => {
        const originalPiFlag = process.env.PI_CODING_AGENT;
        process.env.PI_CODING_AGENT = "true";
        try {
            const handle = await installResponseRendering();

            return () => handle.dispose();
        } finally {
            if (originalPiFlag === undefined) delete process.env.PI_CODING_AGENT;
            else process.env.PI_CODING_AGENT = originalPiFlag;
        }
    });

    test("preserves the separator before a long rendered Markdown heading", () => {
        const lines = renderPlainLines(
            [
                "The standards prefer modules that own one cohesive concept/seam.",
                "",
                "### 2. Replace string diagnostics with structured diagnostics",
            ].join("\n"),
        );

        assert.deepEqual(lines, [
            "The standards prefer modules that own one cohesive concept/seam.",
            "",
            "### 2. Replace string diagnostics with structured diagnostics",
        ]);
    });

    test("still collapses blank lines between plain paragraph lines", () => {
        const lines = renderPlainLines(
            ["First paragraph sentence.", "", "Second paragraph sentence."].join("\n"),
        );

        assert.deepEqual(lines, ["First paragraph sentence.", "Second paragraph sentence."]);
    });

    test("preserves the blank line after a rendered Markdown table", () => {
        const lines = renderVisibleLines(
            [
                "| Layer | Uniform? |",
                "|-------|----------|",
                "| Wire protocol | Yes |",
                "| Adapter import | Yes |",
                "",
                "So you're right on the architecture.",
            ].join("\n"),
            markdownTheme,
        );

        const tableBottomIndex = lines.findIndex((line) => line.startsWith("└"));
        assert.ok(tableBottomIndex >= 0, "expected a rendered table bottom border");
        assert.equal(lines[tableBottomIndex + 1], "");
        assert.equal(lines[tableBottomIndex + 2], "So you're right on the architecture.");
    });

    test("preserves the blank line before a rendered Markdown table", () => {
        const lines = renderVisibleLines(
            ["So the split is:", "", "| A | B |", "|---|---|", "| 1 | 2 |"].join("\n"),
            markdownTheme,
        );

        assert.equal(lines[0], "So the split is:");
        assert.equal(lines[1], "");
        assert.ok(lines[2].startsWith("┌"), "expected a rendered table top border");
    });

    test.each([
        {
            title: "preserves blanks around a styled level-2 heading without # prefix",
            markdownHeading: "## Release readiness?",
            renderedHeading: "Release readiness?",
            theme: boldHeadingTheme,
        },
        {
            title: "detects color-only heading styles",
            markdownHeading: "## Rollout status?",
            renderedHeading: "Rollout status?",
            theme: colorHeadingTheme,
        },
        {
            title: "preserves blanks around an inline-code level-2 heading without # prefix",
            markdownHeading: "## `render()` behavior?",
            renderedHeading: "render() behavior?",
            theme: codeColorTheme,
        },
        {
            title: "preserves blanks around a bold level-2 heading without # prefix",
            markdownHeading: "## **API compatibility?**",
            renderedHeading: "API compatibility?",
            theme: colorHeadingBoldTheme,
        },
    ])("$title", ({ markdownHeading, renderedHeading, theme }) => {
        const beforeHeading = "The summary starts with a short lead-in.";
        const afterHeading = "The next paragraph should stay visually separated.";
        const lines = renderVisibleLines(
            [beforeHeading, "", markdownHeading, "", afterHeading].join("\n"),
            theme,
        );

        assert.deepEqual(lines, [beforeHeading, "", renderedHeading, "", afterHeading]);
    });

    test("collapses blanks around a fully-bold standalone line (not a heading)", () => {
        const lines = renderVisibleLines(
            ["Intro paragraph.", "", "**Bold Title?**", "", "Body paragraph."].join("\n"),
            inlineBoldTheme,
        );

        assert.deepEqual(lines, ["Intro paragraph.", "Bold Title?", "Body paragraph."]);
    });

    test("does not treat a standalone inline-code line as a heading", () => {
        const lines = renderVisibleLines(
            [
                "I also saved these commands to:",
                "",
                "`examples/console-rendering/recordings/playback-commands.txt`",
                "",
                "I skipped 02 and 05 because they were intentionally not implemented.",
            ].join("\n"),
            codeColorTheme,
        );

        assert.deepEqual(lines, [
            "I also saved these commands to:",
            "",
            "examples/console-rendering/recordings/playback-commands.txt",
            "I skipped 02 and 05 because they were intentionally not implemented.",
        ]);
    });

    test("does not treat a paragraph with inline bold as a heading", () => {
        const lines = renderVisibleLines(
            ["A paragraph with a **bold word** inside.", "", "Next paragraph."].join("\n"),
            inlineBoldTheme,
        );

        assert.deepEqual(lines, ["A paragraph with a bold word inside.", "Next paragraph."]);
    });

    test("does not treat a fully-italic line as a heading (thinking trace)", () => {
        const lines = renderVisibleLines(
            [
                "First plain paragraph.",
                "",
                "*Italic standalone line.*",
                "",
                "Second plain paragraph.",
            ].join("\n"),
            italicTheme,
        );

        assert.deepEqual(lines, [
            "First plain paragraph.",
            "Italic standalone line.",
            "Second plain paragraph.",
        ]);
    });

    test("reuses unchanged Markdown formatting without resolving heading styles again", () => {
        let headingCalls = 0;
        const theme: MarkdownTheme = {
            ...markdownTheme,
            heading(text) {
                headingCalls += 1;
                return `\u001b[1m${text}\u001b[22m`;
            },
        };
        const component = new Markdown("## Sample heading\n\nA sample paragraph.", 1, 0, theme);
        const initial = component.render(80);
        assert.ok(initial.some((line) => stripAnsi(line).includes("Sample heading")));
        const initialCalls = headingCalls;
        assert.deepEqual(component.render(80), initial);
        assert.equal(headingCalls, initialCalls);
    });

    test("updates fence visibility after an unchanged Markdown frame was cached", () => {
        const component = new Markdown("```ts\nconst sample = 3;\n```", 1, 0, markdownTheme);
        assert.ok(component.render(80).some((line) => stripAnsi(line).trim().startsWith("```")));
        markFencesHidden(component);
        const hidden = component.render(80);
        assert.equal(
            hidden.some((line) => stripAnsi(line).trim().startsWith("```")),
            false,
        );
        assert.ok(hidden.some((line) => stripAnsi(line).includes("const sample = 3;")));
    });
});

test("assistant message updates render through the patch and shutdown restores its lifecycle", async ({
    onTestFinished,
}) => {
    const handle = await installResponseRendering();
    const originalPiFlag = process.env.PI_CODING_AGENT;
    process.env.PI_CODING_AGENT = "true";
    onTestFinished(() => {
        handle.dispose();

        if (originalPiFlag === undefined) delete process.env.PI_CODING_AGENT;
        else process.env.PI_CODING_AGENT = originalPiFlag;
    });

    const prototype = assistantMessagePrototype;
    const patchedRender = prototype.render;
    const patchedUpdateContent = prototype.updateContent;
    assert.notEqual(patchedRender, originalAssistantRender);
    assert.notEqual(patchedUpdateContent, originalAssistantUpdateContent);
    const message = {
        role: "assistant",
        content: [{ type: "text", text: "*Intro:*\n\n```ts\nconst value = 1;\n```" }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-5",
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
    } satisfies AssistantMessage;
    const component = new AssistantMessageComponent(message, false, italicTheme, "Thinking", 0);

    const firstRender = component.render(80);
    assert.deepEqual(
        firstRender.map((line) => stripAnsi(line).trim()),
        ["", "Intro:", "const value = 1;"],
    );
    assert.equal(
        firstRender.some((line) => line.includes("```")),
        false,
    );
    assert.equal(
        firstRender.some((line) => line.includes(`${ESC}[3m`)),
        false,
    );
    assert.equal(
        firstRender.some((line) => line.includes(`${ESC}[23m`)),
        false,
    );

    component.updateContent({
        ...message,
        content: [{ type: "text", text: "Updated paragraph.\n\n## Updated heading" }],
    });

    assert.deepEqual(
        component.render(80).map((line) => stripAnsi(line).trim()),
        ["", "Updated paragraph.", "", "Updated heading"],
    );

    component.updateContent({
        ...message,
        content: [{ type: "text", text: "Before shutdown.\n\n```ts\nconst restored = true;\n```" }],
    });

    assert.equal(
        component.render(80).some((line) => line.includes("```")),
        false,
    );

    handle.dispose();
    assert.equal(prototype.render, originalAssistantRender);
    assert.equal(prototype.updateContent, originalAssistantUpdateContent);
    assert.equal(
        component.render(80).some((line) => line.includes("```")),
        true,
    );

    const restoredComponent = new AssistantMessageComponent(
        {
            ...message,
            content: [
                {
                    type: "text",
                    text: "*Restored italic.*\n\n```ts\nconst restored = true;\n```",
                },
            ],
        },
        false,
        italicTheme,
        "Thinking",
        0,
    );
    const restoredRender = restoredComponent.render(80);
    assert.equal(
        restoredRender.some((line) => line.includes("```")),
        true,
    );
    assert.equal(
        restoredRender.some((line) => line.includes(`${ESC}[3m`)),
        true,
    );
});

test("installResponseRendering accepts and exposes the pre-round shared patch record", async ({
    onTestFinished,
}) => {
    const patchKey = Symbol.for("zigai.pi-ui-tweaks.markdown-fences-patched");

    type SharedPatchHandle = { dispose(): void };

    type SharedPatchRecord = {
        owners: Set<symbol>;
        markdownRenderPatch?: SharedPatchHandle;
        markdownInvalidatePatch?: SharedPatchHandle;
        markdownSetTextPatch?: SharedPatchHandle;
        foreignMarkdownHandles: WeakMap<object, SharedPatchHandle>;
        foreignMarkdownRefs: Set<WeakRef<object>>;
        foreignMarkdownRegistry: FinalizationRegistry<WeakRef<object>>;
        assistantRenderPatch?: SharedPatchHandle;
        assistantUpdatePatch?: SharedPatchHandle;
    };

    const globalState: typeof globalThis & { [patchKey]?: SharedPatchRecord } = globalThis;
    const readSlot = (): SharedPatchRecord | undefined => globalState[patchKey];
    const previous = readSlot();
    onTestFinished(() => {
        if (previous === undefined) delete globalState[patchKey];
        else globalState[patchKey] = previous;
    });

    const olderOwner = Symbol("older-owner");
    let disposedCount = 0;
    const makeHandle = (): SharedPatchHandle => ({
        dispose() {
            disposedCount += 1;
        },
    });
    const olderRecord: SharedPatchRecord = {
        owners: new Set<symbol>([olderOwner]),
        markdownRenderPatch: makeHandle(),
        markdownInvalidatePatch: makeHandle(),
        markdownSetTextPatch: makeHandle(),
        foreignMarkdownHandles: new WeakMap(),
        foreignMarkdownRefs: new Set(),
        foreignMarkdownRegistry: new FinalizationRegistry(() => {}),
        assistantRenderPatch: makeHandle(),
        assistantUpdatePatch: makeHandle(),
    };

    globalState[patchKey] = olderRecord;

    const sharedHandle = await installResponseRendering();
    assert.equal(olderRecord.owners.size, 2);
    sharedHandle.dispose();
    assert.equal(olderRecord.owners.size, 1);
    assert.equal(disposedCount, 0);
    assert.equal(readSlot(), olderRecord);
    olderRecord.owners.clear();
    const lastHandle = await installResponseRendering();
    lastHandle.dispose();
    assert.equal(disposedCount, 5);
    assert.equal(readSlot(), undefined);
    const freshHandle = await installResponseRendering();
    const stored = readSlot();
    if (stored === undefined) assert.fail("expected shared patch record on globalThis");

    for (const key of [
        "owners",
        "markdownRenderPatch",
        "markdownInvalidatePatch",
        "markdownSetTextPatch",
        "foreignMarkdownHandles",
        "foreignMarkdownRefs",
        "foreignMarkdownRegistry",
        "assistantRenderPatch",
        "assistantUpdatePatch",
    ] as const) {
        assert.ok(key in stored, `missing shared patch field ${key}`);
    }

    freshHandle.dispose();
    assert.equal(readSlot(), undefined);
});
