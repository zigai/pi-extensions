import { describe, expect, it, vi, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
    configureRenderDiagnostics,
    diagnosticCodeHash,
} from "../../src/diagnostics/render-events.ts";
import type { DebugLogFields } from "../../src/diagnostics/logger.ts";
import { createCodeStreamStore } from "../../src/rendering/streaming/code-stream.ts";
import {
    disposeSyntaxHighlighting,
    initializeSyntaxHighlighting,
} from "../../src/rendering/syntax/highlighter.ts";
import { createCodemodePreview } from "../../src/tools/external/codemode.ts";
import {
    createCommandScriptFormatter,
    parseScriptFormatterCommandsValue,
    type ScriptBlockFormatter,
    type ScriptBlockFormatterInput,
    type ScriptBlockFormatterOptions,
} from "../../src/tools/built-in/bash/formatter.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { jsonValueParser, type JsonValue } from "../../src/json-value.ts";
import type { GlowupRenderTheme } from "../../src/rendering/theme.ts";
import {
    call,
    code,
    empty,
    list,
    mutation,
    output,
    stack,
    summary,
    text,
    type GlowupNode,
    type GlowupRenderer,
    GLOWUP_RENDERING_PROPERTY,
} from "../../src/tools/protocol/contract.ts";
import {
    createThirdPartyToolRenderer,
    hasGlowupRenderingAdapter,
    parsePreservedThirdPartyToolNames,
    shouldPreserveThirdPartyToolRenderer,
} from "../../src/tools/renderers.ts";

const plainTheme: GlowupRenderTheme = {
    fg(token: string, text: string): string {
        return token === "accent" ? `<accent>${text}</accent>` : text;
    },
    bg(_token: string, text: string): string {
        return text;
    },
    bold(text: string): string {
        return text;
    },
};

const styledTheme: GlowupRenderTheme = {
    fg(token: string, text: string): string {
        return token === "accent"
            ? `<accent>${text}</accent>`
            : token === "error"
              ? `<error>${text}</error>`
              : text;
    },
    bg(_token: string, text: string): string {
        return text;
    },
    bold(text: string): string {
        return `<b>${text}</b>`;
    },
};

describe("opaque owner parser values", () => {
    it.each([null, new Map([["count", 3n]]), new Set([new Date(0)])])(
        "passes parser-owned values to both render hooks",
        (parsed) => {
            const received: unknown[] = [];
            const adapter: GlowupRenderer<typeof parsed, typeof parsed> = {
                version: 3,
                parseArgs: () => parsed,
                parseResult: () => parsed,
                renderCall(args) {
                    received.push(args);

                    return text("opaque call");
                },
                renderResult(result, context) {
                    received.push(result, context.args);

                    return text("opaque result");
                },
            };
            const renderer = createThirdPartyToolRenderer("opaque", undefined, {
                glowupRendering: adapter,
            });
            expect(
                renderer.renderCall({}, plainTheme, renderContext).render(80).join("\n"),
            ).toContain("opaque call");

            expect(
                renderer
                    .renderResult(
                        { content: [] },
                        { expanded: false, isPartial: false },
                        plainTheme,
                        renderContext,
                    )
                    .render(80)
                    .join("\n"),
            ).toContain("opaque result");

            expect(received).toHaveLength(3);

            for (const value of received) expect(value).toBe(parsed);
        },
    );
});

it("lets an opted-in protocol adapter expand its task list without expanding its result list", () => {
    const argsSchema = Type.Object({ tasks: Type.Array(Type.String()) });
    const resultSchema = Type.Object({
        details: Type.Object({ agents: Type.Array(Type.String()) }),
    });
    const adapter = {
        version: 3,
        independentExpansion: true,
        parseArgs(value: JsonValue) {
            try {
                return Value.Parse(argsSchema, value);
            } catch {
                return undefined;
            }
        },
        parseResult(value: JsonValue) {
            try {
                return Value.Parse(resultSchema, value);
            } catch {
                return undefined;
            }
        },
        renderCall(args: Static<typeof argsSchema>) {
            return call(
                { static: "Launch Agents" },
                {
                    body: list(args.tasks, { mode: "headTail", collapsedLines: 6 }),
                },
            );
        },
        renderResult(result: Static<typeof resultSchema>) {
            return list(result.details.agents, { mode: "headTail", collapsedLines: 8 });
        },
    } satisfies GlowupRenderer<Static<typeof argsSchema>, Static<typeof resultSchema>>;
    const renderer = createThirdPartyToolRenderer("subagent_spawn", undefined, {
        glowupRendering: adapter,
    });
    const tasks = Array.from({ length: 15 }, (_, index) =>
        index === 7 ? "TASK_MIDDLE_MARKER" : `task ${index}`,
    );
    const agents = Array.from({ length: 15 }, (_, index) =>
        index === 7 ? "AGENT_MIDDLE_MARKER" : `agent ${index}`,
    );

    const state = {};
    const context = {
        ...renderContext,
        args: { tasks },
        state,
        invalidate() {},
    };
    const result = { content: [], details: { agents } };
    const textOf = (section: "call" | "result", expanded = false): string =>
        section === "call"
            ? renderer
                  .renderCall({ tasks }, plainTheme, { ...context, expanded })
                  .render(80)
                  .join("\n")
            : renderer
                  .renderResult(result, { expanded, isPartial: false }, plainTheme, {
                      ...context,
                      expanded,
                  })
                  .render(80)
                  .join("\n");

    const click = (section: "call" | "result"): void => {
        const component =
            section === "call"
                ? renderer.renderCall({ tasks }, plainTheme, context)
                : renderer.renderResult(
                      result,
                      { expanded: false, isPartial: false },
                      plainTheme,
                      context,
                  );
        const height = component.render(80).length;
        component.handleMouse?.({
            type: "click",
            button: "left",
            x: 1,
            y: 0,
            screenX: 1,
            screenY: 0,
            width: 80,
            height,
            shift: false,
            alt: false,
            ctrl: false,
        });
    };

    expect(textOf("call")).not.toContain("TASK_MIDDLE_MARKER");
    expect(textOf("result")).not.toContain("AGENT_MIDDLE_MARKER");
    click("call");
    expect(textOf("call")).toContain("TASK_MIDDLE_MARKER");
    expect(textOf("result")).not.toContain("AGENT_MIDDLE_MARKER");
    click("result");
    expect(textOf("result")).toContain("AGENT_MIDDLE_MARKER");
    expect(textOf("call")).toContain("TASK_MIDDLE_MARKER");
    expect(textOf("call", true)).toContain("TASK_MIDDLE_MARKER");
    expect(textOf("result", true)).toContain("AGENT_MIDDLE_MARKER");
    expect(textOf("call")).not.toContain("TASK_MIDDLE_MARKER");
    expect(textOf("result")).not.toContain("AGENT_MIDDLE_MARKER");

    const shortResult = renderer.renderResult(
        { content: [], details: { agents: ["one agent"] } },
        { expanded: false, isPartial: false },
        plainTheme,
        context,
    );
    expect(shortResult.render(80).join("\n")).toContain("one agent");
    expect(shortResult.render(80).join("\n")).not.toMatch(/… \+\d+/u);
    expect(textOf("call")).not.toContain("TASK_MIDDLE_MARKER");
});

it("retains stack child rendering across widths and rebuilds themed children on invalidation", () => {
    let palette = "first";
    const theme: GlowupRenderTheme = {
        ...plainTheme,
        fg(_token, value) {
            return `${palette}:${value}`;
        },
    };
    const renderer = createThirdPartyToolRenderer("stack_owner", undefined, {
        glowupRendering: {
            version: 3,
            parseArgs: () => ({}),
            renderCall: () =>
                stack([
                    text({ kind: "text", text: "alpha", tone: "accent" }),
                    text({ kind: "text", text: "beta", tone: "accent" }),
                ]),
        },
    });
    const component = renderer.renderCall({}, theme, renderContext);
    expect(component.render(80).join("\n")).toContain("first:alpha");
    component.render(60);
    component.render(100);
    palette = "next";
    component.invalidate();
    const updated = component.render(80).join("\n");
    expect(updated).toContain("next:alpha");
    expect(updated).toContain("next:beta");
    expect(updated).not.toContain("first:");
});

