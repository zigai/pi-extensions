import type { AssistantMessage } from "@earendil-works/pi-ai";
import { installTableRendering, type TableStyle } from "./table-patch.ts";
import {
    clearHeadingFolds,
    HeadingGroup,
    type HeadingHistory,
    installHeadingRendering,
} from "./heading-rendering.ts";
import { Markdown, MouseRegion, type Component } from "@earendil-works/pi-tui";
import {
    installLinkedRenderPatch,
    installLinkedMethodPatch,
    warnPiInternalPatchUnavailable,
    type LinkedMethodPatchHandle,
} from "@zigai/pi-extension-internals";

import {
    assistantMessageRuntime,
    type AssistantMessageComponentInstance,
    type AssistantMessageComponentPrototype,
} from "./assistant-message-runtime.ts";

import {
    collapseAssistantBlankLines,
    getTableBoundaryLineTexts,
    invalidateThinkingMarkdown,
    markFencesHidden,
    resolveHeadingLineTexts,
    resolveHeadingPrefix,
    resolveThinkingMarkdown,
    setThinkingMarkdownText,
    shouldHideFences,
    stripItalicAnsi,
} from "./markdown-rendering.ts";

const MARKDOWN_FENCES_PATCH_KEY = Symbol.for("zigai.pi-ui-tweaks.markdown-fences-patched");
const SCOPE = "pi-response-renderer";

type ContentSnapshot = { kind: string; value: string; appendable: boolean };

// Non-text items keep their first serialization per identity. Streaming tool calls
// mutate their arguments in place without touching any Markdown block.
const serializedContent = new WeakMap<object, string>();

function serializeContent(item: AssistantMessage["content"][number]): string {
    let value = serializedContent.get(item);
    if (value === undefined) {
        value = JSON.stringify(item);
        serializedContent.set(item, value);
    }

    return value;
}

function snapshotContent(message: AssistantMessage): ContentSnapshot[] {
    return message.content.map((item) => {
        if (item.type === "text") return { kind: item.type, value: item.text, appendable: true };
        if (item.type === "thinking")
            return { kind: item.type, value: item.thinking, appendable: true };

        return { kind: item.type, value: serializeContent(item), appendable: false };
    });
}

function contentIsAppendOnly(previous: ContentSnapshot[], current: ContentSnapshot[]): boolean {
    if (current.length < previous.length) return false;
    return previous.every((item, index) => {
        const next = current[index];
        if (next === undefined || next.kind !== item.kind) return false;
        if (next.value === item.value) return true;
        return (
            index === previous.length - 1 &&
            item.appendable &&
            next.value.length > item.value.length &&
            next.value.startsWith(item.value)
        );
    });
}

type RenderFrame = {
    readonly width: number;
    readonly source: readonly string[];
    readonly output: readonly string[];
};

type MarkdownFrame = RenderFrame & {
    readonly fencesHidden: boolean;
};

function sameRenderFrame(frame: RenderFrame, width: number, lines: readonly string[]): boolean {
    return (
        frame.width === width &&
        frame.source.length === lines.length &&
        lines.every((line, index) => line === frame.source[index])
    );
}

type ForeignMarkdownPatchHandle = LinkedMethodPatchHandle<
    Component,
    [width: number],
    readonly string[]
>;

function hasForeignMarkdownContract(component: Component): boolean {
    return (
        "setText" in component &&
        typeof component.setText === "function" &&
        "invalidate" in component &&
        typeof component.invalidate === "function" &&
        "text" in component &&
        "theme" in component
    );
}

type AssistantRenderPatchHandle = LinkedMethodPatchHandle<
    AssistantMessageComponentInstance,
    [width: number],
    readonly string[]
>;

