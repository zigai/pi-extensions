import {
    Markdown,
    parseColor,
    styleText,
    type Component,
    type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
    installLinkedMethodPatch,
    warnPiInternalPatchUnavailable,
} from "@zigai/pi-extension-internals";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { shouldHideFences } from "./markdown-rendering.ts";

type HeadingToken = { type: "heading"; depth: number; text: string };
type TokenCache = { tokens: unknown[] };

// Token and theme guards run per rendered token; keep them as plain property checks.
function isAnyHeadingToken(value: unknown): value is HeadingToken {
    return (
        typeof value === "object" &&
        value !== null &&
        "type" in value &&
        value.type === "heading" &&
        "depth" in value &&
        typeof value.depth === "number" &&
        value.depth >= 1 &&
        value.depth <= 6 &&
        "text" in value &&
        typeof value.text === "string"
    );
}

function isHeadingToken(value: unknown): value is HeadingToken {
    return isAnyHeadingToken(value) && value.text.trim().length > 0;
}

function isTokenCache(value: unknown): value is TokenCache {
    return (
        typeof value === "object" &&
        value !== null &&
        "tokens" in value &&
        Array.isArray(value.tokens)
    );
}

type TextStyle = (text: string) => string;

type HeadingTheme = {
    heading: TextStyle;
    link: TextStyle;
    linkUrl: TextStyle;
    code: TextStyle;
    codeBlock: TextStyle;
    codeBlockBorder: TextStyle;
    quote: TextStyle;
    quoteBorder: TextStyle;
    hr: TextStyle;
    listBullet: TextStyle;
    bold: TextStyle;
    italic: TextStyle;
    strikethrough: TextStyle;
    underline: TextStyle;
    codeBlockIndent?: string;
    highlightCode?: (code: string, lang?: string) => string[];
};

function isHeadingTheme(value: unknown): value is HeadingTheme {
    if (typeof value !== "object" || value === null) return false;

    if (
        !(
            "heading" in value &&
            typeof value.heading === "function" &&
            "link" in value &&
            typeof value.link === "function" &&
            "linkUrl" in value &&
            typeof value.linkUrl === "function" &&
            "code" in value &&
            typeof value.code === "function" &&
            "codeBlock" in value &&
            typeof value.codeBlock === "function" &&
            "codeBlockBorder" in value &&
            typeof value.codeBlockBorder === "function" &&
            "quote" in value &&
            typeof value.quote === "function" &&
            "quoteBorder" in value &&
            typeof value.quoteBorder === "function" &&
            "hr" in value &&
            typeof value.hr === "function" &&
            "listBullet" in value &&
            typeof value.listBullet === "function" &&
            "bold" in value &&
            typeof value.bold === "function" &&
            "italic" in value &&
            typeof value.italic === "function" &&
            "strikethrough" in value &&
            typeof value.strikethrough === "function" &&
            "underline" in value &&
            typeof value.underline === "function"
        )
    ) {
        return false;
    }

    if (
        "codeBlockIndent" in value &&
        value.codeBlockIndent !== undefined &&
        typeof value.codeBlockIndent !== "string"
    ) {
        return false;
    }

    return (
        !("highlightCode" in value) ||
        value.highlightCode === undefined ||
        typeof value.highlightCode === "function"
    );
}

const hostSchema = Type.Object({
    render: Type.Function([Type.Number()], Type.Array(Type.String())),
    renderToken: Type.Function(
        [
            Type.Unknown(),
            Type.Number(),
            Type.Optional(Type.String()),
            Type.Optional(Type.Unknown()),
        ],
        Type.Array(Type.String()),
    ),
});

type HeadingHost = Static<typeof hostSchema>;

type InheritedHeadingRender = {
    readonly width: number;
    readonly depths: number[];
    readonly children: Set<Markdown>;
};

type HeadingSignature = { depth: number; text: string };

export type HeadingHistory = { signatures?: HeadingSignature[][] };

export function clearHeadingFolds(folds: Map<number, Set<number>>): void {
    for (const collapsed of folds.values()) collapsed.clear();
}

function headingsPreserved(previous: HeadingSignature[][], current: HeadingSignature[][]): boolean {
    if (current.length < previous.length) return false;
    return previous.every((headings, block) =>
        headings.every((heading, index) => {
            const next = current.at(block)?.at(index);
            if (next === undefined || next.depth !== heading.depth) return false;
            if (next.text === heading.text) return true;
            return (
                block === previous.length - 1 &&
                index === headings.length - 1 &&
                next.text.startsWith(heading.text)
            );
        }),
    );
}