const dbQueryArgsSchema = Type.Object({ sql: Type.String() });
const dbQueryResultSchema = Type.Object({
    details: Type.Optional(Type.Object({ rowCount: Type.Optional(Type.Number()) })),
});
const fixtureObjectSchema = Type.Object({});

type DbQueryArgs = Static<typeof dbQueryArgsSchema>;
type DbQueryResult = Static<typeof dbQueryResultSchema>;

function parseDbQueryArgs(value: JsonValue): DbQueryArgs | undefined {
    try {
        return Value.Parse(dbQueryArgsSchema, value);
    } catch {
        return undefined;
    }
}

function parseDbQueryResult(value: JsonValue): DbQueryResult | undefined {
    try {
        Value.Parse(fixtureObjectSchema, value);
    } catch {
        return undefined;
    }

    try {
        return Value.Parse(dbQueryResultSchema, value);
    } catch {
        return {};
    }
}

const renderContext = {
    args: {},
    toolCallId: "call-1",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
};

function createLifecycleRenderer(toolName: string) {
    return createThirdPartyToolRenderer(toolName, { labelMode: "lifecycle" });
}

function stripAccentStyle(text: string): string {
    return text.replaceAll("<accent>", "").replaceAll("</accent>", "");
}

function compactRenderedText(text: string): string {
    return text.replace(/[│└]/gu, " ").replace(/\s+/gu, " ");
}

function expectWellFormedLines(lines: readonly string[]): void {
    for (const line of lines) {
        expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
    }
}

