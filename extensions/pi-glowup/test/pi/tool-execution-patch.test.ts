import {
    configureCompletedLineCache,
    RenderedLineCache,
    clearCompletedLineCache,
    completedLineCacheStats,
} from "../../src/rendering/rendered-line-cache.ts";
import { Text, TuiMainScreen } from "@earendil-works/pi-tui";
import { fc } from "@fast-check/vitest";
import { stripVTControlCharacters } from "node:util";
import { VirtualTerminal } from "../support/virtual-terminal.ts";
import { propertyReplayParameters } from "../support/property-replay.ts";
import { queryObjects } from "node:v8";
import { setImmediate } from "node:timers/promises";
import { describe, expect, expectTypeOf, it } from "vitest";
import Type from "typebox";
import { Value } from "typebox/value";
import {
    keyText,
    keyHint,
    ToolExecutionComponent,
    initTheme,
    createReadToolDefinition,
    type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import type { GlowupRenderTheme } from "../../src/rendering/theme.ts";
import { createPlainTheme } from "../support/plain-theme.ts";
import { call, text } from "../../src/tools/protocol/contract.ts";
import { jsonValueParser, type JsonValue } from "../../src/json-value.ts";
import { stringField } from "../../src/unknown-values.ts";
import { createNativeBashFeature } from "../../src/tools/built-in/bash/preview.ts";
import { renderWriteCallPreview } from "../../src/tools/built-in/write-preview.ts";
import { createSyntaxComponent } from "../../src/rendering/syntax/component-owner.ts";
import { disposeSyntaxHighlighting } from "../../src/rendering/syntax/highlighter.ts";
import type { ThirdPartyToolRendererPlugin, ThirdPartyToolResult } from "../../src/tools/types.ts";
import {
    configureBuiltInToolRendererPatch,
    configureThirdPartyToolRendererPatch,
    toolRendererPatchStats,
} from "../../src/pi/patches/tool-execution-patch.ts";
import {
    type BuiltInToolRenderContext,
    type PiRendererDefinition,
    type ToolExecutionInstance,
} from "../../src/tools/built-in/context.ts";

function installBuiltInToolRendererPatch(
    options: Parameters<typeof configureBuiltInToolRendererPatch>[1],
    prototype: Parameters<typeof configureBuiltInToolRendererPatch>[2],
): void {
    configureBuiltInToolRendererPatch(true, options, prototype);
}

function installThirdPartyToolRendererPatch(
    options: Parameters<typeof configureThirdPartyToolRendererPatch>[1],
    prototype: Parameters<typeof configureThirdPartyToolRendererPatch>[2],
): void {
    configureThirdPartyToolRendererPatch(true, options, prototype);
}

const plainTheme = createPlainTheme();

type FakeComponent = {
    render(width: number): readonly string[];
    invalidate(): void;
};

type FakeCallRenderer = (
    args: BuiltInToolRenderContext["args"],
    theme: GlowupRenderTheme,
    context: FakeRenderContext,
) => FakeComponent;
type FakeResultRenderer = (
    result: ThirdPartyToolResult,
    options: { readonly expanded: boolean; readonly isPartial: boolean },
    theme: GlowupRenderTheme,
    context: FakeRenderContext,
) => FakeComponent;

type FakeRenderContext = Omit<
    BuiltInToolRenderContext,
    "cwd" | "state" | "invalidate" | "lastComponent"
> &
    Partial<Pick<BuiltInToolRenderContext, "cwd" | "state" | "invalidate" | "lastComponent">>;

type FakeToolExecutionInstance = {
    readonly toolName: string;
    readonly builtInToolDefinition?: unknown;
    readonly toolDefinition?: unknown;
    readonly executionStarted?: boolean;
    readonly result?: unknown;
};

type FakeToolExecutionComponent = {
    readonly toolName?: string;
    readonly toolDefinition?: unknown;
    readonly builtInToolDefinition?: unknown;
};

type FakeToolExecutionPrototype = {
    getCallRenderer(this: FakeToolExecutionComponent): FakeCallRenderer | undefined;
    getResultRenderer(this: FakeToolExecutionComponent): FakeResultRenderer | undefined;
    getRenderShell(this: FakeToolExecutionComponent): "default" | "self";
    hasRendererDefinition(this: FakeToolExecutionComponent): boolean;
};

function noop(): void {}

const renderContext: FakeRenderContext = {
    args: {},
    toolCallId: "call-1",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyText,
    keyHint,
};

function createPrototype(): FakeToolExecutionPrototype {
    const existingComponent = (): FakeComponent => ({
        render(): string[] {
            return ["existing renderer"];
        },
        invalidate(): void {},
    });

    const existingCallRenderer: FakeCallRenderer = () => existingComponent();
    const existingResultRenderer: FakeResultRenderer = () => existingComponent();

    return {
        getCallRenderer(): FakeCallRenderer | undefined {
            return existingCallRenderer;
        },
        getResultRenderer(): FakeResultRenderer | undefined {
            return existingResultRenderer;
        },
        getRenderShell(): "default" | "self" {
            return "default";
        },
        hasRendererDefinition(): boolean {
            return false;
        },
    };
}

describe("tool execution patches", () => {
    it.each(["getCallRenderer", "getResultRenderer", "getRenderShell", "hasRendererDefinition"])(
        "rejects a non-callable %s before installing state",
        (method) => {
            const prototype = createPrototype();
            const validMethods = { ...prototype };
            Object.defineProperty(prototype, method, { value: 42, configurable: true });
            expect(() => configureThirdPartyToolRendererPatch(true, undefined, prototype)).toThrow(
                "Invalid Pi tool execution prototype methods",
            );

            Object.assign(prototype, validMethods);
            expect(toolRendererPatchStats(prototype).thirdPartyPatchEnabled).toBe(false);
        },
    );

    it("preserves unreadable owner failures without installing state", () => {
        const prototype = createPrototype();
        Object.defineProperty(prototype, "getCallRenderer", {
            get() {
                throw new Error("unreadable prototype");
            },
        });

        expect(() => configureThirdPartyToolRendererPatch(true, undefined, prototype)).toThrow(
            "unreadable prototype",
        );
    });

    it("does not invoke original getters while checking the owner", () => {
        const prototype = createPrototype();
        prototype.getCallRenderer = () => {
            throw new Error("original getter failure");
        };
        configureThirdPartyToolRendererPatch(true, undefined, prototype);
        expect(() => prototype.getCallRenderer.call({ toolName: "read" })).toThrow(
            "original getter failure",
        );

        configureThirdPartyToolRendererPatch(false, undefined, prototype);
        expect(() => prototype.getCallRenderer.call({ toolName: "read" })).toThrow(
            "original getter failure",
        );
    });

    it("restores absent optional prototype methods", () => {
        const prototype = {};
        configureThirdPartyToolRendererPatch(true, undefined, prototype);
        expect(toolRendererPatchStats(prototype).thirdPartyPatchEnabled).toBe(true);
        configureThirdPartyToolRendererPatch(false, undefined, prototype);
        expect(toolRendererPatchStats(prototype).thirdPartyPatchEnabled).toBe(false);
    });

    it("preserves schema-specific callbacks and shell modes from the SDK constructor owner", () => {
        expectTypeOf<PiRendererDefinition["renderShell"]>().toEqualTypeOf<
            "default" | "self" | undefined
        >();
        const renderCall: NonNullable<PiRendererDefinition["renderCall"]> = (args) => ({
            render: () => [Value.Parse(Type.Object({ query: Type.String() }), args).query],
            invalidate: noop,
        });

        const renderResult = (result: AgentToolResult<{ label: string }>): FakeComponent => ({
            render: () => [result.details.label],
            invalidate: noop,
        });
        const definition: PiRendererDefinition = { renderCall, renderResult, renderShell: "self" };
        const row: ToolExecutionInstance = { toolName: "schema_tool", toolDefinition: definition };

        // These are genuinely dynamic private getter results: no schema claims to
        // validate callback parameters/returns merely by finding a function.
        const gettersSchema = Type.Object({
            getCallRenderer: Type.Function([], Type.Unknown()),
            getResultRenderer: Type.Function([], Type.Unknown()),
            getRenderShell: Type.Function([], Type.Unknown()),
            hasRendererDefinition: Type.Function([], Type.Unknown()),
        });
        const original = Value.Parse(gettersSchema, ToolExecutionComponent.prototype);
        expect(original.getCallRenderer.call(row)).toBe(renderCall);
        expect(original.getResultRenderer.call(row)).toBe(renderResult);
        expect(original.getRenderShell.call(row)).toBe("self");
        expect(original.getRenderShell.call({ toolDefinition: {} })).toBe("default");
        expect(original.getRenderShell.call({})).toBe("default");
        expect(original.hasRendererDefinition.call(row)).toBe(true);
        expect(original.hasRendererDefinition.call({})).toBe(false);
        try {
            configureThirdPartyToolRendererPatch(true);
            const patched = Value.Parse(gettersSchema, ToolExecutionComponent.prototype);
            expect(patched.getCallRenderer.call(row)).toBe(renderCall);
            expect(patched.getResultRenderer.call(row)).toBe(renderResult);
            expect(patched.getRenderShell.call(row)).toBe("self");
        } finally {
            configureThirdPartyToolRendererPatch(false);
        }
    });

    it.each(["call", "result"] as const)(
        "preserves the native opposite side of a %s-only owner adapter",
        (side) => {
            const prototype = createPrototype();
            const originalCall = prototype.getCallRenderer.call({});
            const originalResult = prototype.getResultRenderer.call({});
            const base = { version: 3, parseArgs: (value: JsonValue) => value };
            const callAdapter = { ...base, renderCall: () => text("declared call") };
            const resultAdapter = {
                ...base,
                parseResult: (value: JsonValue) => value,
                renderResult: () => text("declared result"),
            };
            const definition = {
                renderCall: originalCall,
                renderResult: originalResult,
                glowupRendering: side === "call" ? callAdapter : resultAdapter,
            };
            const instance = { toolName: "owner-tool", toolDefinition: definition };
            configureThirdPartyToolRendererPatch(true, undefined, prototype);
            try {
                if (side === "call") {
                    expect(prototype.getResultRenderer.call(instance)).toBe(originalResult);
                    expect(
                        prototype.getCallRenderer
                            .call(instance)?.({}, plainTheme, renderContext)
                            .render(80)
                            .join("\n"),
                    ).toContain("declared call");
                } else {
                    expect(prototype.getCallRenderer.call(instance)).toBe(originalCall);
                    expect(
                        prototype.getResultRenderer
                            .call(instance)?.(
                                {},
                                { expanded: false, isPartial: false },
                                plainTheme,
                                renderContext,
                            )
                            .render(80)
                            .join("\n"),
                    ).toContain("declared result");
                }
            } finally {
                configureThirdPartyToolRendererPatch(false, undefined, prototype);
            }
        },
    );

    it("observes incomplete generic rows without replacing their renderer", () => {
        const prototype = createPrototype();
        const observed: object[] = [];
        installBuiltInToolRendererPatch(
            {
                observeRow: (row) => {
                    observed.push(row);
                },
                renderCall: () => undefined,
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance = {
            toolName: "generic_external",
            toolCallId: "generic",
            argsComplete: false,
        };
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(observed).toEqual([instance]);
        instance.argsComplete = true;
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(observed).toEqual([instance, instance]);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);

        configureBuiltInToolRendererPatch(false, undefined, prototype);
        prototype.hasRendererDefinition.call(instance);
        expect(observed).toHaveLength(3);
    });

    it.each([
        { name: "JSON arguments", args: { query: "select 1" }, expected: { query: "select 1" } },
        { name: "non-JSON arguments", args: { query: () => "select 1" }, expected: undefined },
        {
            name: "unreadable arguments",
            args: {
                get query(): string {
                    throw new Error("unreadable host property");
                },
            },
            expected: undefined,
        },
    ])("decodes $name before third-party dispatch", ({ args, expected }) => {
        const prototype = createPrototype();
        const received: Array<JsonValue | undefined> = [];
        installThirdPartyToolRendererPatch(
            {
                renderers: [
                    {
                        name: "boundary-test",
                        matches: (name) => name === "boundary_test",
                        createRenderer: () => ({
                            renderCall(value, _theme, context) {
                                received.push(value, context.args);

                                return { render: () => ["rendered"], invalidate: noop };
                            },
                            renderResult: () => ({ render: () => [], invalidate: noop }),
                        }),
                    },
                ],
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "boundary_test",
            toolDefinition: {},
        };
        const renderer = prototype.getCallRenderer.call(instance);
        expect(renderer?.(args, plainTheme, { ...renderContext, args }).render(80)).toEqual([
            "rendered",
        ]);

        expect(received).toEqual([expected, expected]);
    });

    it("renders built-in names with Pi's resolved tool definition and no legacy field", () => {
        const prototype = createPrototype();
        installBuiltInToolRendererPatch(
            {
                renderCall: (toolName) => ({
                    render: () => [`called ${toolName}`],
                    invalidate: noop,
                }),
                renderResult: (toolName) => ({
                    render: () => [`result ${toolName}`],
                    invalidate: noop,
                }),
            },
            prototype,
        );

        const readInstance: FakeToolExecutionInstance = {
            toolName: "read",
            toolDefinition: {},
        };
        const customInstance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(readInstance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(readInstance)).toBe(true);
        expect(
            prototype.getCallRenderer
                .call(readInstance)?.({}, plainTheme, renderContext)
                .render(80),
        ).toEqual(["called read"]);

        expect(
            prototype.getResultRenderer
                .call(readInstance)?.(
                    { content: [] },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    renderContext,
                )
                .render(80),
        ).toEqual(["result read"]);

        expect(prototype.getRenderShell.call(customInstance)).toBe("default");
    });

    it.each(["built-in", "third-party"])(
        "distinguishes live and historical resultless %s calls without completing execution",
        (kind) => {
            const prototype = createPrototype();
            let streaming = true;
            const received: Array<{ complete: boolean; partial: boolean; result: unknown }> = [];
            const component = { render: () => ["call"], invalidate: noop };

            if (kind === "built-in") {
                installBuiltInToolRendererPatch(
                    {
                        isStreamingCall: () => streaming,
                        renderCall: (_name, _args, _theme, context) => {
                            received.push({
                                complete: context.argsComplete,
                                partial: context.isPartial,
                                result: context.result,
                            });
                            return component;
                        },
                        renderResult: () => undefined,
                    },
                    prototype,
                );
            } else {
                installThirdPartyToolRendererPatch(
                    {
                        isStreamingCall: () => streaming,
                        renderers: [
                            {
                                name: "argument-state",
                                matches: () => true,
                                createRenderer: () => ({
                                    renderCall: (_args, _theme, context) => {
                                        received.push({
                                            complete: context.argsComplete,
                                            partial: context.isPartial,
                                            result: context.result,
                                        });
                                        return component;
                                    },
                                    renderResult: () => component,
                                }),
                            },
                        ],
                    },
                    prototype,
                );
            }

            let toolName = "custom_tool";
            if (kind === "built-in") toolName = "bash";

            const instance = { toolName };
            const context = {
                ...renderContext,
                argsComplete: false,
                isPartial: true,
                executionStarted: false,
                state: {},
                invalidate: noop,
            };
            const renderer = prototype.getCallRenderer.call(instance);
            renderer?.({}, plainTheme, context);
            streaming = false;
            renderer?.({}, plainTheme, context);
            expect(received).toEqual([
                { complete: false, partial: true, result: undefined },
                { complete: true, partial: true, result: undefined },
            ]);
        },
    );

    it("passes persisted results to restored built-in call renderers", () => {
        const prototype = createPrototype();
        let receivedResult: ThirdPartyToolResult | undefined;
        let receivedArgsComplete: boolean | undefined;
        installBuiltInToolRendererPatch(
            {
                renderCall: (_toolName, _args, _theme, context) => {
                    receivedResult = context.result;
                    receivedArgsComplete = context.argsComplete;

                    return { render: () => ["restored"], invalidate: noop };
                },
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "write",
            builtInToolDefinition: {},
            result: { content: [], details: { diff: "+1 restored" } },
        };

        prototype.getCallRenderer
            .call(instance)?.({}, plainTheme, {
                ...renderContext,
                argsComplete: false,
                executionStarted: false,
            })
            .render(80);

        expect(receivedResult).toEqual({ content: [], details: { diff: "+1 restored" } });
        expect(receivedArgsComplete).toBe(true);
    });

    it("does not inject results into actively executed built-in call renderers", () => {
        const prototype = createPrototype();
        let receivedResult: ThirdPartyToolResult | undefined;
        installBuiltInToolRendererPatch(
            {
                renderCall: (_toolName, _args, _theme, context) => {
                    receivedResult = context.result;

                    return { render: () => ["live"], invalidate: noop };
                },
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "write",
            builtInToolDefinition: {},
            executionStarted: true,
            result: { content: [], details: { diff: "+1 live" } },
        };

        prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80);

        expect(receivedResult).toBeUndefined();
    });

    it("renders compatibility tool names through canonical built-in renderers", () => {
        const prototype = createPrototype();
        installBuiltInToolRendererPatch(
            {
                renderCall: (toolName) => ({
                    render: () => [`called ${toolName}`],
                    invalidate: noop,
                }),
                renderResult: (toolName) => ({
                    render: () => [`result ${toolName}`],
                    invalidate: noop,
                }),
            },
            prototype,
        );

        const lsInstance: FakeToolExecutionInstance = {
            toolName: "LS",
            toolDefinition: {},
        };
        const deleteInstance: FakeToolExecutionInstance = {
            toolName: "Delete",
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(lsInstance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(lsInstance)).toBe(true);
        expect(
            prototype.getCallRenderer.call(lsInstance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["called ls"]);

        expect(
            prototype.getResultRenderer
                .call(lsInstance)?.(
                    { content: [] },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    renderContext,
                )
                .render(80),
        ).toEqual(["result ls"]);

        expect(
            prototype.getCallRenderer
                .call(deleteInstance)?.({}, plainTheme, renderContext)
                .render(80),
        ).toEqual(["called delete"]);
    });

    it("restores built-in tool renderers when disabled", () => {
        const prototype = createPrototype();
        const originalDescriptors = Object.getOwnPropertyDescriptors(prototype);
        const readInstance: FakeToolExecutionInstance = {
            toolName: "read",
            builtInToolDefinition: {},
        };

        configureBuiltInToolRendererPatch(
            true,
            {
                renderCall: (toolName) => ({
                    render: () => [`called ${toolName}`],
                    invalidate: noop,
                }),
                renderResult: (toolName) => ({
                    render: () => [`result ${toolName}`],
                    invalidate: noop,
                }),
            },
            prototype,
        );

        expect(prototype.getRenderShell.call(readInstance)).toBe("self");

        configureBuiltInToolRendererPatch(false, undefined, prototype);

        expect(Object.getOwnPropertyDescriptors(prototype)).toMatchObject(originalDescriptors);
        expect(prototype.getRenderShell.call(readInstance)).toBe("default");
    });

    it("reactivates all built-in slots when a later extension wraps only the call slot", () => {
        const prototype = createPrototype();
        const instance: FakeToolExecutionInstance = { toolName: "read", builtInToolDefinition: {} };
        const options = {
            renderCall: () => ({ render: () => ["glowup call"], invalidate: noop }),
            renderResult: () => ({ render: () => ["glowup result"], invalidate: noop }),
        };
        configureBuiltInToolRendererPatch(true, options, prototype);
        const originalCall = prototype.getCallRenderer.bind(instance);
        prototype.getCallRenderer = () => originalCall();
        const laterDescriptor = Object.getOwnPropertyDescriptor(prototype, "getCallRenderer");
        configureBuiltInToolRendererPatch(false, undefined, prototype);
        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        configureBuiltInToolRendererPatch(true, options, prototype);
        expect(prototype.getRenderShell.call(instance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(true);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["glowup call"]);

        expect(
            prototype.getResultRenderer
                .call(instance)?.(
                    { content: [] },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    renderContext,
                )
                .render(80),
        ).toEqual(["glowup result"]);

        expect(Object.getOwnPropertyDescriptor(prototype, "getCallRenderer")).toEqual(
            laterDescriptor,
        );

        configureBuiltInToolRendererPatch(false, undefined, prototype);
    });

    it("leaves built-in tools on their original render path", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch(undefined, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "read",
            builtInToolDefinition: {},
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);
    });

    it("auto-converts unknown third-party tools to self-shell Glowup rendering", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch(undefined, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(instance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(true);

        const renderer = prototype.getCallRenderer.call(instance);
        expect(renderer?.({ value: 1 }, plainTheme, renderContext).render(80).join("\n")).toContain(
            "• custom_tool",
        );
    });

    it("passes lifecycle label mode through the third-party renderer patch", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch({ labelMode: "lifecycle" }, prototype);
        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        const active = prototype.getCallRenderer
            .call(instance)?.({}, plainTheme, {
                ...renderContext,
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
            })
            .render(80)
            .join("\n");
        const completed = prototype.getCallRenderer
            .call(instance)?.({}, plainTheme, renderContext)
            .render(80)
            .join("\n");

        expect(active).toBe("");
        expect(completed).toContain("Called custom_tool");
    });

    it("preserves native third-party renderers unless they opt in", () => {
        const prototype = createPrototype();
        prototype.hasRendererDefinition = function hasNativeRendererDefinition(): boolean {
            return true;
        };
        installThirdPartyToolRendererPatch(undefined, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: { renderCall: () => ({ render: () => [], invalidate: noop }) },
        };

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(true);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);
    });

    it.each([
        { name: "codemode", args: { code: "text('ready');" }, label: "Codemode" },
        { name: "mcp__docs__search", args: { query: "ready" }, label: "MCP docs/search" },
    ])("replaces Pi's native $name renderer with Glowup when enabled", ({ name, args, label }) => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch(undefined, prototype);
        const instance: FakeToolExecutionInstance = {
            toolName: name,
            toolDefinition: { renderCall: () => ({ render: () => [], invalidate: noop }) },
        };
        expect(prototype.getRenderShell.call(instance)).toBe("self");
        expect(
            prototype.getCallRenderer
                .call(instance)?.(args, plainTheme, renderContext)
                .render(80)
                .join("\n"),
        ).toContain(label);
    });

    it("parses complete structured arguments for restored third-party calls", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch({ labelMode: "lifecycle" }, prototype);
        const instance: FakeToolExecutionInstance = {
            toolName: "ask_user_question",
            toolDefinition: {},
            result: {
                content: [
                    {
                        type: "text",
                        text: 'User has answered your questions: "Which candidates?"="Stable only".',
                    },
                ],
            },
        };

        const rendered = prototype.getCallRenderer
            .call(instance)?.(
                {
                    questions: [
                        {
                            header: "Candidates",
                            question: "Which candidates?",
                            options: [
                                {
                                    label: "Stable only",
                                    description: "Use stable candidates.",
                                },
                            ],
                        },
                    ],
                },
                plainTheme,
                {
                    ...renderContext,
                    argsComplete: false,
                    executionStarted: false,
                    isPartial: false,
                },
            )
            .render(120)
            .join("\n");

        expect(rendered).toContain("Asked User");
        expect(rendered).toContain("Candidates");
        expect(rendered).toContain("Which candidates?");
        expect(rendered).toContain("Choose one:");
        expect(rendered).toContain("Stable only");
        expect(rendered).not.toContain("questions: 1 item");
    });

    it("uses passive Glowup adapters over native third-party renderers", () => {
        const prototype = createPrototype();
        prototype.hasRendererDefinition = function hasNativeRendererDefinition(): boolean {
            return true;
        };
        installThirdPartyToolRendererPatch(undefined, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "db_query",
            toolDefinition: {
                renderCall: () => ({ render: () => [], invalidate: noop }),
                glowupRendering: {
                    version: 3,
                    parseArgs(value: JsonValue) {
                        return value;
                    },
                    renderCall: () => call({ static: "DB Query" }, { body: text("select 1") }),
                },
            },
        };

        expect(prototype.getRenderShell.call(instance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(true);
        expect(
            prototype.getCallRenderer
                .call(instance)?.({}, plainTheme, renderContext)
                .render(80)
                .join("\n"),
        ).toContain("DB Query select 1");
    });

    it("rebuilds cached renderers when a tool definition is replaced", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch(undefined, prototype);
        const makeInstance = (label: string): FakeToolExecutionInstance => ({
            toolName: "dynamic_tool",
            toolDefinition: {
                glowupRendering: {
                    version: 3,
                    parseArgs(value: JsonValue) {
                        return value;
                    },
                    renderCall: () => call({ static: label }),
                },
            },
        });

        const first = prototype.getCallRenderer
            .call(makeInstance("First Definition"))?.({}, plainTheme, renderContext)
            .render(80)
            .join("\n");
        const second = prototype.getCallRenderer
            .call(makeInstance("Replacement Definition"))?.({}, plainTheme, renderContext)
            .render(80)
            .join("\n");

        expect(first).toContain("First Definition");
        expect(second).toContain("Replacement Definition");
        expect(second).not.toContain("First Definition");
    });

    it("leaves third-party tools on their original render path when disabled", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch({ enabled: false }, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);
    });

    it("restores third-party renderers when disabled", () => {
        const prototype = createPrototype();
        const originalDescriptors = Object.getOwnPropertyDescriptors(prototype);
        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        configureThirdPartyToolRendererPatch(true, undefined, prototype);
        expect(prototype.getRenderShell.call(instance)).toBe("self");

        configureThirdPartyToolRendererPatch(false, undefined, prototype);

        expect(Object.getOwnPropertyDescriptors(prototype)).toMatchObject(originalDescriptors);
        expect(prototype.getRenderShell.call(instance)).toBe("default");
    });

    it("disables and re-enables all third-party slots without clobbering later wrappers", () => {
        const prototype = createPrototype();
        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        configureThirdPartyToolRendererPatch(true, undefined, prototype);
        const patchedPrototype: FakeToolExecutionPrototype = { ...prototype };
        const patchedRendererDescriptor = Object.getOwnPropertyDescriptor(
            prototype,
            "getCallRenderer",
        );
        if (patchedRendererDescriptor === undefined) {
            throw new Error("expected Glowup call renderer wrapper");
        }

        Object.defineProperty(patchedPrototype, "getCallRenderer", patchedRendererDescriptor);
        prototype.getCallRenderer = function getLaterCallRenderer(
            this: FakeToolExecutionComponent,
        ) {
            return patchedPrototype.getCallRenderer.call(this);
        };
        configureThirdPartyToolRendererPatch(false, undefined, prototype);

        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        configureThirdPartyToolRendererPatch(true, undefined, prototype);
        expect(prototype.getRenderShell.call(instance)).toBe("self");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(true);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["• custom_tool "]);

        configureThirdPartyToolRendererPatch(false, undefined, prototype);
    });

    it("preserves opted-out third-party tools", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch({ preserveTools: ["rich_tool"] }, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "rich_tool",
            toolDefinition: {},
        };

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);
    });

    it("reuses generated third-party renderers between render passes", () => {
        let createdRenderers = 0;
        const prototype = createPrototype();
        const plugin: ThirdPartyToolRendererPlugin = {
            name: "recording-plugin",
            matches: (toolName) => toolName === "recorded_tool",
            createRenderer: (toolName) => {
                createdRenderers += 1;

                return {
                    renderCall: () => ({
                        render: () => [`called ${toolName}`],
                        invalidate: noop,
                    }),
                    renderResult: () => ({
                        render: () => [`result ${toolName}`],
                        invalidate: noop,
                    }),
                };
            },
        };
        installThirdPartyToolRendererPatch({ renderers: [plugin] }, prototype);

        const instance: FakeToolExecutionInstance = {
            toolName: "recorded_tool",
            toolDefinition: {},
        };

        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["called recorded_tool"]);

        expect(
            prototype.getResultRenderer
                .call(instance)?.(
                    { content: [] },
                    { expanded: false, isPartial: false },
                    plainTheme,
                    renderContext,
                )
                .render(80),
        ).toEqual(["result recorded_tool"]);

        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["called recorded_tool"]);

        expect(createdRenderers).toBe(1);
    });

    it("is idempotent for a patched prototype", () => {
        const prototype = createPrototype();

        installThirdPartyToolRendererPatch(undefined, prototype);
        const patchedGetCallRendererDescriptor = Object.getOwnPropertyDescriptor(
            prototype,
            "getCallRenderer",
        );
        installThirdPartyToolRendererPatch(undefined, prototype);

        expect(Object.getOwnPropertyDescriptor(prototype, "getCallRenderer")).toEqual(
            patchedGetCallRendererDescriptor,
        );
    });

    it("refreshes preserve-tool options on repeat installs without stacking wrappers", () => {
        const prototype = createPrototype();
        const instance: FakeToolExecutionInstance = {
            toolName: "custom_tool",
            toolDefinition: {},
        };

        installThirdPartyToolRendererPatch(undefined, prototype);
        const patchedGetCallRendererDescriptor = Object.getOwnPropertyDescriptor(
            prototype,
            "getCallRenderer",
        );
        expect(prototype.getRenderShell.call(instance)).toBe("self");

        installThirdPartyToolRendererPatch({ preserveTools: ["custom_tool"] }, prototype);

        expect(Object.getOwnPropertyDescriptor(prototype, "getCallRenderer")).toEqual(
            patchedGetCallRendererDescriptor,
        );

        expect(prototype.getRenderShell.call(instance)).toBe("default");
        expect(prototype.hasRendererDefinition.call(instance)).toBe(false);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["existing renderer"]);
    });

    it("bounds generated renderers by least-recent insertion", () => {
        const prototype = createPrototype();
        let createdRenderers = 0;
        const plugin: ThirdPartyToolRendererPlugin = {
            name: "counting-plugin",
            matches: () => true,
            createRenderer: (toolName) => {
                createdRenderers += 1;

                return {
                    renderCall: () => ({
                        render: () => [`called ${toolName}`],
                        invalidate: noop,
                    }),
                    renderResult: () => ({
                        render: () => [`result ${toolName}`],
                        invalidate: noop,
                    }),
                };
            },
        };
        installThirdPartyToolRendererPatch({ renderers: [plugin] }, prototype);

        for (let index = 0; index < 101; index += 1) {
            prototype.getCallRenderer.call({
                toolName: `tool_${index}`,
                toolDefinition: {},
            })?.({}, plainTheme, renderContext);
        }

        prototype.getCallRenderer.call({ toolName: "tool_0", toolDefinition: {} })?.(
            {},
            plainTheme,
            renderContext,
        );

        expect(createdRenderers).toBe(102);
    });

    it("clears generated renderer cache when renderer plugins change", () => {
        const prototype = createPrototype();
        const instance: FakeToolExecutionInstance = {
            toolName: "recorded_tool",
            toolDefinition: {},
        };
        const firstPlugin: ThirdPartyToolRendererPlugin = {
            name: "first-plugin",
            matches: (toolName) => toolName === "recorded_tool",
            createRenderer: () => ({
                renderCall: () => ({
                    render: () => ["first renderer"],
                    invalidate: noop,
                }),
                renderResult: () => ({
                    render: () => ["first result"],
                    invalidate: noop,
                }),
            }),
        };
        const secondPlugin: ThirdPartyToolRendererPlugin = {
            name: "second-plugin",
            matches: (toolName) => toolName === "recorded_tool",
            createRenderer: () => ({
                renderCall: () => ({
                    render: () => ["second renderer"],
                    invalidate: noop,
                }),
                renderResult: () => ({
                    render: () => ["second result"],
                    invalidate: noop,
                }),
            }),
        };

        installThirdPartyToolRendererPatch({ renderers: [firstPlugin] }, prototype);
        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["first renderer"]);

        installThirdPartyToolRendererPatch({ renderers: [secondPlugin] }, prototype);

        expect(
            prototype.getCallRenderer.call(instance)?.({}, plainTheme, renderContext).render(80),
        ).toEqual(["second renderer"]);
    });

    it("reuses completed built-in components across transcript repaints", () => {
        const prototype = createPrototype();
        let callRenders = 0;
        let resultRenders = 0;
        let callLineRenders = 0;
        let resultLineRenders = 0;
        installBuiltInToolRendererPatch(
            {
                renderCall: () => {
                    callRenders += 1;

                    return {
                        render: (width) => {
                            callLineRenders += 1;
                            return [`call:${width}`];
                        },
                        invalidate: noop,
                    };
                },
                renderResult: () => {
                    resultRenders += 1;

                    return {
                        render: (width) => {
                            resultLineRenders += 1;
                            return [`result:${width}`];
                        },
                        invalidate: noop,
                    };
                },
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "read",
            builtInToolDefinition: {},
        };
        const args = { path: "large.ts" };
        const result = { content: [{ type: "text", text: "large output" }] };
        const context = {
            ...renderContext,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
            state: {},
        };

        const firstCall = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        const firstResult = prototype.getResultRenderer.call(instance)?.(
            result,
            { expanded: false, isPartial: false },
            plainTheme,
            context,
        );
        if (firstCall === undefined || firstResult === undefined) {
            throw new Error("expected completed renderers");
        }

        expect(firstCall.render(80)).toEqual(["call:80"]);
        expect(firstResult.render(80)).toEqual(["result:80"]);
        firstCall.invalidate();
        firstResult.invalidate();
        const outerCallComponent = { render: () => firstCall.render(80), invalidate: noop };
        const outerResultComponent = { render: () => firstResult.render(80), invalidate: noop };

        const repeatedCall = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
            ...context,
            lastComponent: outerCallComponent,
        });
        const repeatedResult = prototype.getResultRenderer.call(instance)?.(
            result,
            { expanded: false, isPartial: false },
            plainTheme,
            { ...context, lastComponent: outerResultComponent },
        );

        expect(repeatedCall).toBe(firstCall);
        expect(repeatedResult).toBe(firstResult);
        expect(repeatedCall?.render(80)).toEqual(["call:80"]);
        expect(repeatedCall?.render(40)).toEqual(["call:40"]);
        expect(repeatedResult?.render(80)).toEqual(["result:80"]);
        expect(repeatedResult?.render(40)).toEqual(["result:40"]);
        expect(callRenders).toBe(1);
        expect(resultRenders).toBe(1);
        expect(callLineRenders).toBe(2);
        expect(resultLineRenders).toBe(2);
    });

    it("evicts completed components for semantic changes and renderer invalidation", () => {
        const prototype = createPrototype();
        let callRenders = 0;
        let repaintRequests = 0;
        let invalidateRenderedCall = noop;
        installBuiltInToolRendererPatch(
            {
                renderCall: (_toolName, _args, _theme, context) => {
                    callRenders += 1;
                    invalidateRenderedCall = context.invalidate;

                    return {
                        render: () => [`call:${context.expanded ? "expanded" : "collapsed"}`],
                        invalidate: noop,
                    };
                },
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "bash",
            builtInToolDefinition: {},
        };
        const args = { command: "printf output" };
        const context = {
            ...renderContext,
            cwd: "/workspace",
            invalidate: () => {
                repaintRequests += 1;
            },
            lastComponent: undefined,
            state: {},
        };
        const first = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        if (first === undefined) throw new Error("expected completed call renderer");

        const expanded = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
            ...context,
            expanded: true,
            lastComponent: first,
        });
        expect(expanded?.render(80)).toEqual(["call:expanded"]);
        expect(callRenders).toBe(2);

        invalidateRenderedCall();
        const afterInvalidation = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
            ...context,
            expanded: true,
            lastComponent: expanded,
        });
        expect(afterInvalidation).not.toBe(expanded);
        expect(callRenders).toBe(3);
        expect(repaintRequests).toBe(1);

        const alternateTheme: GlowupRenderTheme = {
            fg(token, text) {
                return `[${token}]${text}`;
            },
            bg(token, text) {
                return `[${token}]${text}`;
            },
            bold(text) {
                return `**${text}**`;
            },
        };
        const afterThemeChange = prototype.getCallRenderer.call(instance)?.(args, alternateTheme, {
            ...context,
            expanded: true,
            lastComponent: afterInvalidation,
        });
        expect(afterThemeChange).not.toBe(afterInvalidation);
        expect(callRenders).toBe(4);
    });

    it("releases previous components while completed Bash previews remain live", async () => {
        class PreviousPreview {
            render(): string[] {
                return ["previous"];
            }

            invalidate(): void {}
        }

        const prototype = createPrototype();
        const bash = createNativeBashFeature();
        installBuiltInToolRendererPatch(
            {
                renderCall: (_toolName, args, theme, context) =>
                    bash.renderBashCall(
                        jsonValueParser.parse(args),
                        theme,
                        context,
                        () => 8,
                        () => false,
                        () => "auto",
                        () => "trailing",
                    ),
                renderResult: (_toolName, result, options, theme, context) =>
                    bash.renderBashResult(result, options, theme, context, () => "terminal"),
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "bash",
            builtInToolDefinition: {},
        };
        const args = { command: 'python -c "print(1)"' };
        const context = { ...renderContext, args, cwd: "/workspace", state: {}, invalidate: noop };

        function renderCall(): FakeComponent | undefined {
            return prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
                ...context,
                lastComponent: new PreviousPreview(),
            });
        }

        function renderResult(): FakeComponent | undefined {
            return prototype.getResultRenderer.call(instance)?.(
                { content: [{ type: "text", text: "ready" }] },
                { expanded: false, isPartial: false },
                plainTheme,
                { ...context, lastComponent: new PreviousPreview() },
            );
        }

        try {
            const currentCall = renderCall();
            const currentResult = renderResult();

            expect(queryObjects(PreviousPreview, { format: "count" })).toBe(0);
            expect(currentCall?.render(80).join("\n")).toContain("print(1)");
            expect(currentResult?.render(80).join("\n")).toContain("ready");
        } finally {
            bash.clear();
            configureBuiltInToolRendererPatch(false, undefined, prototype);
            await disposeSyntaxHighlighting();
        }
    });

    it("reuses streaming write previews as their content grows", () => {
        const prototype = createPrototype();
        const writeArgsSchema = Type.Object({ path: Type.String(), content: Type.String() });
        installBuiltInToolRendererPatch(
            {
                renderCall: (_toolName, args, theme, context) =>
                    renderWriteCallPreview(Value.Parse(writeArgsSchema, args), theme, context),
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "write",
            builtInToolDefinition: {},
        };
        const context = {
            ...renderContext,
            argsComplete: false,
            isPartial: true,
            cwd: "/workspace",
            invalidate: noop,
            state: {},
        };
        const first = prototype.getCallRenderer.call(instance)?.(
            { path: "notes.txt", content: "first" },
            plainTheme,
            context,
        );
        const updated = prototype.getCallRenderer.call(instance)?.(
            { path: "notes.txt", content: "first\nsecond" },
            plainTheme,
            { ...context, lastComponent: first },
        );

        expect(updated).toBe(first);
        expect(updated?.render(80).join("\n")).toContain("second");
    });

    it("preserves a delegated renderer owner through composed getter wrappers", () => {
        const prototype = createPrototype();
        let components = 0;
        let resultRenders = 0;
        installThirdPartyToolRendererPatch(
            {
                renderers: [
                    {
                        name: "delegated-read",
                        matches: (name) => name === "read",
                        createRenderer: () => ({
                            renderCall: () => ({ render: () => [], invalidate: noop }),
                            renderResult: (_result, _options, _theme, context) => {
                                resultRenders += 1;

                                return createSyntaxComponent(
                                    context.lastComponent,
                                    context.invalidate,
                                    (_invalidate, previous) => {
                                        if (previous !== undefined) return previous;

                                        components += 1;

                                        return {
                                            render: () => ["retained delegated output"],
                                            invalidate: noop,
                                        };
                                    },
                                );
                            },
                        }),
                    },
                ],
            },
            prototype,
        );

        installBuiltInToolRendererPatch(
            { renderCall: () => undefined, renderResult: () => undefined },
            prototype,
        );

        const instance = { toolName: "read", toolDefinition: {} };
        const result = { content: [] };
        const context = { ...renderContext, args: {}, state: {}, invalidate: noop };
        let previous: FakeComponent | undefined;

        for (const expanded of [false, true, true]) {
            previous = prototype.getResultRenderer.call(instance)?.(
                result,
                { expanded, isPartial: false },
                plainTheme,
                { ...context, expanded, lastComponent: previous },
            );
            expect(previous?.render(80)).toEqual(["retained delegated output"]);
        }

        expect(resultRenders).toBe(2);
        expect(components).toBe(1);
    });

    it("keeps Glowup-owned output cached when an unused native renderer changes", () => {
        const prototype = createPrototype();
        prototype.getCallRenderer = () => () => ({ render: () => ["unused"], invalidate: noop });
        prototype.getResultRenderer = () => () => ({ render: () => ["unused"], invalidate: noop });
        let calls = 0;
        let results = 0;
        const component = { render: () => ["owned output"], invalidate: noop };
        installBuiltInToolRendererPatch(
            {
                renderCall: () => {
                    calls += 1;

                    return component;
                },
                renderResult: () => {
                    results += 1;

                    return component;
                },
            },
            prototype,
        );

        const instance = { toolName: "read", toolDefinition: {} };

        const args = {};
        const result = { content: [] };
        const context = { ...renderContext, args, state: {}, invalidate: noop };

        for (let repaint = 0; repaint < 3; repaint += 1) {
            expect(
                prototype.getCallRenderer.call(instance)?.(args, plainTheme, context).render(80),
            ).toEqual(["owned output"]);

            expect(
                prototype.getResultRenderer
                    .call(instance)?.(
                        result,
                        { expanded: false, isPartial: false },
                        plainTheme,
                        context,
                    )
                    .render(80),
            ).toEqual(["owned output"]);
        }

        expect(calls).toBe(1);
        expect(results).toBe(1);
    });

    it.each(["call", "result"] as const)(
        "refreshes an unchanged completed %s when a native renderer becomes available",
        (slot) => {
            const prototype = createPrototype();
            let available = false;
            const component = { render: () => ["native available"], invalidate: noop };
            const callRenderer: FakeCallRenderer = () => component;
            const resultRenderer: FakeResultRenderer = () => component;
            prototype.getCallRenderer = () => {
                if (available) return callRenderer;
                return undefined;
            };
            prototype.getResultRenderer = () => {
                if (available) return resultRenderer;
                return undefined;
            };
            installBuiltInToolRendererPatch(
                { renderCall: () => undefined, renderResult: () => undefined },
                prototype,
            );
            const instance = { toolName: "read", toolDefinition: {} };
            const args = { path: "picture.png" };
            const result = { content: [] };
            const context = { ...renderContext, args, state: {}, invalidate: noop };
            const render = () => {
                if (slot === "call")
                    return prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);

                return prototype.getResultRenderer.call(instance)?.(
                    result,
                    { expanded: false, isPartial: false },
                    plainTheme,
                    context,
                );
            };
            expect(render()?.render(80)).toEqual([]);
            available = true;
            expect(render()?.render(80)).toEqual(["native available"]);
            available = false;
            expect(render()?.render(80)).toEqual([]);
        },
    );

    it.each(["call", "result"] as const)(
        "does not freeze a native %s when its renderer is replaced at the same arguments",
        (slot) => {
            const prototype = createPrototype();
            const first = { render: () => ["first native"], invalidate: noop };
            const second = { render: () => ["second native"], invalidate: noop };
            let callRenderer: FakeCallRenderer = () => first;
            let resultRenderer: FakeResultRenderer = () => first;
            prototype.getCallRenderer = () => callRenderer;
            prototype.getResultRenderer = () => resultRenderer;
            installBuiltInToolRendererPatch(
                { renderCall: () => undefined, renderResult: () => undefined },
                prototype,
            );
            const instance = { toolName: "read", toolDefinition: {} };
            const args = { path: "picture.png" };
            const result = { content: [] };
            const context = { ...renderContext, args, state: {}, invalidate: noop };
            const render = () => {
                if (slot === "call")
                    return prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);

                return prototype.getResultRenderer.call(instance)?.(
                    result,
                    { expanded: false, isPartial: false },
                    plainTheme,
                    context,
                );
            };
            expect(render()?.render(80)).toEqual(["first native"]);
            callRenderer = () => second;
            resultRenderer = () => second;
            expect(render()?.render(80)).toEqual(["second native"]);
        },
    );

    it.each([false, true])(
        "keeps native component ownership after replacement with partial=%s",
        (partial) => {
            class NativeLabel {
                private label = "";

                setLabel(value: string): void {
                    this.label = value;
                }

                render(): string[] {
                    return [this.label];
                }

                invalidate(): void {}
            }

            const prototype = createPrototype();
            const first = new Text("first", 0, 0);
            let callRenderer: FakeCallRenderer = () => first;
            let resultRenderer: FakeResultRenderer = () => first;
            prototype.getCallRenderer = () => callRenderer;
            prototype.getResultRenderer = () => resultRenderer;
            installBuiltInToolRendererPatch(
                { renderCall: () => undefined, renderResult: () => undefined },
                prototype,
            );
            const instance = { toolName: "read", toolDefinition: {} };
            const args = { path: "picture.png" };
            const result = { content: [] };
            const context = {
                ...renderContext,
                args,
                argsComplete: !partial,
                isPartial: partial,
                state: {},
                invalidate: noop,
            };
            const firstCall = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
            const firstResult = prototype.getResultRenderer.call(instance)?.(
                result,
                { expanded: false, isPartial: partial },
                plainTheme,
                context,
            );
            const previous: Array<unknown> = [];
            const next = (lastComponent: FakeComponent | undefined) => {
                previous.push(lastComponent);
                const component = lastComponent ?? new NativeLabel();
                if (!(component instanceof NativeLabel))
                    throw new TypeError("Expected a native label");

                component.setLabel("replacement");

                return component;
            };
            callRenderer = (_args, _theme, ctx) => next(ctx.lastComponent);
            resultRenderer = (_result, _options, _theme, ctx) => next(ctx.lastComponent);
            const completedContext = {
                ...context,
                expanded: true,
                argsComplete: true,
                isPartial: false,
            };
            const call = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
                ...completedContext,
                lastComponent: firstCall,
            });
            const renderedResult = prototype.getResultRenderer.call(instance)?.(
                result,
                { expanded: true, isPartial: false },
                plainTheme,
                { ...completedContext, lastComponent: firstResult },
            );
            expect(call?.render(80)).toEqual(["replacement"]);
            expect(renderedResult?.render(80)).toEqual(["replacement"]);
            expect(previous).toEqual([undefined, undefined]);
        },
    );

    it("refreshes completed third-party output when its tool definition changes", () => {
        const prototype = createPrototype();
        installThirdPartyToolRendererPatch(undefined, prototype);
        const instance = { toolName: "inventory", toolDefinition: { label: "First inventory" } };
        const args = { query: "items" };
        const context = { ...renderContext, args, state: {}, invalidate: noop };
        const render = () =>
            prototype.getCallRenderer
                .call(instance)?.(args, plainTheme, context)
                .render(80)
                .join("\n");
        expect(render()).toContain("First inventory");
        instance.toolDefinition = { label: "Second inventory" };
        expect(render()).toContain("Second inventory");
    });

    it.each([false, true])("preserves original renderer reuse with partial=%s", (isPartial) => {
        const prototype = createPrototype();
        const calls: Array<unknown> = [];
        const results: Array<unknown> = [];
        const originalCall: FakeCallRenderer = (_args, _theme, context) => {
            calls.push(context.lastComponent);
            const component = context.lastComponent ?? new Text("", 0, 0);
            if (!(component instanceof Text)) throw new Error("Expected native text");

            component.setText("native call");

            return component;
        };

        const originalResult: FakeResultRenderer = (_result, options, _theme, context) => {
            results.push(context.lastComponent);
            const component = context.lastComponent ?? new Text("", 0, 0);
            if (!(component instanceof Text)) throw new Error("Expected native text");

            let label = "native result";
            if (options.expanded) label = "expanded result";
            component.setText(label);

            return component;
        };

        prototype.getCallRenderer = () => originalCall;
        prototype.getResultRenderer = () => originalResult;
        installBuiltInToolRendererPatch(
            { renderCall: () => undefined, renderResult: () => undefined },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "read",
            builtInToolDefinition: {},
        };
        const context = {
            ...renderContext,
            isPartial,
            cwd: "/workspace",
            invalidate: noop,
            state: {},
        };

        const args = {};
        const result = { content: [] };

        const firstCall = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        const firstResult = prototype.getResultRenderer.call(instance)?.(
            result,
            { expanded: false, isPartial },
            plainTheme,
            context,
        );
        const callComponent = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
            ...context,
            expanded: true,
            lastComponent: firstCall,
        });
        const resultComponent = prototype.getResultRenderer.call(instance)?.(
            result,
            { expanded: true, isPartial },
            plainTheme,
            { ...context, expanded: true, lastComponent: firstResult },
        );

        expect(callComponent?.render(80).map((line) => line.trimEnd())).toEqual(["native call"]);
        expect(resultComponent?.render(80).map((line) => line.trimEnd())).toEqual([
            "expanded result",
        ]);

        expect(calls[0]).toBeUndefined();
        expect(results[0]).toBeUndefined();
        expect(calls[1]).toBeInstanceOf(Text);
        expect(results[1]).toBeInstanceOf(Text);
        expect(calls[1]).not.toBe(results[1]);
    });

    it("isolates native fallbacks from custom components and other rows", () => {
        const prototype = createPrototype();
        const previous: Array<unknown> = [];
        const originalResult: FakeResultRenderer = (_result, _options, _theme, context) => {
            previous.push(context.lastComponent);
            const component = context.lastComponent ?? new Text("", 0, 0);
            if (!(component instanceof Text)) throw new Error("Expected native text");

            component.setText("image note");

            return component;
        };
        prototype.getResultRenderer = () => originalResult;
        let useFallback = false;
        installBuiltInToolRendererPatch(
            {
                renderCall: () => undefined,
                renderResult: () => {
                    if (useFallback) return undefined;

                    return { render: () => ["custom text result"], invalidate: noop };
                },
            },
            prototype,
        );
        const instance = { toolName: "read", builtInToolDefinition: {} };
        const context = { ...renderContext, cwd: "/workspace", invalidate: noop, state: {} };
        const render = (row: FakeToolExecutionInstance, lastComponent?: FakeComponent) =>
            prototype.getResultRenderer.call(row)?.(
                { content: [] },
                { expanded: true, isPartial: false },
                plainTheme,
                { ...context, lastComponent },
            );
        const custom = render(instance);
        useFallback = true;
        const native = render(instance, custom);
        expect(native?.render(80).map((line) => line.trimEnd())).toEqual(["image note"]);
        useFallback = false;
        const customAgain = render(instance, native);
        useFallback = true;
        expect(
            render(instance, customAgain)
                ?.render(80)
                .map((line) => line.trimEnd()),
        ).toEqual(["image note"]);

        expect(previous[0]).toBeUndefined();
        expect(previous[1]).toBeInstanceOf(Text);

        render({ toolName: "read", builtInToolDefinition: {} }, native);
        expect(previous[2]).toBeUndefined();
    });

    it("does not cache streaming rows", () => {
        const prototype = createPrototype();
        let callRenders = 0;
        installBuiltInToolRendererPatch(
            {
                renderCall: () => {
                    callRenders += 1;

                    return { render: () => ["streaming"], invalidate: noop };
                },
                renderResult: () => undefined,
            },
            prototype,
        );
        const instance: FakeToolExecutionInstance = {
            toolName: "write",
            builtInToolDefinition: {},
        };
        const context = {
            ...renderContext,
            argsComplete: false,
            isPartial: true,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
            state: {},
        };
        const first = prototype.getCallRenderer.call(instance)?.({}, plainTheme, context);
        prototype.getCallRenderer.call(instance)?.({}, plainTheme, {
            ...context,
            lastComponent: first,
        });

        expect(callRenders).toBe(2);
    });

    it("reuses completed third-party components without freezing width", () => {
        const prototype = createPrototype();
        let callRenders = 0;
        const plugin: ThirdPartyToolRendererPlugin = {
            name: "completed-row-plugin",
            matches: (toolName) => toolName === "completed_tool",
            createRenderer: () => ({
                renderCall: () => {
                    callRenders += 1;

                    return {
                        render: (width) => [`completed:${width}`],
                        invalidate: noop,
                    };
                },
                renderResult: () => ({ render: () => [], invalidate: noop }),
            }),
        };
        installThirdPartyToolRendererPatch({ renderers: [plugin] }, prototype);
        const instance: FakeToolExecutionInstance = {
            toolName: "completed_tool",
            toolDefinition: {},
        };
        const context = {
            ...renderContext,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
            state: {},
        };

        const args = {};
        const first = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        const repeated = prototype.getCallRenderer.call(instance)?.(args, plainTheme, {
            ...context,
            lastComponent: first,
        });

        expect(repeated).toBe(first);
        expect(repeated?.render(120)).toEqual(["completed:120"]);
        expect(repeated?.render(45)).toEqual(["completed:45"]);
        expect(callRenders).toBe(1);
    });

    it("does not root abandoned renderer components through the completed-line LRU", async () => {
        class RetainedPreview {
            render(): string[] {
                return ["small collapsed preview"];
            }

            invalidate(): void {}
        }

        const prototype = createPrototype();
        installBuiltInToolRendererPatch(
            {
                renderCall: () => new RetainedPreview(),
                renderResult: () => undefined,
            },
            prototype,
        );

        function renderAbandonedRow(): void {
            const instance: FakeToolExecutionInstance = {
                toolName: "write",
                builtInToolDefinition: {},
            };
            const component = prototype.getCallRenderer.call(instance)?.({}, plainTheme, {
                ...renderContext,
                cwd: "/workspace",
                state: {},
                invalidate: noop,
            });
            expect(component?.render(80)).toEqual(["small collapsed preview"]);
        }

        try {
            renderAbandonedRow();
            expect(toolRendererPatchStats(prototype).completedLineCacheEntries).toBeGreaterThan(0);

            // The row invalidation WeakRef keeps a newly observed row alive until this job ends.
            await setImmediate();
            expect(queryObjects(RetainedPreview, { format: "count" })).toBe(0);
        } finally {
            configureBuiltInToolRendererPatch(false, undefined, prototype);
        }
    });

    it("releases abandoned cached lines without evicting live completed components", async () => {
        class CachedLines extends Array<string> {}

        const prototype = createPrototype();
        let lineRenders = 0;
        installBuiltInToolRendererPatch(
            {
                renderCall: (_tool, _args, _theme, context) => ({
                    render(width) {
                        lineRenders += 1;
                        const lines = new CachedLines();
                        lines.push(`${context.toolCallId}:${width}`);

                        return lines;
                    },
                    invalidate: noop,
                }),
                renderResult: () => undefined,
            },
            prototype,
        );

        function createRow(id: string): FakeComponent {
            const component = prototype.getCallRenderer.call({ toolName: "read" })?.(
                {},
                plainTheme,
                {
                    ...renderContext,
                    toolCallId: id,
                    cwd: "/workspace",
                    state: {},
                    invalidate: noop,
                },
            );
            if (component === undefined) throw new Error("Expected completed component");

            component.render(80);

            return component;
        }

        try {
            const live = createRow("live");

            for (let index = 0; index < 20; index++) createRow(`abandoned-${index}`);

            // Cross the WeakRef job boundary, collect dead wrappers, run their cleanup,
            // then collect the released arrays. This checks reachability, not heap/timing.
            for (let attempt = 0; attempt < 10; attempt++) {
                await setImmediate();

                if (queryObjects(CachedLines, { format: "count" }) === 1) break;
            }

            expect(queryObjects(CachedLines, { format: "count" })).toBe(1);
            expect(toolRendererPatchStats(prototype).completedLineCacheEntries).toBe(1);
            expect(live.render(80)).toEqual(["live:80"]);
            expect(lineRenders).toBe(21);
            expect(live.render(40)).toEqual(["live:40"]);
            expect(lineRenders).toBe(22);
        } finally {
            configureBuiltInToolRendererPatch(false, undefined, prototype);
        }
    });

    it("preserves frame values and budgets through generated shared-cache histories", () => {
        const operation = fc.record({
            kind: fc.constantFrom("store", "read", "clear", "reset", "resize"),
            owner: fc.integer({ min: 0, max: 2 }),
            width: fc.constantFrom(40, 80),
            size: fc.integer({ min: 0, max: 80 }),
        });
        fc.assert(
            fc.property(fc.array(operation, { minLength: 12, maxLength: 50 }), (operations) => {
                clearCompletedLineCache();
                const caches = [
                    new RenderedLineCache(),
                    new RenderedLineCache(),
                    new RenderedLineCache(),
                ];

                const model = new Map<number, { width: number; line: string; bytes: number }>();
                let maxBytes = 128;
                let maxEntries = 2;
                configureCompletedLineCache({ maxBytes, maxEntries });
                try {
                    for (const { kind, owner, width, size } of operations) {
                        const cache = caches[owner];
                        if (cache === undefined) throw new Error("Missing cache fixture");

                        if (kind === "reset") {
                            clearCompletedLineCache();
                            model.clear();
                        }

                        if (kind === "resize") {
                            const nextBytes = 64 + size;
                            if (maxBytes !== nextBytes || maxEntries !== owner + 1) model.clear();
                            maxBytes = nextBytes;
                            maxEntries = owner + 1;
                            configureCompletedLineCache({ maxBytes, maxEntries });
                        }

                        if (kind === "clear") {
                            cache.clear();
                            model.delete(owner);
                        }

                        if (kind === "store") {
                            const line = "x".repeat(size);
                            cache.set(width, [line]);
                            model.delete(owner);
                            const bytes = size + 16;
                            if (bytes <= maxBytes) {
                                while (
                                    [...model.values()].reduce(
                                        (sum, value) => sum + value.bytes,
                                        0,
                                    ) +
                                        bytes >
                                        maxBytes ||
                                    model.size >= maxEntries
                                ) {
                                    const oldest = model.keys().next().value;
                                    if (oldest === undefined)
                                        throw new Error("Empty reference budget");

                                    model.delete(oldest);
                                }

                                model.set(owner, { width, line, bytes });
                            }
                        }

                        if (kind === "read") {
                            const expected = model.get(owner);
                            let expectedLines: string[] | undefined;
                            if (expected?.width === width) {
                                expectedLines = [expected.line];
                                model.delete(owner);
                                model.set(owner, expected);
                            }

                            expect(cache.get(width)).toEqual(expectedLines);
                        }

                        const stats = completedLineCacheStats();
                        expect(stats.completedLineCacheBytes).toBe(
                            [...model.values()].reduce((sum, value) => sum + value.bytes, 0),
                        );

                        expect(stats.completedLineCacheEntries).toBe(model.size);
                        expect(stats.completedLineCacheBytes).toBeLessThanOrEqual(maxBytes);
                        expect(stats.completedLineCacheEntries).toBeLessThanOrEqual(maxEntries);
                    }
                } finally {
                    clearCompletedLineCache();
                    configureCompletedLineCache({ maxBytes: 64 * 1024 * 1024, maxEntries: 10_000 });
                }
            }),
            { ...propertyReplayParameters(), numRuns: 80 },
        );
    });

    it("isolates interleaved native and adapter rows through real host updates", () => {
        initTheme("dark");
        const terminal = new VirtualTerminal(100, 20);
        const tui = new TuiMainScreen(terminal);
        const nativeOptions = {
            renderCall: (_name, args, _theme, context) =>
                new Text(
                    `native-call:${context.toolCallId}:${stringField(jsonValueParser.parse(args), "path")}`,
                    0,
                    0,
                ),
            renderResult: (_name, _result, _options, _theme, context) =>
                new Text(
                    `native-result:${context.toolCallId}:${context.isError}:${context.expanded}`,
                    0,
                    0,
                ),
        } satisfies Parameters<typeof configureBuiltInToolRendererPatch>[1];
        const plugin: ThirdPartyToolRendererPlugin = {
            name: "isolated-rows",
            matches: (name) => name === "fixture_tool",
            createRenderer: () => ({
                renderCall: (_args, _theme, context) =>
                    new Text(`adapter-call:${context.toolCallId}`, 0, 0),
                renderResult: (_result, _options, _theme, context) =>
                    new Text(
                        `adapter-result:${context.toolCallId}:${context.isError}:${context.expanded}`,
                        0,
                        0,
                    ),
            }),
        };
        configureBuiltInToolRendererPatch(true, nativeOptions);
        configureThirdPartyToolRendererPatch(true, { renderers: [plugin] });
        const make = (name: string, id: string) => {
            let definition = {};
            if (name === "read") definition = createReadToolDefinition("/workspace");

            const row = new ToolExecutionComponent(
                name,
                id,
                { path: "old.txt" },
                undefined,
                definition,
                tui,
                "/workspace",
            );
            row.setArgsComplete();
            row.updateResult({ content: [], isError: false });

            return row;
        };
        try {
            const first = make("read", "native-first");
            const second = make("read", "native-second");
            const adapter = make("fixture_tool", "adapter-first");
            const firstBefore = first.render(100);
            const adapterBefore = adapter.render(100);
            expect(stripVTControlCharacters(adapterBefore.join("\n"))).toContain(
                "adapter-call:adapter-first",
            );

            expect(stripVTControlCharacters(adapterBefore.join("\n"))).toContain(
                "adapter-result:adapter-first:false:false",
            );

            second.render(100);
            second.updateArgs({ path: "new.txt" });
            second.setExpanded(true);
            second.updateResult({ content: [], isError: true });
            expect(stripVTControlCharacters(second.render(100).join("\n"))).toContain(
                "native-call:native-second:new.txt",
            );

            expect(stripVTControlCharacters(second.render(100).join("\n"))).toContain(
                "native-result:native-second:true:true",
            );

            expect(first.render(100)).toEqual(firstBefore);
            expect(adapter.render(100)).toEqual(adapterBefore);

            for (const width of [40, 100]) {
                first.invalidate();
                adapter.invalidate();
                expect(first.render(width)).toEqual(make("read", "native-first").render(width));
                expect(adapter.render(width)).toEqual(
                    make("fixture_tool", "adapter-first").render(width),
                );
            }
        } finally {
            configureBuiltInToolRendererPatch(false);
            configureThirdPartyToolRendererPatch(false);
            tui.stop();
            terminal.dispose();
        }
    });

    it("keeps current owner output through late callbacks and shared-cache lifecycle changes", () => {
        const prototype = createPrototype();
        const callbacks: Array<() => void> = [];
        let revision = "before";
        const options = {
            renderCall: (_name, args, _theme, context) => {
                callbacks.push(context.invalidate);
                const content = `${stringField(jsonValueParser.parse(args), "path")}:${revision}`;
                return new Text(content, 0, 0);
            },
            renderResult: () => undefined,
        } satisfies Parameters<typeof configureBuiltInToolRendererPatch>[1];
        const first = { toolName: "read" };
        const second = { toolName: "read" };
        const context = { ...renderContext, cwd: "/workspace", state: {}, invalidate: noop };
        const argumentsByPath = new Map(
            ["old", "other", "current"].map((path) => [path, { path }]),
        );
        const draw = (owner: typeof first, path: string) => {
            const args = argumentsByPath.get(path);
            if (args === undefined) throw new Error("Missing fixture arguments");

            const component = prototype.getCallRenderer.call(owner)?.(args, plainTheme, context);
            if (component === undefined) throw new Error("Missing owner component");
            return component
                .render(80)
                .map(stripVTControlCharacters)
                .map((line) => line.trimEnd());
        };
        configureBuiltInToolRendererPatch(true, options, prototype);
        try {
            expect(draw(first, "old")).toEqual(["old:before"]);
            expect(draw(second, "other")).toEqual(["other:before"]);
            const obsolete = callbacks[0];
            expect(draw(first, "current")).toEqual(["current:before"]);
            revision = "ready";
            obsolete?.();
            expect(draw(first, "current")).toEqual(["current:ready"]);
            expect(draw(second, "other")).toEqual(["other:before"]);
            configureCompletedLineCache({ maxBytes: 256, maxEntries: 1 });
            expect(completedLineCacheStats().completedLineCacheEntries).toBe(0);
            expect(draw(first, "current")).toEqual(["current:ready"]);
            expect(draw(second, "other")).toEqual(["other:before"]);
            configureBuiltInToolRendererPatch(false, undefined, prototype);
            expect(completedLineCacheStats().completedLineCacheBytes).toBe(0);
            configureBuiltInToolRendererPatch(false, undefined, prototype);
            configureBuiltInToolRendererPatch(true, options, prototype);
            expect(draw(second, "other")).toEqual(["other:ready"]);
        } finally {
            configureBuiltInToolRendererPatch(false, undefined, prototype);
            configureCompletedLineCache({ maxBytes: 64 * 1024 * 1024, maxEntries: 10_000 });
        }
    });

    it("bounds completed rendered lines with least-recently-used eviction", () => {
        const prototype = createPrototype();
        configureCompletedLineCache({ maxBytes: 8 * 1024 * 1024, maxEntries: 10 });
        const lineRenderCounts: number[] = [];
        let rendererIndex = 0;
        const options = {
            renderCall: () => {
                const index = rendererIndex;
                rendererIndex += 1;
                lineRenderCounts[index] = 0;

                return {
                    render: () => {
                        lineRenderCounts[index] = (lineRenderCounts[index] ?? 0) + 1;
                        return [`${index}:${"x".repeat(2 * 1024 * 1024)}`];
                    },
                    invalidate: noop,
                };
            },
            renderResult: () => undefined,
        } satisfies Parameters<typeof configureBuiltInToolRendererPatch>[1];
        installBuiltInToolRendererPatch(options, prototype);
        installBuiltInToolRendererPatch(options, prototype);
        const before = toolRendererPatchStats(prototype);

        const components: FakeComponent[] = [];
        for (let index = 0; index < 6; index += 1) {
            const instance: FakeToolExecutionInstance = {
                toolName: "read",
                builtInToolDefinition: {},
            };
            const component = prototype.getCallRenderer.call(instance)?.(
                { path: `large-${index}.txt` },
                plainTheme,
                {
                    ...renderContext,
                    cwd: "/workspace",
                    invalidate: noop,
                    lastComponent: undefined,
                },
            );
            if (component === undefined) throw new Error("expected completed renderer");

            components.push(component);
            component.render(80);
        }

        const filled = toolRendererPatchStats(prototype);
        expect(filled.completedLineCacheBytes).toBeLessThanOrEqual(
            filled.completedLineCacheLimitBytes,
        );

        expect(filled.completedLineCacheEntries).toBeLessThan(components.length);
        expect(filled.completedLineCacheEntries).toBeLessThanOrEqual(
            filled.completedLineCacheLimitEntries,
        );

        expect(filled.completedLineCacheEvictions).toBeGreaterThan(
            before.completedLineCacheEvictions,
        );

        components[0]?.render(80);
        expect(lineRenderCounts[0]).toBe(2);
        const afterReuse = toolRendererPatchStats(prototype);
        expect(afterReuse.completedLineCacheBytes).toBeLessThanOrEqual(
            afterReuse.completedLineCacheLimitBytes,
        );

        configureCompletedLineCache({ maxBytes: 4 * 1024 * 1024, maxEntries: 2 });
        components.at(-1)?.render(80);
        const afterReconfiguration = toolRendererPatchStats(prototype);
        expect(afterReconfiguration.completedLineCacheBytes).toBeLessThanOrEqual(
            afterReconfiguration.completedLineCacheLimitBytes,
        );

        expect(afterReconfiguration.completedLineCacheEntries).toBeLessThanOrEqual(2);

        configureBuiltInToolRendererPatch(false, undefined, prototype);
        expect(toolRendererPatchStats(prototype).completedLineCacheBytes).toBe(0);

        const lruProto = createPrototype();
        configureCompletedLineCache({ maxBytes: 8 * 1024 * 1024, maxEntries: 2 });
        let renderCountA = 0;
        let renderCountB = 0;
        let renderCountC = 0;
        const lruOptions = {
            renderCall: (_toolName, args) => {
                const name = stringField(jsonValueParser.parse(args), "name");
                if (name === undefined) {
                    throw new Error("expected named fixture arguments");
                }

                return {
                    render: () => {
                        if (name === "A") renderCountA += 1;
                        if (name === "B") renderCountB += 1;
                        if (name === "C") renderCountC += 1;
                        return [`line ${name}`];
                    },
                    invalidate: noop,
                };
            },
            renderResult: () => undefined,
        } satisfies Parameters<typeof configureBuiltInToolRendererPatch>[1];
        installBuiltInToolRendererPatch(lruOptions, lruProto);

        const compA = lruProto.getCallRenderer.call({
            toolName: "read",
            builtInToolDefinition: {},
        })?.({ name: "A" }, plainTheme, {
            ...renderContext,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
        });
        const compB = lruProto.getCallRenderer.call({
            toolName: "read",
            builtInToolDefinition: {},
        })?.({ name: "B" }, plainTheme, {
            ...renderContext,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
        });
        const compC = lruProto.getCallRenderer.call({
            toolName: "read",
            builtInToolDefinition: {},
        })?.({ name: "C" }, plainTheme, {
            ...renderContext,
            cwd: "/workspace",
            invalidate: noop,
            lastComponent: undefined,
        });

        if (!compA || !compB || !compC) throw new Error("expected components");

        compA.render(80);
        compB.render(80);
        expect(renderCountA).toBe(1);
        expect(renderCountB).toBe(1);

        compA.render(80);
        expect(renderCountA).toBe(1);

        compC.render(80);
        expect(renderCountC).toBe(1);

        compA.render(80);
        expect(renderCountA).toBe(1);

        compB.render(80);
        expect(renderCountB).toBe(2);

        configureBuiltInToolRendererPatch(false, undefined, lruProto);
        configureCompletedLineCache({ maxBytes: 64 * 1024 * 1024, maxEntries: 10_000 });
    });

    it("scopes patch cache resets and ignores stale invalidation callbacks after reconfigure", () => {
        const prototype = createPrototype();
        const unrelatedCache = new RenderedLineCache();
        unrelatedCache.set(80, ["unrelated"]);

        let capturedInvalidate: (() => void) | undefined;
        let renders = 0;
        let refreshes = 0;
        configureBuiltInToolRendererPatch(
            true,
            {
                renderCall(_toolName, _args, _theme, context) {
                    renders += 1;
                    if (renders === 1) capturedInvalidate = context.invalidate;
                    return { render: () => [`render-${renders}`], invalidate: noop };
                },
                renderResult: () => undefined,
            },
            prototype,
        );

        const instance: FakeToolExecutionInstance = {
            toolName: "read",
            builtInToolDefinition: {},
        };
        const args = { path: "a.ts" };
        const context = {
            ...renderContext,
            invalidate: () => {
                refreshes += 1;
            },
            lastComponent: undefined,
            state: {},
        };

        const first = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        expect(first?.render(80)).toEqual(["render-1"]);

        configureBuiltInToolRendererPatch(
            true,
            {
                renderCall: () => {
                    renders += 1;
                    return { render: () => [`render-${renders}`], invalidate: noop };
                },
                renderResult: () => undefined,
            },
            prototype,
        );

        const second = prototype.getCallRenderer.call(instance)?.(args, plainTheme, context);
        expect(second?.render(80)).toEqual(["render-2"]);
        expect(unrelatedCache.get(80)).toEqual(["unrelated"]);

        capturedInvalidate?.();
        expect(refreshes).toBe(0);
        expect(prototype.getCallRenderer.call(instance)?.(args, plainTheme, context)).toBe(second);

        configureBuiltInToolRendererPatch(false, undefined, prototype);
        expect(unrelatedCache.get(80)).toEqual(["unrelated"]);
        unrelatedCache.clear();
    });
});