const foldable = new WeakMap<object, Set<number>>();
const groups = new WeakMap<object, HeadingGroup>();
const markerPattern = /\u001b\]9999;pi-fold:(\d+):(\d+)\u0007/g;
const endMarker = "\u001b]9999;pi-fold-end\u0007";

type FoldFrame = {
    readonly lines: readonly string[];
    readonly inputHiddenDepth: number | undefined;
    readonly collapsedKey: string;
    readonly rows: Map<number, number>;
    readonly output: string[];
    readonly outputHiddenDepth: number | undefined;
};

export class HeadingGroup {
    private readonly children: Markdown[] = [];
    private depthsValue: number[] | undefined;
    private width: number | undefined;
    private hiddenDepth: number | undefined;
    private readonly history: HeadingHistory;
    private readonly folds: Map<number, Set<number>>;
    private inherited: InheritedHeadingRender | undefined;

    /** A predecessor is passed only for append-only content updates of the same message. */
    constructor(
        folds: Map<number, Set<number>>,
        history: HeadingHistory,
        predecessor?: HeadingGroup,
    ) {
        this.folds = folds;
        this.history = history;
        if (predecessor?.width !== undefined && predecessor.depthsValue !== undefined) {
            this.inherited = {
                width: predecessor.width,
                depths: predecessor.depthsValue,
                children: new Set(predecessor.children),
            };
        }
    }

    get depths(): number[] | undefined {
        return this.depthsValue;
    }

    resetFolds(): void {
        this.hiddenDepth = undefined;
    }

    prepare(width: number): void {
        const previousWidth = this.width;
        if (previousWidth === width) return;

        this.width = width;

        const inherited = this.inherited;
        this.inherited = undefined;

        let carried = new Set<Markdown>();
        if (previousWidth === undefined && inherited?.width === width) carried = inherited.children;

        try {
            const renderedDepths = this.depthsValue;
            const hadFolds = [...this.folds.values()].some((collapsed) => collapsed.size > 0);
            const depths = new Set<number>();
            const signatures: HeadingSignature[][] = [];
            const unsupported = new Set<Markdown>();
            for (const markdown of this.children) {
                // A new group can reuse SDK Markdown blocks from the preceding streamed content.
                // Their cached heading ranks/ordinals belong to that old group. Clear them before
                // discovery so its render can be reused instead of discovering stale markers.
                if (previousWidth === undefined && !carried.has(markdown)) markdown.invalidate();
                markdown.render(width);

                const cache: unknown = Object.getOwnPropertyDescriptor(
                    markdown,
                    "cachedTokens",
                )?.value;
                if (!(cache instanceof WeakRef)) {
                    clearHeadingFolds(this.folds);
                    unsupported.add(markdown);
                    signatures.push([]);
                    continue;
                }

                const value: unknown = cache.deref();
                if (!isTokenCache(value)) {
                    clearHeadingFolds(this.folds);
                    unsupported.add(markdown);
                    signatures.push([]);
                    continue;
                }

                const headings: HeadingSignature[] = [];
                for (const token of value.tokens) {
                    if (!isHeadingToken(token)) continue;
                    depths.add(token.depth);
                    headings.push({ depth: token.depth, text: token.text });
                }

                signatures.push(headings);
            }

            const previous = this.history.signatures;
            if (previous !== undefined && !headingsPreserved(previous, signatures)) {
                clearHeadingFolds(this.folds);
            }

            this.history.signatures = signatures;

            const nextDepths = [...depths].sort((a, b) => a - b);
            this.depthsValue = nextDepths;

            const foldsCleared =
                hadFolds && ![...this.folds.values()].some((collapsed) => collapsed.size > 0);
            for (const [block, markdown] of this.children.entries()) {
                const headings = signatures[block] ?? [];
                let previousDepths = renderedDepths;
                if (
                    previousDepths === undefined &&
                    inherited !== undefined &&
                    carried.has(markdown)
                ) {
                    previousDepths = inherited.depths;
                }
                previousDepths ??= [...new Set(headings.map((heading) => heading.depth))].sort(
                    (a, b) => a - b,
                );

                // The discovery render already produced the final lines when heading ranks and
                // fold indicators are unchanged. Invalidate only if those inputs actually changed;
                // keep normal theme/syntax/setText invalidation owned by the SDK and its callers.
                if (
                    unsupported.has(markdown) ||
                    foldsCleared ||
                    headings.some(
                        (heading) =>
                            previousDepths.indexOf(heading.depth) !==
                            nextDepths.indexOf(heading.depth),
                    )
                )
                    markdown.invalidate();
            }

            this.width = width;
        } catch (cause: unknown) {
            this.width = previousWidth;
            this.inherited = inherited;
            throw cause;
        }
    }