type MarkdownFencesPatchRecord = {
    readonly owners: Set<symbol>;
    readonly markdownRenderPatch?: LinkedMethodPatchHandle<
        Markdown,
        [width: number],
        readonly string[]
    >;
    readonly markdownInvalidatePatch?: LinkedMethodPatchHandle<Markdown, [], void>;
    readonly markdownSetTextPatch?: LinkedMethodPatchHandle<Markdown, [text: string], void>;
    readonly foreignMarkdownHandles: WeakMap<Component, ForeignMarkdownPatchHandle>;
    readonly foreignMarkdownRefs: Set<WeakRef<Component>>;
    readonly foreignMarkdownRegistry: FinalizationRegistry<WeakRef<Component>>;
    readonly assistantRenderPatch?: AssistantRenderPatchHandle;
    readonly assistantUpdatePatch?: LinkedMethodPatchHandle<
        AssistantMessageComponentPrototype,
        [message: AssistantMessage, isStreaming?: boolean],
        void
    >;
};

type PatchState = typeof globalThis & {
    [MARKDOWN_FENCES_PATCH_KEY]?: MarkdownFencesPatchRecord;
};

class MarkdownFencesPatch implements MarkdownFencesPatchRecord {
    readonly owners: Set<symbol>;
    readonly foreignMarkdownHandles = new WeakMap<Component, ForeignMarkdownPatchHandle>();
    readonly foreignMarkdownRefs = new Set<WeakRef<Component>>();

    readonly foreignMarkdownRegistry = new FinalizationRegistry<WeakRef<Component>>((ref) => {
        this.foreignMarkdownRefs.delete(ref);
    });

    readonly markdownRenderPatch: LinkedMethodPatchHandle<
        Markdown,
        [width: number],
        readonly string[]
    >;

    readonly markdownInvalidatePatch: LinkedMethodPatchHandle<Markdown, [], void>;

    readonly markdownSetTextPatch: LinkedMethodPatchHandle<Markdown, [text: string], void>;
    readonly assistantRenderPatch: AssistantRenderPatchHandle;

    readonly assistantUpdatePatch: LinkedMethodPatchHandle<
        AssistantMessageComponentPrototype,
        [message: AssistantMessage, isStreaming?: boolean],
        void
    >;