describe("third-party tool renderers", () => {
    it("keeps every renderer family within tiny terminal widths", () => {
        const cases: ReadonlyArray<{ readonly toolName: string; readonly args: JsonValue }> = [
            { toolName: "agent_browser", args: { args: ["open", "https://example.com"] } },
            { toolName: "mcp", args: { connect: "chrome-devtools" } },
            { toolName: "mcp__docs__search", args: { query: "wide 世界" } },
            {
                toolName: "codemode",
                args: {
                    code: "const result = await tools.read({path: '/tmp/example'});\ntext(result);",
                },
            },
            { toolName: "finalize_plan", args: { markdown: "# Plan\n\nLong plan body" } },
            {
                toolName: "ask_user_question",
                args: {
                    questions: [
                        {
                            header: "Mode",
                            question: "Which mode should be selected?",
                            options: [{ label: "Safe", description: "Use safe mode" }],
                        },
                    ],
                },
            },
            { toolName: "get_goal", args: {} },
            { toolName: "Agent", args: { description: "Inspect renderer behavior" } },
            { toolName: "web_run", args: { search_query: [{ q: "latest Pi documentation" }] } },
            { toolName: "imagegen", args: { prompt: "long visual prompt ".repeat(30) } },
            { toolName: "view_image", args: { path: "/tmp/世界/very-long-preview-name.png" } },
            { toolName: "unknown_tool", args: { nested: { value: "hello 世界" } } },
        ];

        for (const testCase of cases) {
            const renderer = createThirdPartyToolRenderer(testCase.toolName, {
                labelMode: "lifecycle",
            });
            for (const width of [1, 8, 23, 50]) {
                const lines = renderer
                    .renderCall(testCase.args, plainTheme, renderContext)
                    .render(width);
                for (const line of lines) {
                    expect(
                        visibleWidth(stripAccentStyle(line)),
                        `${testCase.toolName} exceeded width ${width}`,
                    ).toBeLessThanOrEqual(width);
                }

                expectWellFormedLines(lines);
            }
        }
    });

    it("renders owner-provided semantic mutations as separate responsive file blocks", () => {
        const glowupRendering = {
            version: 3,
            parseArgs(value: JsonValue) {
                try {
                    return Value.Parse(Type.Object({}), value);
                } catch {
                    return undefined;
                }
            },
            renderCall() {
                return mutation(
                    { static: "Patch", running: "Patching", completed: "Patched" },
                    [
                        {
                            path: "src/a.ts",
                            lines: [
                                {
                                    kind: "addition" as const,
                                    text: "export const a = 1;",
                                    newLine: 1,
                                },
                            ],
                            added: 1,
                            removed: 0,
                        },
                        {
                            path: "src/b.ts",
                            lines: [
                                {
                                    kind: "deletion" as const,
                                    text: "export const b = 1;",
                                    oldLine: 1,
                                },
                                {
                                    kind: "addition" as const,
                                    text: "export const b = 2;",
                                    newLine: 1,
                                },
                            ],
                            added: 1,
                            removed: 1,
                        },
                    ],
                    {
                        patch:
                            "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n" +
                            "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export const b = 1;\n+export const b = 2;\n",
                    },
                );
            },
        } as const;
        const renderer = createThirdPartyToolRenderer(
            "apply_patch",
            { labelMode: "lifecycle" },
            { glowupRendering },
        );

        for (const width of [24, 80, 180]) {
            const lines = renderer.renderCall({}, plainTheme, renderContext).render(width);
            const rendered = stripAccentStyle(lines.join("\n"));
            expect(rendered.match(/Patch(?:ing|ed)/gu)).toHaveLength(2);
            expect(rendered).not.toContain('{"files"');

            for (const line of lines) {
                expect(visibleWidth(stripAccentStyle(line))).toBeLessThanOrEqual(width);
            }
        }

        for (const width of [80, 180]) {
            const rendered = stripAccentStyle(
                renderer.renderCall({}, plainTheme, renderContext).render(width).join("\n"),
            );
            expect(rendered).toContain("src/a.ts");
            expect(rendered).toContain("src/b.ts");
        }
    });

    it("settles a mutation call after its renderer instance is replaced", () => {
        const node = mutation({ static: "Patch" }, [
            {
                path: "src/retained.ts",
                lines: [{ kind: "addition", text: "const retained = true;", newLine: 1 }],
                added: 1,
                removed: 0,
            },
        ]);
        const adapter = {
            version: 3,
            parseArgs: () => true,
            parseResult: () => true,
            renderCall: () => node,
            renderResult: () => node,
        } satisfies GlowupRenderer<boolean, boolean>;
        const definition = { glowupRendering: adapter };
        const first = createThirdPartyToolRenderer("owner_tool", undefined, definition);
        const context = { ...renderContext, toolCallId: "retained-call", args: {} };
        const callComponent = first.renderCall({}, plainTheme, context);
        expect(callComponent.render(100).join("\n")).toContain("src/retained.ts");
        const replacement = createThirdPartyToolRenderer("owner_tool", undefined, definition);
        const resultComponent = replacement.renderResult(
            { content: [] },
            { expanded: false, isPartial: false },
            plainTheme,
            context,
        );
        expect(callComponent.render(100)).toEqual([]);
        expect(resultComponent.render(100).join("\n")).toContain("src/retained.ts");
    });

    it("uses passive glowupRendering adapters when present", () => {
        const rendering = {
            version: 3,
            parseArgs: parseDbQueryArgs,
            parseResult: parseDbQueryResult,
            renderCall(args) {
                return call({ static: "DB Query" }, { body: text(args.sql) });
            },
            renderResult(result) {
                return output(`${result.details?.rowCount ?? 0} rows`, {
                    preview: { mode: "head" },
                });
            },
        } satisfies GlowupRenderer<DbQueryArgs, DbQueryResult>;
        const renderer = createThirdPartyToolRenderer("db_query", undefined, {
            [GLOWUP_RENDERING_PROPERTY]: rendering,
        });

        expect(hasGlowupRenderingAdapter({ [GLOWUP_RENDERING_PROPERTY]: rendering })).toBe(true);
        expect(
            renderer
                .renderCall({ sql: "select * from users" }, plainTheme, renderContext)
                .render(120)
                .join("\n"),
        ).toContain("DB Query select * from users");

        expect(
            renderer
                .renderResult(
                    { content: [], details: { rowCount: 3 } },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    { ...renderContext, args: { sql: "select * from users" } },
                )
                .render(120)
                .join("\n"),
        ).toContain("3 rows");
    });

    it("renders the complete public protocol composition through an owner adapter", () => {
        const rendering = {
            version: 3,
            parseArgs(value: JsonValue) {
                return jsonValueParser.parse(value);
            },
            parseResult(value: JsonValue) {
                try {
                    return Value.Parse(fixtureObjectSchema, value);
                } catch {
                    return undefined;
                }
            },
            renderCall() {
                return call(
                    {
                        static: "Protocol Tool",
                        running: "Running Protocol Tool",
                        completed: "Ran Protocol Tool",
                    },
                    {
                        body: stack([
                            summary([
                                {
                                    label: { kind: "text", text: "Rows", tone: "muted" },
                                    value: {
                                        kind: "text",
                                        text: "3",
                                        tone: "success",
                                        bold: true,
                                    },
                                },
                            ]),
                            code("const value = 3;", {
                                title: { kind: "text", text: "query.ts", tone: "path" },
                                syntax: { language: "typescript", path: "query.ts" },
                                preview: { mode: "head", collapsedLines: 2, expandedLines: 20 },
                            }),
                            list(
                                [
                                    "first row",
                                    text({ kind: "text", text: "second row", tone: "accent" }),
                                    { kind: "text", text: "third row", tone: "error", bold: true },
                                ],
                                { collapsedLines: 3, expandable: false },
                            ),
                            empty(),
                        ]),
                    },
                );
            },
            renderResult() {
                return output(undefined, { noOutputLabel: "No additional output" });
            },
        } satisfies GlowupRenderer;
        const renderer = createThirdPartyToolRenderer(
            "protocol_tool",
            { labelMode: "lifecycle" },
            { [GLOWUP_RENDERING_PROPERTY]: rendering },
        );

        const callLines = renderer.renderCall({}, styledTheme, renderContext).render(100);
        const callText = compactRenderedText(callLines.join("\n"));
        const resultText = renderer
            .renderResult(
                { content: [] },
                { expanded: false, isPartial: false },
                styledTheme,
                renderContext,
            )
            .render(100)
            .join("\n");

        expect(callText).toContain("Ran Protocol Tool");
        expect(callText).toContain("Rows → <b>3</b>");
        expect(callText).toContain("query.ts");
        expect(callText).toContain("const value = 3;");
        expect(callText).toContain("first row");
        expect(callText).toContain("<accent>second row</accent>");
        expect(callText).toContain("<b><error>third row</error></b>");
        expect(resultText).toContain("No additional output");

        for (const width of [1, 20, 100]) {
            const lines = renderer.renderCall({}, styledTheme, renderContext).render(width);
            for (const line of lines) {
                expect(visibleWidth(stripAccentStyle(line))).toBeLessThanOrEqual(width);
            }
        }
    });

    it("preserves plain list nodes while styling direct and wrapped inline forms", () => {
        const theme: GlowupRenderTheme = {
            ...styledTheme,
            fg(token, value) {
                return `<${token}>${value}</${token}>`;
            },
        };
        const renderer = createThirdPartyToolRenderer("list_tool", undefined, {
            glowupRendering: {
                version: 3,
                parseArgs: jsonValueParser.parse.bind(jsonValueParser),
                renderCall: () =>
                    list([
                        "plain string",
                        text("plain node"),
                        { kind: "text", text: "direct", tone: "accent", bold: true },
                        text({ kind: "text", text: "wrapped", tone: "accent", bold: true }),
                    ]),
            },
        });
        const rendered = renderer.renderCall({}, theme, renderContext).render(500).join("\n");
        expect(rendered).toContain("• plain string");
        expect(rendered).toContain("• plain node");
        expect(rendered).not.toContain("<toolTitle>plain node</toolTitle>");
        expect(rendered).toContain("<b><accent>direct</accent></b>");
        expect(rendered).toContain("<b><accent>wrapped</accent></b>");
    });

    it("falls back when an owner adapter returns a malformed node", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool", undefined, {
            [GLOWUP_RENDERING_PROPERTY]: {
                version: 3,
                parseArgs(value: JsonValue) {
                    return jsonValueParser.parse(value);
                },
                renderCall() {
                    return { kind: "text", text: 42 };
                },
            },
        });

        const rendered = renderer
            .renderCall({ action: "fallback" }, plainTheme, renderContext)
            .render(100)
            .join("\n");

        expect(rendered).toContain("custom_tool");
        expect(rendered).toContain('"action": "fallback"');
    });

    it("falls back when owner argument and result parsers fail", () => {
        const callRenderer = createThirdPartyToolRenderer("call_parser_tool", undefined, {
            [GLOWUP_RENDERING_PROPERTY]: {
                version: 3,
                parseArgs() {
                    throw new Error("invalid arguments");
                },
                renderCall() {
                    return call({ static: "Owner Call" });
                },
            },
        });
        const resultRenderer = createThirdPartyToolRenderer("result_parser_tool", undefined, {
            [GLOWUP_RENDERING_PROPERTY]: {
                version: 3,
                parseArgs(value: JsonValue) {
                    return jsonValueParser.parse(value);
                },
                parseResult() {
                    throw new Error("invalid result");
                },
                renderResult() {
                    return output("owner output");
                },
            },
        });

        const callText = callRenderer
            .renderCall({ action: "fallback" }, plainTheme, renderContext)
            .render(100)
            .join("\n");
        const resultText = resultRenderer
            .renderResult(
                { content: [{ type: "text", text: "fallback output" }] },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(100)
            .join("\n");

        expect(callText).toContain("call_parser_tool");
        expect(callText).not.toContain("Owner Call");
        expect(resultText).toContain("fallback output");
        expect(resultText).not.toContain("owner output");
    });

    it("falls back for owner node graphs beyond the protocol depth limit", () => {
        let nestedNode: GlowupNode = text("leaf");
        for (let depth = 0; depth < 10; depth += 1) {
            nestedNode = stack([nestedNode]);
        }

        const renderer = createThirdPartyToolRenderer("deep_tool", undefined, {
            [GLOWUP_RENDERING_PROPERTY]: {
                version: 3,
                parseArgs(value: JsonValue) {
                    return jsonValueParser.parse(value);
                },
                renderCall() {
                    return nestedNode;
                },
            },
        });

        const rendered = renderer
            .renderCall({ action: "bounded" }, plainTheme, renderContext)
            .render(100)
            .join("\n");

        expect(rendered).toContain("deep_tool");
        expect(rendered).toContain('"action": "bounded"');
        expect(rendered).not.toContain("leaf");
    });

    it("treats throwing rendering properties as absent", () => {
        interface FixtureToolDefinition {
            glowupRendering?: GlowupRenderer;
        }

        const toolDefinition: FixtureToolDefinition = {};
        Object.defineProperty(toolDefinition, GLOWUP_RENDERING_PROPERTY, {
            get() {
                throw new Error("property access failed");
            },
        });

        expect(hasGlowupRenderingAdapter(toolDefinition)).toBe(false);
        expect(
            shouldPreserveThirdPartyToolRenderer({
                toolName: "custom_tool",
                toolDefinition,
            }),
        ).toBe(false);

        expect(
            createThirdPartyToolRenderer("custom_tool", undefined, toolDefinition)
                .renderCall({}, plainTheme, renderContext)
                .render(100)
                .join("\n"),
        ).toContain("custom_tool");
    });

    it("uses adapter-specific lifecycle labels when configured", () => {
        const rendering = {
            version: 3,
            parseArgs(value: JsonValue) {
                return jsonValueParser.parse(value);
            },
            renderCall() {
                return call({
                    static: "DB Query",
                    running: "Querying DB",
                    completed: "Queried DB",
                });
            },
        } satisfies GlowupRenderer;
        const renderer = createThirdPartyToolRenderer(
            "db_query",
            { labelMode: "lifecycle" },
            { [GLOWUP_RENDERING_PROPERTY]: rendering },
        );

        const active = renderer
            .renderCall({}, plainTheme, {
                ...renderContext,
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");
        const completed = renderer.renderCall({}, plainTheme, renderContext).render(80).join("\n");

        expect(active).toContain("Querying DB");
        expect(completed).toContain("Queried DB");
    });

    it("renders incomplete arguments only through the explicit partial slot", () => {
        const renderer = createThirdPartyToolRenderer("db_query", undefined, {
            glowupRendering: {
                version: 3,
                parseArgs: parseDbQueryArgs,
                renderPartialCall() {
                    return call({ static: "DB Query", running: "Querying DB" });
                },
                renderCall(args: { readonly sql: string }) {
                    return call({ static: "DB Query" }, { body: text(args.sql) });
                },
            },
        });

        const partial = renderer
            .renderCall({}, plainTheme, {
                ...renderContext,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");
        const complete = renderer
            .renderCall({ sql: "select 1" }, plainTheme, renderContext)
            .render(80)
            .join("\n");

        expect(partial).toContain("DB Query");
        expect(partial).not.toContain("db_query");
        expect(complete).toContain("DB Query select 1");
    });

    it("rejects adapters that omit their argument parser", () => {
        const definition = {
            glowupRendering: {
                version: 3,
                renderCall: () => call({ static: "Unsafe Owner" }),
            },
        };

        expect(hasGlowupRenderingAdapter(definition)).toBe(false);
        expect(
            createThirdPartyToolRenderer("unsafe_tool", undefined, definition)
                .renderCall({}, plainTheme, renderContext)
                .render(80)
                .join("\n"),
        ).toContain("unsafe_tool");
    });

    it("lets owner adapters replace transitional renderers one family at a time", () => {
        const renderer = createThirdPartyToolRenderer("agent_browser", undefined, {
            glowupRendering: {
                version: 3,
                parseArgs(value: JsonValue) {
                    return jsonValueParser.parse(value);
                },
                renderCall: () => call({ static: "Owner Browser Renderer" }),
            },
        });

        const rendered = renderer
            .renderCall({ args: ["open", "https://example.com"] }, plainTheme, renderContext)
            .render(100)
            .join("\n");

        expect(rendered).toContain("Owner Browser Renderer");
        expect(rendered).not.toContain("Open https://example.com");
    });

    it("requires owner adapters for migrated Codex tool names", () => {
        const generic = createThirdPartyToolRenderer("web_run")
            .renderCall({ search_query: [{ q: "latest pi docs" }] }, plainTheme, renderContext)
            .render(100)
            .join("\n");
        const owned = createThirdPartyToolRenderer("web_run", undefined, {
            glowupRendering: {
                version: 3,
                parseArgs(value: JsonValue) {
                    return jsonValueParser.parse(value);
                },
                renderCall: () => call({ static: "Owner Web Search" }),
            },
        })
            .renderCall({}, plainTheme, renderContext)
            .render(100)
            .join("\n");

        expect(generic).toContain("web_run");
        expect(generic).not.toContain("Web Search");
        expect(owned).toContain("Owner Web Search");
    });

    it("renders unknown tools as compact Glowup calls", () => {
        const renderer = createLifecycleRenderer("custom_tool");

        const lines = renderer
            .renderCall({ action: "run", value: 42 }, plainTheme, renderContext)
            .render(80);

        expect(lines.join("\n")).toContain("• Called custom_tool");
        expect(lines.join("\n")).toContain('"action": "run"');
    });

    it("keeps generic tool names stable in static mode", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool", { labelMode: "static" });
        const active = renderer
            .renderCall({}, plainTheme, {
                ...renderContext,
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");
        const completed = renderer.renderCall({}, plainTheme, renderContext).render(80).join("\n");

        expect(active).toBe("");
        expect(completed).toContain("• custom_tool");
        expect(completed).not.toContain("Called");
    });

    it("updates generic tool verbs in lifecycle mode", () => {
        const renderer = createLifecycleRenderer("custom_tool");
        const active = renderer
            .renderCall({}, plainTheme, {
                ...renderContext,
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");
        const completed = renderer.renderCall({}, plainTheme, renderContext).render(80).join("\n");

        expect(active).toBe("");
        expect(completed).toContain("• Called custom_tool");
    });

    it("renders generic tools while their execution is running", () => {
        const renderer = createLifecycleRenderer("custom_tool");
        const running = renderer
            .renderCall({ action: "run" }, plainTheme, {
                ...renderContext,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");

        expect(running).toContain("• Calling custom_tool");
        expect(running).toContain("action: run");
    });

    it("bounds huge generic third-party tool call argument previews", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");
        const args = {
            lines: Array.from({ length: 10_000 }, (_value, index) => `line ${index + 1}`),
        };

        const rendered = renderer
            .renderCall(args, plainTheme, { ...renderContext, expanded: true })
            .render(120)
            .join("\n");

        expect(rendered).toContain('"lines":');
        expect(rendered).toContain("… +9980 items");
        expect(rendered).not.toContain("line 10000");
    });

    it("redacts secret-like fields in generic argument previews", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");
        const rendered = renderer
            .renderCall(
                {
                    username: "alice",
                    password: "do-not-show",
                    nested: { accessToken: "also-do-not-show" },
                },
                plainTheme,
                { ...renderContext, expanded: true },
            )
            .render(120)
            .join("\n");

        expect(rendered).toContain("[redacted]");
        expect(rendered).not.toContain("do-not-show");
        expect(rendered).not.toContain("also-do-not-show");
    });

    it.each(["api key", "private.key"])(
        "redacts the separated credential key %s in generic argument previews",
        (key) => {
            const renderer = createThirdPartyToolRenderer("custom_tool");
            for (const expanded of [false, true]) {
                const rendered = renderer
                    .renderCall({ [key]: "CREDENTIAL_a_END" }, plainTheme, {
                        ...renderContext,
                        expanded,
                    })
                    .render(120)
                    .join("\n");

                expect(rendered).toContain(key);
                expect(rendered).toContain("[redacted]");
                expect(rendered).not.toContain("CREDENTIAL_a_END");
            }
        },
    );

    it("suppresses internal artifact paths from generic detail summaries", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");
        const rendered = renderer
            .renderResult(
                {
                    content: [],
                    details: {
                        status: "complete",
                        artifactPath: "/tmp/private/artifact.json",
                        workspacePath: "/tmp/private/worktree",
                        transcriptFilePath: "/tmp/private/transcript.jsonl",
                    },
                },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(100)
            .join("\n");

        expect(rendered).toContain("status: complete");
        expect(rendered).not.toContain("/tmp/private");
        expect(rendered).not.toContain("artifactPath");
        expect(rendered).not.toContain("workspacePath");
        expect(rendered).not.toContain("transcriptFilePath");
    });

    it("defers generic calls until their arguments are complete", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");
        const args = {
            prompt: "generate " + "token ".repeat(10_000),
            nested: { content: "do not traverse this".repeat(1_000) },
            files: Array.from({ length: 5_000 }, (_value, index) => `file-${index}`),
        };

        const rendered = renderer
            .renderCall(args, plainTheme, {
                ...renderContext,
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
                expanded: true,
            })
            .render(120)
            .join("\n");

        expect(rendered).toBe("");
    });

    it("expands long third-party tool call arguments", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");
        const args = { lines: Array.from({ length: 10 }, (_value, index) => `line ${index + 1}`) };

        const collapsed = renderer
            .renderCall(args, plainTheme, renderContext)
            .render(80)
            .join("\n");
        const expanded = renderer
            .renderCall(args, plainTheme, { ...renderContext, expanded: true })
            .render(80)
            .join("\n");

        expect(collapsed).toMatch(/… \+\d+/u);
        expect(collapsed).not.toContain("line 10");
        expect(expanded).toContain("line 10");
        expect(expanded).not.toContain("… +");
    });

    it("uses browser-specific labels for agent browser calls", () => {
        const renderer = createThirdPartyToolRenderer("agent_browser");

        const lines = renderer
            .renderCall({ args: ["snapshot", "-i"] }, plainTheme, renderContext)
            .render(80);

        expect(lines[0]).toContain("Browser Snapshot");
        expect(lines.join("\n")).toContain("-i");
        expect(lines.join("\n")).not.toContain('"args"');
    });

    it.each([
        { args: ["fill", "@e1", "CREDENTIAL_a_END"], target: "@e1" },
        { args: ["type", "@e1", "CREDENTIAL_a_END"], target: "@e1" },
        { args: ["keyboard", "type", "CREDENTIAL_a_END"], target: "type" },
        { args: ["keyboard", "inserttext", "CREDENTIAL_a_END"], target: "inserttext" },
        {
            args: ["--session", "browser", "fill", "@e1", "CREDENTIAL_a_END"],
            target: "@e1",
        },
    ])("keeps entered browser values out of transcript previews for $args", ({ args, target }) => {
        const renderer = createThirdPartyToolRenderer("agent_browser");
        for (const expanded of [false, true]) {
            const rendered = renderer
                .renderCall({ args }, plainTheme, {
                    ...renderContext,
                    expanded,
                })
                .render(120)
                .join("\n");

            expect(rendered).toContain(target);
            expect(rendered).toContain("16 characters");
            expect(rendered).not.toContain("CREDENTIAL_a_END");
        }
    });

    it("updates browser-specific verbs in lifecycle mode", () => {
        const renderer = createThirdPartyToolRenderer("agent_browser", {
            labelMode: "lifecycle",
        });
        const args = { args: ["snapshot", "-i"] };
        const active = renderer
            .renderCall(args, plainTheme, {
                ...renderContext,
                argsComplete: false,
                isPartial: true,
            })
            .render(100)
            .join("\n");
        const completed = renderer
            .renderCall(args, plainTheme, renderContext)
            .render(100)
            .join("\n");

        expect(active).toContain("Taking Browser Snapshot");
        expect(completed).toContain("Took Browser Snapshot");
    });

    it("uses shallow previews for partial agent browser job arguments", () => {
        const renderer = createThirdPartyToolRenderer("agent_browser");

        const rendered = renderer
            .renderCall(
                {
                    job: {
                        steps: Array.from({ length: 5_000 }, (_value, index) => ({
                            action: "fill",
                            text: `secretly large ${index}`,
                        })),
                    },
                },
                plainTheme,
                { ...renderContext, argsComplete: false, isPartial: true, expanded: true },
            )
            .render(120)
            .join("\n");

        expect(rendered).toContain("Browser Job");
        expect(rendered).toContain("5000 steps");
        expect(rendered).toContain("fill → fill");
        expect(rendered).not.toContain("secretly large");
        expect(rendered).not.toContain('"steps"');
    });

    it("summarizes every structured Agent Browser mode without raw argument JSON", () => {
        const renderer = createThirdPartyToolRenderer("agent_browser");
        const cases = [
            {
                args: { script: "async () => {\n  await browser({ args: ['open'] });\n}" },
                label: "Browser Script",
                body: "3 lines",
            },
            {
                args: {
                    semanticAction: {
                        action: "fill",
                        locator: "label",
                        value: "Email",
                        text: "secret@example.com",
                    },
                },
                label: "Browser Action",
                body: "18 characters",
            },
            {
                args: { qa: { url: "https://example.com", checkConsole: true } },
                label: "Browser QA",
                body: "check console",
            },
            {
                args: { electron: { action: "launch", appName: "Visual Studio Code" } },
                label: "Electron",
                body: "launch · Visual Studio Code",
            },
            {
                args: { sourceLookup: { componentName: "SettingsPanel" } },
                label: "Browser Source Lookup",
                body: "SettingsPanel",
            },
            {
                args: { networkSourceLookup: { requestId: "request-17" } },
                label: "Browser Network Lookup",
                body: "request-17",
            },
        ] as const;

        for (const testCase of cases) {
            const rendered = renderer
                .renderCall(testCase.args, plainTheme, renderContext)
                .render(100)
                .join("\n");
            expect(rendered).toContain(testCase.label);
            expect(rendered).toContain(testCase.body);
            expect(rendered).not.toContain('"semanticAction"');
            expect(rendered).not.toContain('"sourceLookup"');
            expect(rendered).not.toContain("secret@example.com");
        }
    });

    it("uses singular item counts in partial argument previews", () => {
        const renderer = createThirdPartyToolRenderer("custom_tool");

        const rendered = renderer
            .renderCall({ questions: [{ question: "Only one" }] }, plainTheme, {
                ...renderContext,
                argsComplete: false,
                isPartial: true,
            })
            .render(100)
            .join("\n");

        expect(rendered).toContain("questions: 1 item");
        expect(rendered).not.toContain("questions: 1 items");
    });

    it("joins completed streamed Codemode blocks to their analysis without scheduling another preview", async () => {
        const events: Array<{ event: string; fields: DebugLogFields }> = [];
        configureRenderDiagnostics((event, fields) => {
            events.push({ event, fields: fields() });
        });

        onTestFinished(() => configureRenderDiagnostics(undefined));
        const formatter = createCommandScriptFormatter(
            parseScriptFormatterCommandsValue({
                javascript: {
                    kind: "command",
                    command: [process.execPath, "-e", "process.stdin.pipe(process.stdout)"],
                },
            }),
        );
        const store = createCodeStreamStore();
        const preview = createCodemodePreview(() => formatter);
        const renderer = createThirdPartyToolRenderer("codemode", {
            codemodePreview: preview,
            streamCode: (input) => store.get({ ...input, mode: "statement", formatter }),
        });
        const code = "const first=1;\nconst second=2;";
        const context = { ...renderContext, toolCallId: "complete-code", argsComplete: true };
        try {
            renderer.renderCall({ code }, plainTheme, context).render(80);
            await store.settled();
            const analyses = events.filter((entry) => entry.event === "script_analysis");
            expect(analyses).toHaveLength(1);
            expect(analyses[0]?.fields).toMatchObject({
                toolCallId: "complete-code",
                segments: [
                    expect.objectContaining({
                        language: "javascript",
                        codeHash: diagnosticCodeHash(code),
                        formattable: true,
                    }),
                ],
            });
            const formats = events.filter((entry) => entry.event === "script_format");
            expect(formats).toHaveLength(1);
            expect(formats[0]?.fields).toMatchObject({
                toolCallId: "complete-code",
                stage: "block",
                segmentHash: diagnosticCodeHash(code),
                outcome: "unchanged",
            });
        } finally {
            preview.clear();
            await store.dispose();
        }
    });

    it("records the formatted code actually selected by a Codemode component", async () => {
        const events: Array<{ event: string; fields: DebugLogFields }> = [];
        const executable = join(
            dirname(createRequire(import.meta.url).resolve("oxfmt/package.json")),
            "bin",
            "oxfmt",
        );
        const formatter = createCommandScriptFormatter(
            parseScriptFormatterCommandsValue({
                javascript: { kind: "javascript", command: [process.execPath, executable] },
            }),
        );
        const preview = createCodemodePreview(() => formatter);
        const renderer = createThirdPartyToolRenderer("codemode", { codemodePreview: preview });
        const code = "const total=1;\nconsole.log(total);";
        let resolveReady: () => void = () => {};
        const ready = new Promise<void>((resolve) => {
            resolveReady = resolve;
        });
        const context = {
            ...renderContext,
            toolCallId: "formatted-code",
            args: { code },
            argsComplete: true,
            isPartial: false,
            expanded: false,
            result: { content: [] },
            invalidate: () => {
                const lines = renderer.renderCall({ code }, plainTheme, context).render(100);
                if (stripVTControlCharacters(lines.join("\n")).includes("const total = 1;"))
                    resolveReady();
            },
        };
        try {
            await initializeSyntaxHighlighting({}, { preloadLanguages: ["javascript"] });
            configureRenderDiagnostics((event, fields) => {
                events.push({ event, fields: fields() });
            });

            renderer.renderCall({ code }, plainTheme, context).render(100);
            await ready;
            const formatted = Value.Parse(
                Type.String(),
                preview.get(context.toolCallId, code, {
                    contentWidth: 96,
                    completed: true,
                    expanded: false,
                }),
            );
            expect(formatted).toContain("const total = 1;");
            const sourceHash = createHash("sha256").update(code).digest("hex").slice(0, 16);
            const outputHash = createHash("sha256").update(formatted).digest("hex").slice(0, 16);
            const renderSchema = Type.Object({
                ownerId: Type.String(),
                revision: Type.Number(),
                formats: Type.Array(
                    Type.Object({
                        ownerId: Type.Union([Type.String(), Type.Null()]),
                        revision: Type.Number(),
                        state: Type.String(),
                        sourceHash: Type.String(),
                        outputHash: Type.Optional(Type.String()),
                    }),
                ),
            });
            const renders = events
                .filter(({ event }) => event === "syntax_component_render")
                .map(({ fields }) => Value.Parse(renderSchema, fields));
            expect(
                renders.some((rendered) =>
                    rendered.formats.some(
                        (format) =>
                            format.state === "ready" &&
                            format.sourceHash === sourceHash &&
                            format.outputHash === outputHash &&
                            format.ownerId === rendered.ownerId &&
                            format.revision === rendered.revision,
                    ),
                ),
            ).toBe(true);
        } finally {
            configureRenderDiagnostics(undefined);
            preview.clear();
            await disposeSyntaxHighlighting();
        }
    });

    it("coalesces Codemode resize targets and retains the last ready preview", async () => {
        const widths: Array<number | undefined> = [];
        const signals: AbortSignal[] = [];
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const previews = createCodemodePreview();
        previews.schedule({
            toolCallId: "resize-code",
            code: "const value=1;",
            completed: true,
            isCurrent: () => true,
            invalidate: () => {},
            formatter: async (_input, options) => {
                widths.push(options?.targetWidth);

                if (options?.signal !== undefined) signals.push(options.signal);
                if (widths.length === 1) await gate;
                return `width${options?.targetWidth}`;
            },
        });
        const read = (width: number) =>
            previews.get("resize-code", "const value=1;", {
                contentWidth: width,
                completed: true,
                expanded: false,
            });
        try {
            read(80);
            await vi.waitUntil(() => widths.length === 1);
            read(40);
            read(60);
            expect(signals[0]?.aborted).toBe(false);
            release();
            await vi.waitUntil(() => read(60) === "width60");
            expect(widths).toEqual([80, 60]);
            expect(read(100)).toBe("width60");
            await vi.waitUntil(() => read(100) === "width100");
        } finally {
            release();
            previews.clear();
        }
    });

    it("publishes Codemode decoration only after completion, uses content width, and expands original source", async () => {
        const previews = createCodemodePreview();
        const executable = join(
            dirname(createRequire(import.meta.url).resolve("oxfmt/package.json")),
            "bin",
            "oxfmt",
        );
        const backend = createCommandScriptFormatter(
            parseScriptFormatterCommandsValue({
                javascript: {
                    kind: "javascript",
                    command: [process.execPath, executable],
                    imports: "omit",
                },
            }),
        );
        if (backend === undefined) throw new Error("Expected formatter");

        const restored = createCodemodePreview(() => backend);
        let prepared = false;
        const formatter: ScriptBlockFormatter = Object.assign(
            async (input: ScriptBlockFormatterInput, options?: ScriptBlockFormatterOptions) => {
                const output = await backend(input, options);
                if (output !== undefined && options?.signal?.aborted !== true) prepared = true;
                return output;
            },
            { profileFor: (language: string) => backend.profileFor?.(language) },
        );
        const code =
            'import fs from "node:fs";\n\nconst entry = {\n  alpha: 100,\n  beta: 200,\n  gamma: 300,\n};\n\ntext(entry);';
        const args = { code };
        const renderer = createThirdPartyToolRenderer("codemode", { codemodePreview: previews });
        let finished = false;

        const context = {
            ...renderContext,
            toolCallId: "profile-code",
            args,
            invalidate: () => {},
        };
        const render = (width = 120, expanded = false) =>
            stripVTControlCharacters(
                renderer
                    .renderCall(args, plainTheme, {
                        ...context,
                        isPartial: !finished,
                        expanded,
                        ...(finished && { result: { content: [] } }),
                    })
                    .render(width)
                    .join("\n"),
            );
        try {
            previews.schedule({
                toolCallId: context.toolCallId,
                code,
                formatter,
                isCurrent: () => true,
                invalidate: () => {},
            });

            render();
            await vi.waitUntil(() => prepared);
            expect(render()).toContain('import fs from "node:fs";');
            expect(render()).toContain("const entry = {\n");
            finished = true;
            renderer.renderResult(
                { content: [] },
                { expanded: false, isPartial: false },
                plainTheme,
                context,
            );
            await vi.waitUntil(() =>
                render().includes("const entry = { alpha: 100, beta: 200, gamma: 300 };"),
            );
            expect(render()).not.toContain("import fs");
            expect(render(120, true)).toContain('import fs from "node:fs";');
            expect(render(120, true)).toContain("const entry = {\n");
            render(42);
            await vi.waitUntil(() => render(42).includes("const entry = {\n"));
            render();
            await vi.waitUntil(() =>
                render().includes("const entry = { alpha: 100, beta: 200, gamma: 300 };"),
            );
            expect(args).toEqual({ code });
            const restoredRenderer = createThirdPartyToolRenderer("codemode", {
                codemodePreview: restored,
            });
            const renderRestored = (expanded = false) =>
                stripVTControlCharacters(
                    restoredRenderer
                        .renderCall(args, plainTheme, {
                            ...context,
                            toolCallId: "restored-profile",
                            expanded,
                            result: { content: [] },
                        })
                        .render(120)
                        .join("\n"),
                );
            expect(renderRestored()).toContain('import fs from "node:fs";');
            await vi.waitUntil(() =>
                renderRestored().includes("const entry = { alpha: 100, beta: 200, gamma: 300 };"),
            );
            expect(renderRestored()).not.toContain("import fs");
            expect(renderRestored(true)).toContain('import fs from "node:fs";');
            expect(renderRestored(true)).toContain("const entry = {\n");
        } finally {
            restored.clear();
            previews.clear();
        }
    });

    it("shows codemode source and nested outcomes without script envelopes or raw result JSON", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const script = "const result = await tools.read({path: '/tmp/example'});\ntext(result);";
        const call = renderer
            .renderCall({ code: script }, plainTheme, renderContext)
            .render(80)
            .join("\n");
        expect(call).toContain("Codemode");
        expect(call).toContain("tools.read");
        expect(call).not.toContain('"code":');

        const result = renderer
            .renderResult(
                {
                    content: [
                        {
                            type: "text",
                            text: "Script completed\nWall time 0.04 seconds\nOutput:\n",
                        },
                        { type: "text", text: "File contents" },
                    ],
                    details: {
                        calls: [
                            {
                                id: "call-1/0",
                                name: "read",
                                args: '{"path":"/tmp/example"}',
                                status: "ok",
                                durationMs: 12,
                            },
                            {
                                id: "call-1/1",
                                name: "mcp__docs__lookup",
                                args: '{"token":"private","query":"test"}',
                                status: "error",
                                durationMs: 25,
                            },
                            {
                                id: "call-1/2",
                                name: "fetch_page",
                                args: '{"token":"private","url":"https://example.com/a-long-pa...',
                                status: "ok",
                                durationMs: 30,
                            },
                        ],
                    },
                },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(80)
            .join("\n");
        expect(result).toContain("read");
        expect(result).toContain("mcp__docs__lookup");
        expect(result).toContain("https://example.com/a-long-pa");
        expect(result).toContain("File contents");
        expect(result).toContain("[redacted]");
        expect(result).not.toContain('"path"');
        expect(result).not.toContain("private");
        expect(result).not.toContain("Script completed");
        expect(result).not.toContain("Wall time");
    });

    it("renders object output as readable fields and real multiline text", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const result = {
            content: [
                { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
                {
                    type: "text",
                    text: '{"check":"first","result":{"output":"alpha\\nbeta\\n","exit_code":0,"truncated":false}}',
                },
                { type: "text", text: '{"check":"second","result":"ready"}' },
            ],
        };
        const expanded = renderer
            .renderResult(result, { expanded: true, isPartial: false }, plainTheme, renderContext)
            .render(80)
            .join("\n");
        expect(expanded).toContain("check: first");
        expect(expanded).toContain("output:\n");
        expect(expanded).toContain("alpha\n");
        expect(expanded).toContain("beta");
        expect(expanded).toContain("exit_code: 0");
        expect(expanded).toContain("check: second");
        expect(expanded).toContain("result: ready");
        expect(expanded).not.toContain("\\n");
        expect(expanded).not.toContain('"check":');

        const collapsed = renderer
            .renderResult(result, { expanded: false, isPartial: false }, plainTheme, renderContext)
            .render(80)
            .join("\n");
        expect(collapsed).toContain("check: first");
        expect(collapsed).toContain("alpha");
        expect(collapsed).not.toContain("result: ready");
        expect(collapsed).not.toBe(expanded);
        expect(collapsed).not.toContain("\\n");
    });

    it("keeps structured list markers with their first field", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const response = JSON.stringify([
            { name: "alpha" },
            { name: "beta", status: "ready" },
            { name: "gamma", description: "first\nsecond" },
            { name: "delta", children: [{ name: "child" }] },
            {},
        ]);
        const result = { content: [{ type: "text", text: response }] };
        const expanded = renderer
            .renderResult(result, { expanded: true, isPartial: false }, plainTheme, renderContext)
            .render(80)
            .join("\n");

        expect(expanded).toMatch(/- name: alpha\n/u);
        expect(expanded).toMatch(/- name: beta\n\s+status: ready/u);
        expect(expanded).toMatch(/- name: gamma\n\s+description:\n\s+first\n\s+second/u);
        expect(expanded).toMatch(/- name: delta\n\s+children:\n\s+- name: child/u);
        expect(expanded).toContain("- {}");
        expect(expanded).not.toMatch(/^\s*(?:└ )?-\s*$/mu);
    });

    it("keeps plain text and malformed JSON output as written", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const output = renderer
            .renderResult(
                { content: [{ type: "text", text: "Path: C:\\\\new\\nnot-json: {broken}" }] },
                { expanded: true, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(80)
            .join("\n");
        expect(output).toContain("Path: C:\\\\new\\nnot-json: {broken}");
    });

    it("shows model call costs and their total when codemode reports usage", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const result = renderer
            .renderResult(
                {
                    content: [],
                    details: {
                        calls: [
                            {
                                id: "call-1/0",
                                name: "models.classify",
                                args: "{}",
                                status: "ok",
                                cost: 0.0025,
                            },
                            {
                                id: "call-1/1",
                                name: "models.classify",
                                args: "{}",
                                status: "ok",
                                cost: 0.0035,
                            },
                        ],
                    },
                },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(80)
            .join("\n");
        expect(result).toContain("$0.0025");
        expect(result).toContain("$0.0035");
        expect(result).toContain("Model calls: $0.0060");
    });

    it("bounds codemode calls and scripts while preserving the expanded history", () => {
        const renderer = createThirdPartyToolRenderer("codemode");
        const source = Array.from({ length: 25 }, (_, index) => `text(${index});`).join("\n");
        const calls = Array.from({ length: 15 }, (_, index) => ({
            id: `call-1/${index}`,
            name: `tool_${index}`,
            args: "{}",
            status: index === 14 ? "running" : "ok",
        }));
        const compactCall = renderer
            .renderCall({ code: source }, plainTheme, renderContext)
            .render(90)
            .join("\n");
        expect(compactCall).toContain("text(0)");
        expect(compactCall).not.toContain("text(24)");
        expect(compactCall).toMatch(/… \+\d+ lines/u);
        const fullCall = renderer
            .renderCall({ code: source }, plainTheme, { ...renderContext, expanded: true })
            .render(90)
            .join("\n");
        expect(fullCall).toContain("text(24)");
        const compactResult = renderer
            .renderResult(
                { content: [], details: { calls } },
                { expanded: false, isPartial: true },
                plainTheme,
                renderContext,
            )
            .render(90)
            .join("\n");
        expect(compactResult).toContain("tool_14");
        expect(compactResult).not.toContain("tool_0");
        expect(compactResult).toContain("earlier calls");
        const expandedResult = renderer
            .renderResult(
                { content: [], details: { calls } },
                { expanded: true, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(90)
            .join("\n");
        expect(expandedResult).toContain("tool_0");
        expect(expandedResult).toContain("tool_14");
    });

    it("labels direct MCP calls by server and tool with redacted arguments and bounded output", () => {
        const renderer = createThirdPartyToolRenderer("mcp__docs__search", undefined, {
            label: "docs/search",
        });
        const call = renderer
            .renderCall({ query: "release notes", apiKey: "private" }, plainTheme, renderContext)
            .render(80)
            .join("\n");
        expect(call).toContain("MCP docs/search");
        expect(call).toContain("release notes");
        expect(call).toContain("[redacted]");
        expect(call).not.toContain('"query":');
        expect(call).not.toContain("private");
        const result = renderer
            .renderResult(
                {
                    content: [{ type: "text", text: "Found three pages" }],
                    details: { server: "docs", tool: "search" },
                },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(80)
            .join("\n");
        expect(result).toContain("Found three pages");
        expect(result).not.toContain("server:");
        expect(
            renderer
                .renderResult(
                    { content: [], details: { server: "docs", tool: "search" } },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    renderContext,
                )
                .render(80),
        ).toEqual([]);
    });

    it("uses Chrome DevTools labels for MCP gateway calls", () => {
        const renderer = createThirdPartyToolRenderer("mcp");

        const lines = renderer
            .renderCall(
                { tool: "take_snapshot", args: '{"verbose":true}' },
                plainTheme,
                renderContext,
            )
            .render(80);

        expect(lines[0]).toContain("Browser Snapshot");
        expect(lines.join("\n")).toContain("verbose");
    });

    it("normalizes namespaced Chrome DevTools MCP tool names", () => {
        const renderer = createThirdPartyToolRenderer("mcp__chrome-devtools__take_snapshot");

        const lines = renderer.renderCall({}, plainTheme, renderContext).render(80);

        expect(lines[0]).toContain("Browser Snapshot");
    });

    it("provides semantic labels for the complete Chrome DevTools tool surface", () => {
        const labels = new Map([
            ["click", "Browser Click"],
            ["close_page", "Browser Close Page"],
            ["drag", "Browser Drag"],
            ["emulate", "Browser Emulate"],
            ["evaluate_script", "Browser Evaluate"],
            ["fill", "Browser Fill"],
            ["fill_form", "Browser Fill Form"],
            ["get_console_message", "Browser Console Message"],
            ["get_network_request", "Browser Network Request"],
            ["handle_dialog", "Browser Dialog"],
            ["hover", "Browser Hover"],
            ["lighthouse_audit", "Browser Lighthouse"],
            ["list_console_messages", "Browser Console"],
            ["list_network_requests", "Browser Network"],
            ["list_pages", "Browser Pages"],
            ["navigate_page", "Browser Navigate"],
            ["new_page", "Browser Open"],
            ["performance_analyze_insight", "Browser Performance Insight"],
            ["performance_start_trace", "Browser Start Trace"],
            ["performance_stop_trace", "Browser Stop Trace"],
            ["press_key", "Browser Key"],
            ["resize_page", "Browser Resize"],
            ["select_page", "Browser Select Page"],
            ["take_heapsnapshot", "Browser Heap Snapshot"],
            ["take_screenshot", "Browser Screenshot"],
            ["take_snapshot", "Browser Snapshot"],
            ["type_text", "Browser Type"],
            ["upload_file", "Browser Upload"],
            ["wait_for", "Browser Wait"],
        ]);

        for (const [command, label] of labels) {
            const renderer = createThirdPartyToolRenderer(`mcp__chrome-devtools__${command}`);
            const lines = renderer.renderCall({}, plainTheme, renderContext).render(100);
            expect({ command, headingMatches: lines[0]?.includes(label) }).toEqual({
                command,
                headingMatches: true,
            });

            for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
        }
    });

    it("summarizes MCP discovery, auth, status, and namespaced gateway calls", () => {
        const renderer = createThirdPartyToolRenderer("mcp");
        const cases = [
            [{ search: "browser" }, "MCP Search", "browser"],
            [{ describe: "chrome_devtools_click" }, "MCP Describe", "chrome_devtools_click"],
            [{ instructions: "chrome-devtools" }, "MCP Instructions", "chrome-devtools"],
            [{ connect: "chrome-devtools" }, "MCP Connect", "chrome-devtools"],
            [
                { action: "auth-start", server: "private-server" },
                "MCP Authenticate",
                "private-server",
            ],
            [{ server: "chrome-devtools" }, "MCP Status", "chrome-devtools"],
            [
                {
                    tool: "chrome_devtools_navigate_page",
                    args: { type: "url", url: "https://example.com" },
                },
                "Browser Navigate",
                "https://example.com",
            ],
        ] as const;

        for (const [args, label, body] of cases) {
            const rendered = renderer
                .renderCall(args, plainTheme, renderContext)
                .render(100)
                .join("\n");
            expect(rendered).toContain(label);
            expect(rendered).toContain(body);
            expect(rendered).not.toContain('"tool"');
        }
    });

    it("bounds expanded generic results while preserving useful head and tail evidence", () => {
        const renderer = createThirdPartyToolRenderer("custom_exec");
        const lines = renderer
            .renderResult(
                {
                    content: [
                        {
                            type: "text",
                            text: Array.from(
                                { length: 1_000 },
                                (_, index) => `record ${index + 1}`,
                            ).join("\n"),
                        },
                    ],
                },
                { expanded: true, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(100);

        expect(lines.length).toBeLessThanOrEqual(401);
        expect(lines.join("\n")).toContain("record 1");
        expect(lines.join("\n")).toContain("record 1000");
        expect(lines.join("\n")).toContain("expanded output bounded");
    });

    it("keeps partial result output compact unless expanded", () => {
        const renderer = createThirdPartyToolRenderer("custom_exec");

        const lines = renderer
            .renderResult(
                {
                    content: [
                        {
                            type: "text",
                            text: Array.from(
                                { length: 30 },
                                (_, index) => `line ${index + 1}`,
                            ).join("\n"),
                        },
                    ],
                },
                { expanded: false, isPartial: true },
                plainTheme,
                { ...renderContext, isPartial: true },
            )
            .render(100);

        expect(lines).toHaveLength(6);
        expect(lines.join("\n")).toContain("… +25 lines");
    });

    it("renders finalized plans without duplicating markdown arguments", () => {
        const renderer = createLifecycleRenderer("finalize_plan");

        const lines = renderer
            .renderCall(
                { markdown: "# Refactor Plan\n\n## Summary\nLong plan text" },
                plainTheme,
                renderContext,
            )
            .render(100);

        const rendered = lines.join("\n");
        expect(rendered).toContain("Finalized Plan");
        expect(rendered).not.toContain("Refactor Plan");
        expect(rendered).not.toContain("markdown");
        expect(rendered).not.toMatch(/… \+\d+/u);
    });

    it("hides successful finalized plan results", () => {
        const renderer = createThirdPartyToolRenderer("finalize_plan");

        const lines = renderer
            .renderResult(
                { content: [{ type: "text", text: "Plan rendered in the plan UI" }] },
                { expanded: false, isPartial: false },
                plainTheme,
                renderContext,
            )
            .render(100);

        expect(lines).toEqual([]);
    });

    it("renders ask_user_question calls as readable choices instead of JSON", () => {
        const renderer = createLifecycleRenderer("ask_user_question");

        const lines = renderer
            .renderCall(
                {
                    questions: [
                        {
                            header: "Candidates",
                            question:
                                "Which items should `/loti review` consider eligible for promotion into durable memory?",
                            options: [
                                {
                                    label: "Stable durable only (Recommended)",
                                    description: "Only promote candidates already marked stable.",
                                },
                                {
                                    label: "Stable and pending",
                                    description: "Include pending candidates in the review.",
                                },
                            ],
                        },
                    ],
                },
                plainTheme,
                renderContext,
            )
            .render(120);

        const rendered = lines.join("\n");
        expect(rendered).toContain("Asked User");
        expect(stripAccentStyle(rendered)).toContain("Candidates");
        expect(compactRenderedText(stripAccentStyle(rendered))).toContain(
            "Which items should `/loti review` consider eligible for promotion into durable memory?",
        );

        expect(rendered).toContain("Choose one:");
        expect(rendered).toContain("Stable durable only (Recommended)");
        expect(rendered).not.toContain('"questions"');
        expect(rendered).not.toContain('"description"');
    });

    it("renders ask_user_question answers without the boilerplate result sentence", () => {
        const renderer = createThirdPartyToolRenderer("ask_user_question");
        const args = {
            questions: [
                {
                    header: "Candidates",
                    question:
                        "Which items should `/loti review` consider eligible for promotion into durable memory?",
                    options: [
                        {
                            label: "Stable durable only (Recommended)",
                            description: "Only promote candidates already marked stable.",
                        },
                    ],
                },
            ],
        };

        const lines = renderer
            .renderResult(
                {
                    content: [
                        {
                            type: "text",
                            text: 'User has answered your questions: "Which items should `/loti review` consider eligible for promotion into durable memory?"="Stable durable only (Recommended)". You can now continue with the user\'s answers in mind.',
                        },
                    ],
                },
                { expanded: false, isPartial: false },
                plainTheme,
                { ...renderContext, args },
            )
            .render(120);

        const rendered = lines.join("\n");
        expect(stripAccentStyle(rendered)).toContain("Candidates → Stable durable only");
        expect(stripAccentStyle(rendered)).toContain(
            "Which items should `/loti review` consider eligible for promotion into durable memory?",
        );

        expect(rendered).not.toContain("User has answered your questions");
        expect(rendered).not.toContain("You can now continue");
    });

    it("parses env opt-out tool names", () => {
        expect(parsePreservedThirdPartyToolNames("mcp, rich_tool ,, web_run ")).toEqual([
            "mcp",
            "rich_tool",
            "web_run",
        ]);
    });

    it("preserves tools by matcher or explicit tool preference", () => {
        expect(
            shouldPreserveThirdPartyToolRenderer({
                toolName: "rich_tool",
                toolDefinition: {},
                renderingOptions: { preserveTools: ["rich_tool"] },
            }),
        ).toBe(true);

        expect(
            shouldPreserveThirdPartyToolRenderer({
                toolName: "another_tool",
                toolDefinition: { [GLOWUP_RENDERING_PROPERTY]: "preserve" },
            }),
        ).toBe(true);
    });
});