    /** Mouse rows are derived from Pi's own wrapped render, not guessed from source text. */
    foldable(markdown: Markdown, collapsed: Set<number>): Component {
        // Cached fold indicators belong to the collapsed set this block was rendered with.
        if (foldable.get(markdown) !== collapsed) this.inherited?.children.delete(markdown);

        foldable.set(markdown, collapsed);
        groups.set(markdown, this);
        this.children.push(markdown);

        let rows = new Map<number, number>();
        let frame: FoldFrame | undefined;

        return {
            render: (width: number): string[] => {
                const lines = markdown.render(width);
                const inputHiddenDepth = this.hiddenDepth;
                const collapsedKey = [...collapsed].join(",");
                if (
                    frame?.lines === lines &&
                    frame.inputHiddenDepth === inputHiddenDepth &&
                    frame.collapsedKey === collapsedKey
                ) {
                    rows = frame.rows;
                    this.hiddenDepth = frame.outputHiddenDepth;
                    return frame.output;
                }

                const output: string[] = [];

                rows = new Map();

                let hiddenDepth = inputHiddenDepth;
                let pendingDepth: number | undefined;
                let headingOrdinal: number | undefined;

                for (const line of lines) {
                    let depth: number | undefined;
                    let ordinal: number | undefined;
                    const endsHeading = line.includes(endMarker);
                    const clean = line
                        .replaceAll(endMarker, "")
                        .replace(markerPattern, (_marker, d: string, n: string) => {
                            depth = Number(d);
                            ordinal = Number(n);
                            return "";
                        });
                    if (depth !== undefined && ordinal !== undefined) {
                        if (hiddenDepth !== undefined && depth <= hiddenDepth)
                            hiddenDepth = undefined;

                        if (hiddenDepth !== undefined) continue;
                        headingOrdinal = ordinal;
                        rows.set(output.length, ordinal);
                        output.push(clean);

                        if (collapsed.has(ordinal)) pendingDepth = depth;
                    } else if (hiddenDepth === undefined) {
                        if (headingOrdinal !== undefined) rows.set(output.length, headingOrdinal);
                        output.push(clean);
                    }

                    if (endsHeading) {
                        headingOrdinal = undefined;

                        if (pendingDepth !== undefined) {
                            hiddenDepth = pendingDepth;
                            pendingDepth = undefined;
                        }
                    }
                }

                this.hiddenDepth = hiddenDepth;
                frame = {
                    lines,
                    inputHiddenDepth,
                    collapsedKey,
                    rows,
                    output,
                    outputHiddenDepth: hiddenDepth,
                };

                return output;
            },
            invalidate(): void {
                markdown.invalidate();
            },
            handleMouse(event: TuiMouseEvent) {
                if (event.button !== "left" || event.shift) return undefined;
                if (event.type !== "press" && event.type !== "click") return undefined;

                const ordinal = rows.get(event.y);
                if (ordinal === undefined) return undefined;
                if (event.type === "press") return { handled: true, render: false };

                if (collapsed.has(ordinal)) collapsed.delete(ordinal);
                else collapsed.add(ordinal);

                markdown.invalidate();

                return { handled: true };
            },
        };
    }
}

type HeadingIndex = {
    ordinals: WeakMap<object, number>;
    depths: number[];
};

type HeadingRender = {
    cache?: object;
    index?: HeadingIndex;
};

function indexHeadings(tokens: unknown[]): HeadingIndex {
    const ordinals = new WeakMap<object, number>();
    const depths = new Set<number>();
    let ordinal = 0;
    for (const token of tokens) {
        if (!isHeadingToken(token)) continue;

        // Preserve indexOf's first ordinal even for unsupported duplicate token identities.
        if (!ordinals.has(token)) ordinals.set(token, ordinal);
        ordinal += 1;
        depths.add(token.depth);
    }

    return { ordinals, depths: [...depths].sort((a, b) => a - b) };
}