    constructor(owner: symbol, assistantPrototype: AssistantMessageComponentPrototype) {
        this.owners = new Set([owner]);

        const markdownFrames = new WeakMap<Markdown, MarkdownFrame>();
        const assistantFrames = new WeakMap<AssistantMessageComponentInstance, RenderFrame>();
        const folds = new WeakMap<AssistantMessageComponentInstance, Map<number, Set<number>>>();
        const contentSnapshots = new WeakMap<
            AssistantMessageComponentInstance,
            ContentSnapshot[]
        >();
        const headingHistories = new WeakMap<AssistantMessageComponentInstance, HeadingHistory>();
        const headingGroups = new WeakMap<AssistantMessageComponentInstance, HeadingGroup>();

        this.markdownInvalidatePatch = installLinkedMethodPatch(
            Markdown.prototype,
            "invalidate",
            (predecessor) =>
                function (this: Markdown): void {
                    invalidateThinkingMarkdown(this);
                    predecessor.call(this);
                },
        );

        // Pi reuses Markdown instances and calls setText even when only the
        // streaming transform context changes. Keep the plain-thinking clone fresh.
        this.markdownSetTextPatch = installLinkedMethodPatch(
            Markdown.prototype,
            "setText",
            (predecessor) =>
                function (this: Markdown, text: string): void {
                    setThinkingMarkdownText(this, text);
                    predecessor.call(this, text);
                },
        );
        this.markdownRenderPatch = installLinkedRenderPatch(
            Markdown.prototype,
            (predecessor) =>
                function (this: Markdown, width: number) {
                    const thinking = resolveThinkingMarkdown(this);
                    const source = predecessor.call(thinking ?? this, width);
                    const fencesHidden = shouldHideFences(this);
                    const frame = markdownFrames.get(this);
                    if (
                        frame?.source === source &&
                        frame.width === width &&
                        frame.fencesHidden === fencesHidden
                    ) {
                        return frame.output;
                    }

                    const output = collapseAssistantBlankLines(
                        source,
                        resolveHeadingPrefix(this),
                        resolveHeadingLineTexts(this, width, predecessor),
                        getTableBoundaryLineTexts(this),
                        fencesHidden,
                    );
                    markdownFrames.set(this, { width, source, output, fencesHidden });

                    return output;
                },
        );

        this.assistantRenderPatch = installLinkedRenderPatch(
            assistantPrototype,
            (predecessor) =>
                function assistantRenderWithoutItalics(
                    this: AssistantMessageComponentInstance,
                    width: number,
                ): readonly string[] {
                    const headingGroup = headingGroups.get(this);
                    if (headingGroup !== undefined) {
                        headingGroup.prepare(width);
                        headingGroup.resetFolds();
                    }

                    const source = predecessor.call(this, width);
                    const frame = assistantFrames.get(this);
                    if (frame !== undefined && sameRenderFrame(frame, width, source))
                        return frame.output;

                    let output: readonly string[] = source;

                    for (const [index, line] of source.entries()) {
                        const stripped = stripItalicAnsi(line);
                        if (stripped !== line) {
                            const copy = [...source];
                            copy[index] = stripped;

                            for (let next = index + 1; next < source.length; next += 1) {
                                const remaining = source.at(next);
                                if (remaining !== undefined)
                                    copy[next] = stripItalicAnsi(remaining);
                            }

                            output = copy;
                            break;
                        }
                    }

                    const sourceSnapshot = [...source];
                    let cachedOutput: readonly string[] = output;
                    if (output === source) cachedOutput = sourceSnapshot;

                    assistantFrames.set(this, {
                        width,
                        source: sourceSnapshot,
                        output: cachedOutput,
                    });

                    return cachedOutput;
                },
        );

        const hideAssistantMarkdownFences = (component: Component): void => {
            this.hideAssistantMarkdownFences(component);
        };

        this.assistantUpdatePatch = installLinkedMethodPatch(
            assistantPrototype,
            "updateContent",
            (predecessor) =>
                function (
                    this: AssistantMessageComponentInstance,
                    message: AssistantMessage,
                    isStreaming?: boolean,
                ): void {
                    const contentContainer = this.contentContainer;
                    let blocks = folds.get(this);
                    if (blocks === undefined) {
                        blocks = new Map();
                        folds.set(this, blocks);
                    }

                    const snapshot = snapshotContent(message);
                    const previous = contentSnapshots.get(this);
                    const appendOnly =
                        previous !== undefined && contentIsAppendOnly(previous, snapshot);
                    if (previous !== undefined && !appendOnly) clearHeadingFolds(blocks);

                    let predecessorGroup: HeadingGroup | undefined;
                    if (appendOnly) predecessorGroup = headingGroups.get(this);

                    contentSnapshots.set(this, snapshot);

                    let history = headingHistories.get(this);
                    if (history === undefined) {
                        history = {};
                        headingHistories.set(this, history);
                    }

                    let blockIndex = 0;
                    const headingGroup = new HeadingGroup(blocks, history, predecessorGroup);
                    headingGroups.set(this, headingGroup);

                    let childPatch: { dispose(): void } | undefined;
                    if (contentContainer !== undefined) {
                        childPatch = installLinkedMethodPatch(
                            contentContainer,
                            "addChild",
                            (addChild) =>
                                function (
                                    this: NonNullable<
                                        AssistantMessageComponentInstance["contentContainer"]
                                    >,
                                    component: Component,
                                ): void {
                                    hideAssistantMarkdownFences(component);

                                    if (component instanceof Markdown) {
                                        let collapsed = blocks.get(blockIndex);
                                        if (collapsed === undefined) {
                                            collapsed = new Set();
                                            blocks.set(blockIndex, collapsed);
                                        }

                                        blockIndex += 1;
                                        addChild.call(
                                            this,
                                            headingGroup.foldable(component, collapsed),
                                        );
                                    } else {
                                        addChild.call(this, component);
                                    }
                                },
                        );
                    }

                    try {
                        predecessor.call(this, message, isStreaming);
                    } finally {
                        childPatch?.dispose();
                    }
                },
        );
    }

