import {
    RenderedLineCache,
    RenderedLineCacheGroup,
    completedLineCacheStats,
} from "../../rendering/rendered-line-cache.ts";
import { glowupRenderingAdapter } from "../../tools/protocol/renderer.ts";
import {
    ToolExecutionComponent,
    type AgentToolResult,
    type Theme,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import Type from "typebox";
import { lazyCompile } from "../../unknown-values.ts";
import { Value } from "typebox/value";
import { jsonValueParser } from "../../json-value.ts";
import { outputSchemaParser } from "../../tools/schema-rendering.ts";
import { emptyComponent } from "../../rendering/component.ts";
import { inheritSyntaxComponent } from "../../rendering/syntax/component-owner.ts";
import type {
    BuiltInToolRenderContext,
    BuiltInToolRendererOptions,
    PiRendererDefinition,
    PiToolRenderContext,
    ToolCallArguments,
    ToolExecutionInstance,
} from "../../tools/built-in/context.ts";
import {
    canonicalBuiltInToolName,
    compatBuiltInToolName,
    nativeBuiltInToolName,
    type BuiltInToolName,
} from "../../tools/built-in/names.ts";
import {
    createThirdPartyToolRenderer,
    hasGlowupRenderingAdapter,
    hasThirdPartyToolRendererPlugin,
    shouldPreserveThirdPartyToolRenderer,
} from "../../tools/renderers.ts";
import {
    executionPhase,
    type ThirdPartyToolRenderContext,
    type ThirdPartyToolRenderer,
    type ThirdPartyToolRenderingOptions,
    type ThirdPartyToolResult,
} from "../../tools/types.ts";

const BUILT_IN_RENDERER_PATCH_STATE_KEY = Symbol.for("zigai.pi-glowup.built-in-renderer-state");
const THIRD_PARTY_RENDERER_PATCH_STATE_KEY = Symbol.for(
    "zigai.pi-glowup.third-party-renderer-state",
);
const MAX_THIRD_PARTY_RENDERERS = 100;
const rowInvalidationValidator = lazyCompile(
    Type.Object({ invalidate: Type.Function([], Type.Void()) }),
);
const deferredRowRefreshValidator = lazyCompile(
    Type.Object({
        args: Type.Unknown(),
        updateArgs: Type.Function([Type.Unknown()], Type.Void()),
    }),
);

type RenderShellMode = NonNullable<PiRendererDefinition["renderShell"]>;
type ThemeForeground = Parameters<Theme["fg"]>[0];
type ThemeBackground = Parameters<Theme["bg"]>[0];
type ToolExecutionPrototypeOwner = typeof ToolExecutionComponent.prototype | ToolExecutionPrototype;
type ToolCallRenderer = NonNullable<PiRendererDefinition["renderCall"]>;
type ToolResultRenderer = NonNullable<PiRendererDefinition["renderResult"]>;

type RendererPatchWrappers = {
    readonly getCallRenderer: NonNullable<ToolExecutionPrototype["getCallRenderer"]>;
    readonly getResultRenderer: NonNullable<ToolExecutionPrototype["getResultRenderer"]>;
    readonly getRenderShell: NonNullable<ToolExecutionPrototype["getRenderShell"]>;
    readonly hasRendererDefinition: NonNullable<ToolExecutionPrototype["hasRendererDefinition"]>;
};

type RenderSlot = "call" | "result";
type RendererCallback = ToolCallRenderer | ToolResultRenderer;
type RendererOwner = RendererCallback | ThirdPartyToolRenderer;

type NativeRender = {
    readonly owner: RendererOwner;
    readonly component: Component;
};

type CompletedRender = {
    readonly component: Component;
    readonly signature: readonly unknown[];
    readonly definition: PiRendererDefinition | undefined;
    readonly fallback: { readonly owner: RendererOwner | undefined } | undefined;
};

// Getter wrappers are transient; their persistent renderer owns reusable components.
const rendererOwners = new WeakMap<RendererCallback, ThirdPartyToolRenderer>();

function withRendererOwner<T extends RendererCallback>(
    callback: T,
    owner: ThirdPartyToolRenderer,
): T {
    rendererOwners.set(callback, owner);
    return callback;
}

function rendererOwner(callback: RendererCallback | undefined): RendererOwner | undefined {
    if (callback === undefined) return undefined;

    return rendererOwners.get(callback) ?? callback;
}

type RenderInvalidation = {
    readonly invalidate: () => void;
    refresh: () => void;
    rendered: Component | undefined;
};

type CompletedRenderSlots = {
    generation: number;
    call?: CompletedRender;
    result?: CompletedRender;
    readonly invalidations: Partial<Record<RenderSlot, RenderInvalidation>>;
};

type BuiltInRendererPatchState = {
    enabled: boolean;
    renderingOptions: BuiltInToolRendererOptions;
    completedRenders: CompletedRenderStore;
    readonly originalGetCallRenderer: ToolExecutionPrototype["getCallRenderer"];
    readonly originalGetResultRenderer: ToolExecutionPrototype["getResultRenderer"];
    readonly originalGetRenderShell: ToolExecutionPrototype["getRenderShell"];
    readonly originalHasRendererDefinition: ToolExecutionPrototype["hasRendererDefinition"];
    readonly wrappers: RendererPatchWrappers;
};

type ThirdPartyRendererPatchState = {
    enabled: boolean;
    renderingOptions: ThirdPartyToolRenderingOptions | undefined;
    completedRenders: CompletedRenderStore;

    readonly rendererCache: Map<
        string,
        { readonly definition: unknown; readonly renderer: ThirdPartyToolRenderer }
    >;

    readonly originalGetCallRenderer: ToolExecutionPrototype["getCallRenderer"];
    readonly originalGetResultRenderer: ToolExecutionPrototype["getResultRenderer"];
    readonly originalGetRenderShell: ToolExecutionPrototype["getRenderShell"];
    readonly originalHasRendererDefinition: ToolExecutionPrototype["hasRendererDefinition"];
    readonly wrappers: RendererPatchWrappers;
};

function shouldCacheCompletedLines(toolName: BuiltInToolName): boolean {
    return toolName !== "edit";
}

function shouldCacheThirdPartyCompletedLines(toolName: string): boolean {
    if (toolName === "apply_patch") return false;
    return canonicalBuiltInToolName(toolName) !== "edit";
}

type ToolExecutionPrototypeMethods = {
    getCallRenderer?: (this: ToolExecutionInstance) => ToolCallRenderer | undefined;
    getResultRenderer?: (this: ToolExecutionInstance) => ToolResultRenderer | undefined;
    getRenderShell?: (this: ToolExecutionInstance) => RenderShellMode;
    hasRendererDefinition?: (this: ToolExecutionInstance) => boolean;
};

type ToolExecutionPatchMetadata = object & {
    [BUILT_IN_RENDERER_PATCH_STATE_KEY]?: BuiltInRendererPatchState;
    [THIRD_PARTY_RENDERER_PATCH_STATE_KEY]?: ThirdPartyRendererPatchState;
};

type ToolExecutionPrototype = ToolExecutionPrototypeMethods & ToolExecutionPatchMetadata;

const prototypeMethodsSchema = Type.Object({
    getCallRenderer: Type.Optional(Type.Function([], Type.Unknown())),
    getResultRenderer: Type.Optional(Type.Function([], Type.Unknown())),
    getRenderShell: Type.Optional(Type.Function([], Type.Unknown())),
    hasRendererDefinition: Type.Optional(Type.Function([], Type.Unknown())),
});

/** The only bridge across Pi's erased private getter declarations. */
function checkedToolExecutionPrototype(owner: ToolExecutionPrototypeOwner): ToolExecutionPrototype {
    if (Value.Errors(prototypeMethodsSchema, owner).length !== 0) {
        throw new TypeError("Invalid Pi tool execution prototype methods");
    }

    // SAFETY: Explicit owners already implement ToolExecutionPrototype. The other union
    // member is Pi's concrete prototype: its private getters return the constructor's
    // renderer-pair fields. ToolExecutionInstance.toolDefinition derives from that same
    // constructor owner, including renderShell (which the getter defaults to "default").
    // We do not specialize schema-specific callbacks to an arbitrary parameter schema.
    // The SDK .d.ts erases those getter signatures, so TS cannot express this bridge.
    // Checks above reject non-callable optional methods without invoking a row getter.
    // Symbol state belongs exclusively to the two installers below; never clone the owner
    // or wrap its methods, since restoration and completed-render caching use identity.
    // Optional owned metadata needs no assertion; only the four erased methods do.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Pi erases private renderer signatures; checked slots follow the SDK constructor contract.
    return owner as ToolExecutionPrototypeMethods;
}

const THEME_FOREGROUNDS: readonly ThemeForeground[] = [
    "accent",
    "border",
    "borderAccent",
    "borderMuted",
    "success",
    "error",
    "warning",
    "muted",
    "dim",
    "text",
    "thinkingText",
    "scrollbarTrack",
    "scrollbarThumb",
    "searchMatchText",
    "userMessageText",
    "customMessageText",
    "customMessageLabel",
    "toolTitle",
    "toolOutput",
    "mdHeading",
    "mdLink",
    "mdLinkUrl",
    "mdCode",
    "mdCodeBlock",
    "mdCodeBlockBorder",
    "mdQuote",
    "mdQuoteBorder",
    "mdHr",
    "mdListBullet",
    "toolDiffAdded",
    "toolDiffRemoved",
    "toolDiffContext",
    "syntaxComment",
    "syntaxKeyword",
    "syntaxFunction",
    "syntaxVariable",
    "syntaxString",
    "syntaxNumber",
    "syntaxType",
    "syntaxOperator",
    "syntaxPunctuation",
    "thinkingOff",
    "thinkingMinimal",
    "thinkingLow",
    "thinkingMedium",
    "thinkingHigh",
    "thinkingXhigh",
    "thinkingMax",
    "bashMode",
];

const THEME_BACKGROUNDS: readonly ThemeBackground[] = [
    "selectedBg",
    "searchMatchBg",
    "userMessageBg",
    "customMessageBg",
    "toolPendingBg",
    "toolSuccessBg",
    "toolErrorBg",
];

let currentRenderTheme:
    | {
          readonly theme: Theme;
          readonly fingerprint: string;
      }
    | undefined;
let renderThemeResetQueued = false;

function renderThemeFingerprint(theme: Theme): string {
    if (currentRenderTheme?.theme === theme) {
        return currentRenderTheme.fingerprint;
    }

    const parts: string[] = [];
    for (const color of THEME_FOREGROUNDS) {
        parts.push(theme.fg(color, "x"));
    }

    for (const color of THEME_BACKGROUNDS) {
        parts.push(theme.bg(color, "x"));
    }

    const fingerprint = parts.join("\u0000");
    currentRenderTheme = { theme, fingerprint };

    if (!renderThemeResetQueued) {
        renderThemeResetQueued = true;
        queueMicrotask(() => {
            currentRenderTheme = undefined;
            renderThemeResetQueued = false;
        });
    }

    return fingerprint;
}

function sameRenderSignature(previous: readonly unknown[], current: readonly unknown[]): boolean {
    if (previous.length !== current.length) return false;
    return previous.every((value, index) => Object.is(value, current[index]));
}

const completedComponentBases = new WeakMap<Component, Component>();
const completedComponentCaches = new WeakMap<Component, RenderedLineCache>();

function wrapWithLineCache(component: Component, group?: RenderedLineCacheGroup): Component {
    const base = completedComponentBases.get(component) ?? component;
    const cache = new RenderedLineCache(group);
    const wrapper: Component = {
        render(width) {
            const cached = cache.get(width);
            if (cached !== undefined) return cached;

            const lines = base.render(width);
            cache.set(width, lines);

            return lines;
        },
        handleMouse(event) {
            return base.handleMouse?.(event);
        },
        invalidate() {
            // Pi broadly invalidates transcript children for editor-only repaints. Semantic
            // changes replace this wrapper, while renderer invalidations clear its cache slot.
        },
    };

    completedComponentBases.set(wrapper, base);
    completedComponentCaches.set(wrapper, cache);
    inheritSyntaxComponent(wrapper, base);

    return wrapper;
}

function releaseCompletedRender(render: CompletedRender | undefined): void {
    if (render !== undefined) completedComponentCaches.get(render.component)?.clear();
}

class CompletedRenderStore {
    private readonly slotsByInstance = new WeakMap<ToolExecutionInstance, CompletedRenderSlots>();
    private readonly lineCacheGroup = new RenderedLineCacheGroup();
    private generation = 0;

    reset(): void {
        this.generation += 1;
        this.lineCacheGroup.clear();
    }

    clearInstance(instance: ToolExecutionInstance): void {
        const slots = this.slotsByInstance.get(instance);
        if (slots === undefined) return;

        releaseCompletedRender(slots.call);
        releaseCompletedRender(slots.result);
        delete slots.call;
        delete slots.result;
    }

    clearSlot(instance: ToolExecutionInstance, slot: RenderSlot): void {
        const slots = this.slotsByInstance.get(instance);
        if (slots === undefined) return;

        releaseCompletedRender(slots[slot]);
        delete slots[slot];
    }

    renderSlot(options: {
        readonly instance: ToolExecutionInstance;
        readonly slot: RenderSlot;
        readonly signature: readonly unknown[] | undefined;
        readonly invalidate: () => void;
        readonly cacheLines?: boolean;
        readonly fallbackOwner?: RendererOwner | undefined;
        readonly render: (invalidate: () => void, useFallback: () => void) => Component;
    }): Component {
        const definition = options.instance.toolDefinition;
        const existingSlots = this.slotsByInstance.get(options.instance);
        let cached: CompletedRender | undefined;
        if (existingSlots?.generation === this.generation) {
            cached = existingSlots[options.slot];
        } else if (existingSlots !== undefined) {
            this.clearInstance(options.instance);
            delete existingSlots.invalidations.call;
            delete existingSlots.invalidations.result;
            existingSlots.generation = this.generation;
        }

        // Fallback availability can change without new arguments or results. Only delegated
        // output depends on that callback; Glowup-owned output ignores unused native changes.
        if (
            options.signature !== undefined &&
            cached !== undefined &&
            cached.definition === definition &&
            (cached.fallback === undefined || cached.fallback.owner === options.fallbackOwner) &&
            sameRenderSignature(cached.signature, options.signature)
        ) {
            return cached.component;
        }

        this.clearSlot(options.instance, options.slot);

        const invalidation = this.ensureSlotInvalidation(
            options.instance,
            options.slot,
            options.invalidate,
        );
        let fallback: CompletedRender["fallback"];
        const rendered = options.render(invalidation.invalidate, () => {
            fallback = { owner: options.fallbackOwner };
        });
        invalidation.rendered = rendered;

        if (options.signature === undefined) {
            return rendered;
        }

        let component = rendered;
        if (options.cacheLines === true) {
            component = wrapWithLineCache(rendered, this.lineCacheGroup);
        }

        const slots = this.slotsByInstance.get(options.instance);
        if (slots !== undefined && slots.generation === this.generation) {
            slots[options.slot] = { component, signature: options.signature, definition, fallback };
        }

        return component;
    }

    private ensureSlotInvalidation(
        instance: ToolExecutionInstance,
        slot: RenderSlot,
        refresh: () => void,
    ): RenderInvalidation {
        let slots = this.slotsByInstance.get(instance);
        if (slots === undefined) {
            slots = { generation: this.generation, invalidations: {} };
            this.slotsByInstance.set(instance, slots);
        } else if (slots.generation !== this.generation) {
            this.clearInstance(instance);
            delete slots.invalidations.call;
            delete slots.invalidations.result;
            slots.generation = this.generation;
        }

        const previous = slots.invalidations[slot];
        if (previous !== undefined) {
            previous.refresh = refresh;
            return previous;
        }

        const row = new WeakRef(instance);
        const generation = this.generation;
        const invalidation: RenderInvalidation = {
            rendered: undefined,
            refresh,
            invalidate: () => {
                if (this.generation !== generation) return;

                const current = row.deref();
                if (current === undefined) return;

                const currentSlots = this.slotsByInstance.get(current);
                if (currentSlots === undefined || currentSlots.generation !== generation) return;

                const owner = currentSlots.invalidations[slot];
                if (owner !== invalidation) return;

                this.clearInstance(current);
                owner.rendered?.invalidate();
                refreshRowAtNextRender(current, owner.refresh);
            },
        };

        slots.invalidations[slot] = invalidation;
        return invalidation;
    }
}

// Asynchronous renderer updates often arrive in bursts for one row. Pi rebuilds a row with
// pending arguments once at its next render, so a burst costs one rebuild per frame.
function refreshRowAtNextRender(row: ToolExecutionInstance, refresh: () => void): void {
    if (deferredRowRefreshValidator.Check(row)) {
        row.updateArgs(row.args);
        return;
    }

    refresh();
}

function completedCallSignature(
    args: ToolCallArguments,
    theme: Theme,
    context: PiToolRenderContext,
): readonly unknown[] | undefined {
    if (context.isPartial || !context.argsComplete) return undefined;

    return [
        args,
        renderThemeFingerprint(theme),
        context.executionStarted,
        context.expanded,
        context.showImages,
        context.isError,
        context.durationMs,
        context.cwd,
        context.result?.content,
        context.result?.details,
    ];
}

function completedResultSignature(
    result: ThirdPartyToolResult,
    renderOptions: ToolRenderResultOptions,
    theme: Theme,
    context: PiToolRenderContext,
): readonly unknown[] | undefined {
    if (renderOptions.isPartial) return undefined;

    return [
        context.args,
        result.content,
        result.details,
        result.structuredContent,
        renderOptions.expanded,
        renderThemeFingerprint(theme),
        context.executionStarted,
        context.argsComplete,
        context.showImages,
        context.isError,
        context.cwd,
    ];
}

function instanceToolName(instance: ToolExecutionInstance): string | undefined {
    const { toolName } = instance;
    return toolName === undefined || toolName.length === 0 ? undefined : toolName;
}

function builtInToolName(instance: ToolExecutionInstance): BuiltInToolName | undefined {
    const toolName = instanceToolName(instance);
    if (toolName === undefined) {
        return undefined;
    }

    if (shouldPreserveThirdPartyToolRenderer({ toolName, toolDefinition: instance.toolDefinition }))
        return undefined;

    // Pi resolves built-in renderers into toolDefinition before constructing the row.
    return nativeBuiltInToolName(toolName) ?? compatBuiltInToolName(toolName);
}

function restoredToolResult(instance: ToolExecutionInstance): ThirdPartyToolResult | undefined {
    // Live results have their own renderer pass. Forwarding them into the call renderer in the
    // same frame couples transcript growth to footer/input updates; restored calls never start.
    return instance.executionStarted === true ? undefined : instance.result;
}

function restoredCallRenderContext(
    context: BuiltInToolRenderContext,
    result: ThirdPartyToolResult | undefined,
    isStreamingCall: ((toolCallId: string) => boolean) | undefined,
): BuiltInToolRenderContext {
    // Pi restores rows without setArgsComplete(), including calls that have no result.
    // Only lifecycle knowledge can distinguish those rows from live partial arguments.
    if (result !== undefined) return { ...context, argsComplete: true, result };
    if (context.argsComplete || isStreamingCall?.(context.toolCallId) !== false) return context;

    // Argument completion is not execution completion: retain pending/error state and
    // never manufacture a result for an interrupted historical call.
    return { ...context, argsComplete: true };
}

export function thirdPartyRenderContext(
    toolName: string,
    context: PiToolRenderContext,
): ThirdPartyToolRenderContext {
    let renderContext: ThirdPartyToolRenderContext = {
        toolName,
        toolCallId: context.toolCallId,
        phase: executionPhase(context),
        args: jsonValueParser.parse(context.args),
        state: context.state,
        executionStarted: context.executionStarted,
        argsComplete: context.argsComplete,
        isPartial: context.isPartial,
        expanded: context.expanded,
        showImages: context.showImages,
        isError: context.isError,
    };

    if (context.cwd !== undefined) {
        renderContext = { ...renderContext, cwd: context.cwd };
    }

    if (context.invalidate !== undefined) {
        renderContext = { ...renderContext, invalidate: context.invalidate };
    }

    if (context.lastComponent !== undefined) {
        renderContext = { ...renderContext, lastComponent: context.lastComponent };
    }

    if (context.result !== undefined) {
        renderContext = { ...renderContext, result: context.result };
    }

    return renderContext;
}

function hasExplicitToolRenderer(instance: ToolExecutionInstance): boolean {
    const definition = instance.toolDefinition;
    return definition?.renderCall !== undefined || definition?.renderResult !== undefined;
}

function shouldUseThirdPartyRenderer(
    instance: ToolExecutionInstance,
    options: ThirdPartyToolRenderingOptions | undefined,
    hasOriginalRendererDefinition: boolean,
): boolean {
    const toolName = instanceToolName(instance);
    if (toolName === undefined) {
        return false;
    }

    const definition = instance.toolDefinition;

    const preserveInput =
        options === undefined
            ? { toolName, toolDefinition: definition }
            : { toolName, toolDefinition: definition, renderingOptions: options };

    if (shouldPreserveThirdPartyToolRenderer(preserveInput)) {
        return false;
    }

    if (
        hasGlowupRenderingAdapter(definition) ||
        (outputSchemaParser.parse(definition) !== undefined && !hasExplicitToolRenderer(instance))
    ) {
        return true;
    }

    if (hasThirdPartyToolRendererPlugin(toolName, options)) {
        return true;
    }

    return nativeBuiltInToolName(toolName) === undefined && !hasOriginalRendererDefinition;
}

function rendererForInstance(
    instance: ToolExecutionInstance,
    options: ThirdPartyToolRenderingOptions | undefined,
    cache?: Map<
        string,
        { readonly definition: unknown; readonly renderer: ThirdPartyToolRenderer }
    >,
): ThirdPartyToolRenderer | undefined {
    const toolName = instanceToolName(instance);
    if (toolName === undefined) {
        return undefined;
    }

    const definition = instance.toolDefinition;
    const cachedRenderer = cache?.get(toolName);
    if (cachedRenderer !== undefined && cachedRenderer.definition === definition) {
        return cachedRenderer.renderer;
    }

    const renderer = createThirdPartyToolRenderer(toolName, options, definition);
    cache?.set(toolName, { definition, renderer });
    trimRendererCache(cache);

    return renderer;
}

function trimRendererCache(
    cache:
        | Map<string, { readonly definition: unknown; readonly renderer: ThirdPartyToolRenderer }>
        | undefined,
): void {
    if (cache === undefined) {
        return;
    }

    while (cache.size > MAX_THIRD_PARTY_RENDERERS) {
        const oldestToolName = cache.keys().next();
        if (oldestToolName.done === true) {
            return;
        }

        cache.delete(oldestToolName.value);
    }
}

export function configureBuiltInToolRendererPatch(
    enabled: boolean,
    options?: BuiltInToolRendererOptions,
    prototypeOwner: ToolExecutionPrototypeOwner = ToolExecutionComponent.prototype,
): void {
    const prototype = checkedToolExecutionPrototype(prototypeOwner);
    const existingState = prototype[BUILT_IN_RENDERER_PATCH_STATE_KEY];
    if (!enabled) {
        if (existingState !== undefined) {
            restoreBuiltInRendererPatch(prototype, existingState);
        }

        return;
    }

    if (options === undefined) {
        return;
    }

    if (existingState !== undefined) {
        existingState.enabled = true;
        existingState.renderingOptions = options;
        existingState.completedRenders.reset();
        return;
    }

    const originalGetCallRenderer = prototype.getCallRenderer;
    const originalGetResultRenderer = prototype.getResultRenderer;
    const originalGetRenderShell = prototype.getRenderShell;
    const originalHasRendererDefinition = prototype.hasRendererDefinition;
    const initializedRows = new WeakSet<ToolExecutionInstance>();

    // Native renderers may require their own concrete component (for example Text).
    // The host retains our outer wrapper, not the component returned by the fallback.
    const originalComponents = new WeakMap<
        ToolExecutionInstance,
        Partial<Record<RenderSlot, NativeRender>>
    >();
    const renderOriginal = (
        row: ToolExecutionInstance,
        slot: RenderSlot,
        owner: RendererOwner | undefined,
        render: (previous: Component | undefined) => Component | undefined,
    ): Component | undefined => {
        const slots = originalComponents.get(row) ?? {};
        const previous = slots[slot];
        let lastComponent: Component | undefined;
        if (previous !== undefined && previous.owner === owner) lastComponent = previous.component;

        const component = render(lastComponent);
        if (component !== undefined && owner !== undefined) {
            slots[slot] = { owner, component };
            originalComponents.set(row, slots);
        } else {
            delete slots[slot];
        }

        return component;
    };
    let state: BuiltInRendererPatchState;
    const observeRow = (row: ToolExecutionInstance): void => {
        if (state.enabled && row.toolCallId !== undefined && row.toolName !== undefined) {
            state.renderingOptions.observeRow?.(row, row.toolCallId, row.toolName);
        }
    };

    const getCallRenderer: RendererPatchWrappers["getCallRenderer"] =
        function getGlowupBuiltInCallRenderer(this: ToolExecutionInstance) {
            initializedRows.add(this);
            observeRow(this);

            const thirdPartyState = prototype[THIRD_PARTY_RENDERER_PATCH_STATE_KEY];
            const declaredStyle = glowupRenderingAdapter(this.toolDefinition)?.callStyle;
            let shellCall: typeof declaredStyle;
            if (
                declaredStyle !== undefined &&
                thirdPartyState?.enabled === true &&
                !shouldPreserveThirdPartyToolRenderer({
                    toolName: instanceToolName(this) ?? "tool",
                    toolDefinition: this.toolDefinition,
                    ...(thirdPartyState.renderingOptions !== undefined && {
                        renderingOptions: thirdPartyState.renderingOptions,
                    }),
                })
            )
                shellCall = declaredStyle;

            let toolName = builtInToolName(this);
            if (shellCall !== undefined) toolName = "bash";

            const originalRenderer = originalGetCallRenderer?.call(this);
            if (!state.enabled || toolName === undefined) {
                return originalRenderer;
            }

            const originalOwner = rendererOwner(originalRenderer);
            const result = restoredToolResult(this);

            return (args: ToolCallArguments, theme: Theme, context: BuiltInToolRenderContext) => {
                const restoredContext = restoredCallRenderContext(
                    context,
                    result,
                    state.renderingOptions.isStreamingCall,
                );

                return state.completedRenders.renderSlot({
                    instance: this,
                    slot: "call",
                    signature: completedCallSignature(args, theme, restoredContext),
                    invalidate: context.invalidate,
                    cacheLines: shouldCacheCompletedLines(toolName),
                    fallbackOwner: originalOwner,
                    render: (invalidate, useFallback) => {
                        const glowupContext = {
                            ...restoredContext,
                            invalidate,
                            ...(shellCall !== undefined && { shellCall }),
                        };
                        const rendered = state.renderingOptions.renderCall(
                            toolName,
                            args,
                            theme,
                            glowupContext,
                        );

                        if (rendered !== undefined) return rendered;

                        useFallback();

                        return (
                            renderOriginal(this, "call", originalOwner, (lastComponent) =>
                                originalRenderer?.(args, theme, {
                                    ...context,
                                    invalidate,
                                    lastComponent,
                                }),
                            ) ?? emptyComponent()
                        );
                    },
                });
            };
        };

    const getResultRenderer: RendererPatchWrappers["getResultRenderer"] =
        function getGlowupBuiltInResultRenderer(this: ToolExecutionInstance) {
            const toolName = builtInToolName(this);
            const originalRenderer = originalGetResultRenderer?.call(this);
            if (!state.enabled || toolName === undefined) {
                return originalRenderer;
            }

            const originalOwner = rendererOwner(originalRenderer);
            return (
                result: AgentToolResult<unknown>,
                renderOptions: ToolRenderResultOptions,
                theme: Theme,
                context: BuiltInToolRenderContext,
            ) =>
                state.completedRenders.renderSlot({
                    instance: this,
                    slot: "result",
                    signature: completedResultSignature(result, renderOptions, theme, context),
                    invalidate: context.invalidate,
                    cacheLines: shouldCacheCompletedLines(toolName),
                    fallbackOwner: originalOwner,
                    render: (invalidate, useFallback) => {
                        const renderContext = { ...context, invalidate };

                        const rendered = state.renderingOptions.renderResult(
                            toolName,
                            result,
                            renderOptions,
                            theme,
                            renderContext,
                        );
                        if (rendered !== undefined) return rendered;

                        useFallback();

                        return (
                            renderOriginal(this, "result", originalOwner, (lastComponent) =>
                                originalRenderer?.(result, renderOptions, theme, {
                                    ...renderContext,
                                    lastComponent,
                                }),
                            ) ?? emptyComponent()
                        );
                    },
                });
        };

    const getRenderShell: RendererPatchWrappers["getRenderShell"] =
        function getGlowupBuiltInRenderShell(this: ToolExecutionInstance) {
            if (!state.enabled || builtInToolName(this) === undefined)
                return originalGetRenderShell?.call(this) ?? "default";

            if (!initializedRows.has(this)) {
                initializedRows.add(this);

                if (rowInvalidationValidator.Check(this)) this.invalidate();
            }

            return "self";
        };

    const hasRendererDefinition: RendererPatchWrappers["hasRendererDefinition"] =
        function hasGlowupBuiltInRendererDefinition(this: ToolExecutionInstance) {
            observeRow(this);
            return state.enabled && builtInToolName(this) !== undefined
                ? true
                : (originalHasRendererDefinition?.call(this) ?? false);
        };

    state = {
        enabled: true,
        renderingOptions: options,
        completedRenders: new CompletedRenderStore(),
        originalGetCallRenderer,
        originalGetResultRenderer,
        originalGetRenderShell,
        originalHasRendererDefinition,
        wrappers: {
            getCallRenderer,
            getResultRenderer,
            getRenderShell,
            hasRendererDefinition,
        },
    };
    prototype[BUILT_IN_RENDERER_PATCH_STATE_KEY] = state;
    prototype.getCallRenderer = getCallRenderer;
    prototype.getResultRenderer = getResultRenderer;
    prototype.getRenderShell = getRenderShell;
    prototype.hasRendererDefinition = hasRendererDefinition;
}

export type ToolRendererPatchStats = {
    readonly builtInPatchEnabled: boolean;
    readonly thirdPartyPatchEnabled: boolean;
    readonly thirdPartyRendererCacheEntries: number;
    readonly completedLineCacheEntries: number;
    readonly completedLineCacheBytes: number;
    readonly completedLineCacheLimitBytes: number;
    readonly completedLineCacheLimitEntries: number;
    readonly completedLineCacheEvictions: number;
    readonly completedLineCacheHits: number;
    readonly completedLineCacheMisses: number;
};

export function toolRendererPatchStats(
    prototypeOwner: ToolExecutionPrototypeOwner = ToolExecutionComponent.prototype,
): ToolRendererPatchStats {
    const prototype = checkedToolExecutionPrototype(prototypeOwner);
    const builtInState = prototype[BUILT_IN_RENDERER_PATCH_STATE_KEY];
    const thirdPartyState = prototype[THIRD_PARTY_RENDERER_PATCH_STATE_KEY];

    return {
        builtInPatchEnabled: builtInState?.enabled === true,
        thirdPartyPatchEnabled: thirdPartyState?.enabled === true,
        thirdPartyRendererCacheEntries: thirdPartyState?.rendererCache.size ?? 0,
        ...completedLineCacheStats(),
    };
}

function restoreGetCallRenderer(
    prototype: ToolExecutionPrototype,
    method: ToolExecutionPrototype["getCallRenderer"],
): void {
    if (method === undefined) {
        delete prototype.getCallRenderer;
        return;
    }

    prototype.getCallRenderer = method;
}

function restoreGetResultRenderer(
    prototype: ToolExecutionPrototype,
    method: ToolExecutionPrototype["getResultRenderer"],
): void {
    if (method === undefined) {
        delete prototype.getResultRenderer;
        return;
    }

    prototype.getResultRenderer = method;
}

function restoreGetRenderShell(
    prototype: ToolExecutionPrototype,
    method: ToolExecutionPrototype["getRenderShell"],
): void {
    if (method === undefined) {
        delete prototype.getRenderShell;
        return;
    }

    prototype.getRenderShell = method;
}

function restoreHasRendererDefinition(
    prototype: ToolExecutionPrototype,
    method: ToolExecutionPrototype["hasRendererDefinition"],
): void {
    if (method === undefined) {
        delete prototype.hasRendererDefinition;
        return;
    }

    prototype.hasRendererDefinition = method;
}

function restoreBuiltInRendererPatch(
    prototype: ToolExecutionPrototype,
    state: BuiltInRendererPatchState,
): void {
    state.enabled = false;
    state.completedRenders.reset();

    if (
        prototype.getCallRenderer !== state.wrappers.getCallRenderer ||
        prototype.getResultRenderer !== state.wrappers.getResultRenderer ||
        prototype.getRenderShell !== state.wrappers.getRenderShell ||
        prototype.hasRendererDefinition !== state.wrappers.hasRendererDefinition
    )
        return;

    restoreGetCallRenderer(prototype, state.originalGetCallRenderer);
    restoreGetResultRenderer(prototype, state.originalGetResultRenderer);
    restoreGetRenderShell(prototype, state.originalGetRenderShell);
    restoreHasRendererDefinition(prototype, state.originalHasRendererDefinition);
    delete prototype[BUILT_IN_RENDERER_PATCH_STATE_KEY];
}

export function configureThirdPartyToolRendererPatch(
    enabled: boolean,
    options?: ThirdPartyToolRenderingOptions,
    prototypeOwner: ToolExecutionPrototypeOwner = ToolExecutionComponent.prototype,
): void {
    const prototype = checkedToolExecutionPrototype(prototypeOwner);
    const existingState = prototype[THIRD_PARTY_RENDERER_PATCH_STATE_KEY];
    if (!enabled) {
        if (existingState !== undefined) {
            restoreThirdPartyRendererPatch(prototype, existingState);
        }

        return;
    }

    if (existingState !== undefined) {
        existingState.enabled = true;
        existingState.renderingOptions = options;
        existingState.completedRenders.reset();
        existingState.rendererCache.clear();
        return;
    }

    const originalGetCallRenderer = prototype.getCallRenderer;
    const originalGetResultRenderer = prototype.getResultRenderer;
    const originalGetRenderShell = prototype.getRenderShell;
    const originalHasRendererDefinition = prototype.hasRendererDefinition;
    let state: ThirdPartyRendererPatchState;

    const getCallRenderer: RendererPatchWrappers["getCallRenderer"] =
        function getGlowupCallRenderer(this: ToolExecutionInstance) {
            if (state.enabled && this.toolDefinition?.renderCall !== undefined) {
                const adapter = glowupRenderingAdapter(this.toolDefinition);
                if (adapter !== undefined && adapter.renderCall === undefined)
                    return originalGetCallRenderer?.call(this);
            }

            const hasOriginalRendererDefinition = hasExplicitToolRenderer(this);
            if (
                state.enabled &&
                shouldUseThirdPartyRenderer(
                    this,
                    state.renderingOptions,
                    hasOriginalRendererDefinition,
                )
            ) {
                const renderer = rendererForInstance(
                    this,
                    state.renderingOptions,
                    state.rendererCache,
                );
                if (renderer !== undefined) {
                    const result = restoredToolResult(this);
                    const toolName = instanceToolName(this) ?? "tool";

                    const callback = (
                        args: ToolCallArguments,
                        theme: Theme,
                        context: BuiltInToolRenderContext,
                    ) => {
                        const restoredContext = restoredCallRenderContext(
                            context,
                            result,
                            state.renderingOptions?.isStreamingCall,
                        );

                        return state.completedRenders.renderSlot({
                            instance: this,
                            slot: "call",
                            signature: completedCallSignature(args, theme, restoredContext),
                            invalidate: context.invalidate,
                            cacheLines: shouldCacheThirdPartyCompletedLines(toolName),
                            render(invalidate) {
                                return renderer.renderCall(
                                    jsonValueParser.parse(args),
                                    theme,
                                    thirdPartyRenderContext(toolName, {
                                        ...restoredContext,
                                        invalidate,
                                    }),
                                );
                            },
                        });
                    };

                    return withRendererOwner(callback, renderer);
                }
            }

            return originalGetCallRenderer?.call(this);
        };

    const getResultRenderer: RendererPatchWrappers["getResultRenderer"] =
        function getGlowupResultRenderer(this: ToolExecutionInstance) {
            if (state.enabled && this.toolDefinition?.renderResult !== undefined) {
                const adapter = glowupRenderingAdapter(this.toolDefinition);
                if (adapter !== undefined && adapter.renderResult === undefined)
                    return originalGetResultRenderer?.call(this);
            }

            const hasOriginalRendererDefinition = hasExplicitToolRenderer(this);
            if (
                state.enabled &&
                shouldUseThirdPartyRenderer(
                    this,
                    state.renderingOptions,
                    hasOriginalRendererDefinition,
                )
            ) {
                const renderer = rendererForInstance(
                    this,
                    state.renderingOptions,
                    state.rendererCache,
                );
                const toolName = instanceToolName(this);
                if (renderer === undefined || toolName === undefined) {
                    return originalGetResultRenderer?.call(this);
                }

                const callback = (
                    result: ThirdPartyToolResult,
                    renderOptions: ToolRenderResultOptions,
                    theme: Theme,
                    context: BuiltInToolRenderContext,
                ) => {
                    let completeResult = result;
                    if (
                        result.structuredContent === undefined &&
                        this.result?.structuredContent !== undefined
                    ) {
                        completeResult = {
                            ...result,
                            structuredContent: this.result.structuredContent,
                        };
                    }

                    return state.completedRenders.renderSlot({
                        instance: this,
                        slot: "result",
                        signature: completedResultSignature(
                            completeResult,
                            renderOptions,
                            theme,
                            context,
                        ),
                        invalidate: context.invalidate,
                        cacheLines: shouldCacheThirdPartyCompletedLines(toolName),
                        render(invalidate) {
                            return renderer.renderResult(
                                completeResult,
                                renderOptions,
                                theme,
                                thirdPartyRenderContext(toolName, { ...context, invalidate }),
                            );
                        },
                    });
                };

                return withRendererOwner(callback, renderer);
            }

            return originalGetResultRenderer?.call(this);
        };

    const getRenderShell: RendererPatchWrappers["getRenderShell"] = function getGlowupRenderShell(
        this: ToolExecutionInstance,
    ) {
        const hasOriginalRendererDefinition = hasExplicitToolRenderer(this);
        if (
            state.enabled &&
            shouldUseThirdPartyRenderer(this, state.renderingOptions, hasOriginalRendererDefinition)
        ) {
            return "self";
        }

        return originalGetRenderShell?.call(this) ?? "default";
    };

    const hasRendererDefinition: RendererPatchWrappers["hasRendererDefinition"] =
        function hasGlowupRendererDefinition(this: ToolExecutionInstance) {
            const hasOriginalRendererDefinition = hasExplicitToolRenderer(this);
            if (
                state.enabled &&
                shouldUseThirdPartyRenderer(
                    this,
                    state.renderingOptions,
                    hasOriginalRendererDefinition,
                )
            ) {
                return true;
            }
            return originalHasRendererDefinition?.call(this) ?? false;
        };

    state = {
        enabled: true,
        renderingOptions: options,
        completedRenders: new CompletedRenderStore(),
        rendererCache: new Map(),
        originalGetCallRenderer,
        originalGetResultRenderer,
        originalGetRenderShell,
        originalHasRendererDefinition,
        wrappers: {
            getCallRenderer,
            getResultRenderer,
            getRenderShell,
            hasRendererDefinition,
        },
    };
    prototype[THIRD_PARTY_RENDERER_PATCH_STATE_KEY] = state;
    prototype.getCallRenderer = getCallRenderer;
    prototype.getResultRenderer = getResultRenderer;
    prototype.getRenderShell = getRenderShell;
    prototype.hasRendererDefinition = hasRendererDefinition;
}

function restoreThirdPartyRendererPatch(
    prototype: ToolExecutionPrototype,
    state: ThirdPartyRendererPatchState,
): void {
    state.enabled = false;
    state.completedRenders.reset();
    state.rendererCache.clear();

    if (
        prototype.getCallRenderer !== state.wrappers.getCallRenderer ||
        prototype.getResultRenderer !== state.wrappers.getResultRenderer ||
        prototype.getRenderShell !== state.wrappers.getRenderShell ||
        prototype.hasRendererDefinition !== state.wrappers.hasRendererDefinition
    )
        return;

    restoreGetCallRenderer(prototype, state.originalGetCallRenderer);
    restoreGetResultRenderer(prototype, state.originalGetResultRenderer);
    restoreGetRenderShell(prototype, state.originalGetRenderShell);
    restoreHasRendererDefinition(prototype, state.originalHasRendererDefinition);
    delete prototype[THIRD_PARTY_RENDERER_PATCH_STATE_KEY];
}