/** Pi's parser retains source heading depths in its token cache. Never alter those tokens. */
export function installHeadingRendering(): { dispose(): void } | undefined {
    const candidate: unknown = Markdown.prototype;
    if (!Value.Check(hostSchema, candidate)) {
        warnPiInternalPatchUnavailable("pi-response-renderer", "Markdown heading tokens");
        return undefined;
    }

    const host = candidate;

    // The SDK owns mutable tokens and retains them only weakly. Index them for one
    // synchronous render, never across renders (even when the cache identity survives).
    // This also observes foreign in-place token edits on the next render without
    // pinning the token tree for the lifetime of a transcript's Markdown component.
    const renders = new WeakMap<object, HeadingRender>();
    const renderPatch = installLinkedMethodPatch(
        host,
        "render",
        (predecessor) =>
            function (this: HeadingHost, width) {
                if (!shouldHideFences(this)) return predecessor.call(this, width);

                const previous = renders.get(this);
                renders.set(this, {});

                try {
                    return predecessor.call(this, width);
                } finally {
                    if (previous === undefined) renders.delete(this);
                    else renders.set(this, previous);
                }
            },
    );

    try {
        const tokenPatch = installLinkedMethodPatch(
            host,
            "renderToken",
            (predecessor) =>
                function (this: HeadingHost, token, width, next, context) {
                    if (!shouldHideFences(this) || !isAnyHeadingToken(token)) {
                        return predecessor.call(this, token, width, next, context);
                    }

                    if (token.text.trim().length === 0) return [];

                    const cache: unknown = Object.getOwnPropertyDescriptor(
                        this,
                        "cachedTokens",
                    )?.value;
                    if (!(cache instanceof WeakRef))
                        return predecessor.call(this, token, width, next, context);

                    const value: unknown = cache.deref();
                    const render = renders.get(this);
                    let index = render?.index;
                    if (index === undefined || render?.cache !== value) {
                        if (!isTokenCache(value)) {
                            return predecessor.call(this, token, width, next, context);
                        }

                        index = indexHeadings(value.tokens);
                        if (render !== undefined) {
                            render.cache = value;
                            render.index = index;
                        }
                    }

                    const ordinal = index.ordinals.get(token);

                    // Only top-level headings have ranks and fold ordinals. Nested headings
                    // still belong to their quote/list renderer and must use the predecessor.
                    if (ordinal === undefined)
                        return predecessor.call(this, token, width, next, context);

                    const theme: unknown = Object.getOwnPropertyDescriptor(this, "theme")?.value;
                    if (!isHeadingTheme(theme))
                        return predecessor.call(this, token, width, next, context);

                    const depths = groups.get(this)?.depths ?? index.depths;
                    const rank = depths.indexOf(token.depth);
                    const yellow = (text: string): string =>
                        styleText(text, { fg: parseColor("#ffff00") }, "truecolor");

                    const identity = (text: string): string => text;
                    let bold = theme.bold;
                    if (rank === 1) bold = identity;

                    Reflect.set(this, "theme", {
                        ...theme,
                        heading: yellow,
                        bold,
                        underline: identity,
                    });

                    let lines: string[];

                    try {
                        // The first two distinct depths omit markers; deeper headings keep their real depth.
                        let renderedToken = token;
                        if (rank >= 0 && rank < 2) renderedToken = { ...token, depth: 2 };
                        lines = predecessor.call(this, renderedToken, width, next, context);
                    } finally {
                        Reflect.set(this, "theme", theme);
                    }

                    const collapsed = foldable.get(this);
                    if (collapsed !== undefined && lines.length > 0) {
                        let indicator = "";
                        if (collapsed.has(ordinal)) indicator = yellow("▸ ");

                        return [
                            `\u001b]9999;pi-fold:${token.depth}:${ordinal}\u0007${indicator}${lines[0]}${endMarker}`,
                            ...lines.slice(1),
                        ];
                    }

                    return lines;
                },
        );

        return {
            dispose(): void {
                try {
                    tokenPatch.dispose();
                } finally {
                    renderPatch.dispose();
                }
            },
        };
    } catch (cause: unknown) {
        renderPatch.dispose();
        throw cause;
    }
}