    private hideAssistantMarkdownFences(component: Component): void {
        if (component instanceof MouseRegion) {
            const child: unknown = Object.getOwnPropertyDescriptor(component, "child")?.value;
            if (child instanceof Markdown || child instanceof MouseRegion) {
                this.hideAssistantMarkdownFences(child);
            }

            return;
        }

        if (component instanceof Markdown) {
            markFencesHidden(component);
            return;
        }

        if (hasForeignMarkdownContract(component)) this.hideForeignMarkdownFences(component);
    }

    private hideForeignMarkdownFences(component: Component): void {
        if (this.foreignMarkdownHandles.has(component)) return;

        const handle = installLinkedRenderPatch(component, (predecessor) => {
            let frame: RenderFrame | undefined;
            return function (this: Component, width: number): readonly string[] {
                const source = predecessor.call(this, width);
                if (frame !== undefined && sameRenderFrame(frame, width, source))
                    return frame.output;

                const output = collapseAssistantBlankLines(source, "", new Set(), undefined, true);
                frame = { width, source: [...source], output };
                return output;
            };
        });

        const ref = new WeakRef(component);

        this.foreignMarkdownHandles.set(component, handle);
        this.foreignMarkdownRefs.add(ref);
        this.foreignMarkdownRegistry.register(component, ref, ref);
    }
}

function releaseMarkdownFencesPatch(patch: MarkdownFencesPatchRecord, owner: symbol): void {
    const state: PatchState = globalThis;
    patch.owners.delete(owner);

    if (patch.owners.size > 0 || state[MARKDOWN_FENCES_PATCH_KEY] !== patch) return;

    patch.markdownRenderPatch?.dispose();
    patch.markdownInvalidatePatch?.dispose();
    patch.markdownSetTextPatch?.dispose();

    for (const ref of patch.foreignMarkdownRefs) {
        patch.foreignMarkdownRegistry.unregister(ref);

        const component = ref.deref();
        if (component === undefined) continue;
        patch.foreignMarkdownHandles.get(component)?.dispose();
        patch.foreignMarkdownHandles.delete(component);
    }

    patch.foreignMarkdownRefs.clear();
    patch.assistantRenderPatch?.dispose();
    patch.assistantUpdatePatch?.dispose();

    delete state[MARKDOWN_FENCES_PATCH_KEY];
}

async function patchMarkdownFences(owner: symbol): Promise<MarkdownFencesPatchRecord | undefined> {
    const state: PatchState = globalThis;
    const assistantComponent = assistantMessageRuntime.parse(
        await import("@earendil-works/pi-coding-agent"),
    );
    if (assistantComponent === undefined) {
        warnPiInternalPatchUnavailable(SCOPE, "assistant message patch");
        return undefined;
    }

    const existing = state[MARKDOWN_FENCES_PATCH_KEY];
    if (existing !== undefined) {
        existing.owners.add(owner);
        return existing;
    }

    const patch = new MarkdownFencesPatch(owner, assistantComponent.prototype);
    state[MARKDOWN_FENCES_PATCH_KEY] = patch;
    return patch;
}

export async function installResponseRendering({
    nativeTableBorderStyle = "dim",
    accent,
}: Partial<TableStyle> = {}) {
    const owner = Symbol();
    const markdown = await patchMarkdownFences(owner);
    const headings = installHeadingRendering();
    let tables: ReturnType<typeof installTableRendering>;
    try {
        tables = installTableRendering({ nativeTableBorderStyle, accent });
    } catch (cause: unknown) {
        headings?.dispose();
        if (markdown !== undefined) releaseMarkdownFencesPatch(markdown, owner);
        throw cause;
    }

    let disposed = false;

    return {
        dispose(): void {
            if (disposed) return;

            disposed = true;

            try {
                tables?.dispose();
            } finally {
                headings?.dispose();
                if (markdown !== undefined) releaseMarkdownFencesPatch(markdown, owner);
            }
        },
    };
}
