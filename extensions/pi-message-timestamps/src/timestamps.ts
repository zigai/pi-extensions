import * as sdk from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { installLinkedMethodPatch } from "@zigai/pi-extension-internals";
import { Type, type StaticDecode } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { formatTimestamp, type TimestampFormat } from "./format.ts";
import {
    isDivider,
    renderTimestamp,
    renderTimestampAtEnd,
    renderTimestampBelow,
    type TimestampHit,
    type TimestampRender,
} from "./render.ts";
import type { MessageTimestampsSettings } from "./settings.ts";

type TimestampsContext = {
    readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch" | "getSessionId">;

    readonly ui: Pick<ExtensionContext["ui"], "notify"> & {
        readonly theme: Pick<ExtensionContext["ui"]["theme"], "fg" | "bg">;
    };
};

const componentSchema = Type.Object({
    render: Type.Function([Type.Number()], Type.Array(Type.String())),
    handleMouse: Type.Optional(Type.Function([Type.Unknown()], Type.Unknown())),
});

const hostSchema = Type.Object({
    sessionManager: Type.Object({ getSessionId: Type.Function([], Type.String()) }),
    // Rows are mutable and may be numerous. Validate only the component being used,
    // not the entire history on every host call.
    chatContainer: Type.Object({ children: Type.Unknown() }),
    streamingComponent: Type.Optional(Type.Unknown()),
    ui: Type.Object({ requestRender: Type.Function([], Type.Void()) }),
});

const prototypeSchema = Type.Object({
    addMessageToChat: Type.Function([Type.Unknown(), Type.Optional(Type.Unknown())], Type.Void()),
    handleEvent: Type.Function([Type.Unknown()], Type.Unknown()),
});
const moduleSchema = Type.Object({ InteractiveMode: Type.Function([], Type.Unknown()) });
const messageSchema = Type.Object({
    role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
    timestamp: Type.Number(),
});

const assistantEventSchema = Type.Object({
    type: Type.Union([Type.Literal("message_start"), Type.Literal("message_end")]),
    message: Type.Object({ role: Type.Literal("assistant") }),
});

// Host events arrive for every stream delta; compile lazily on first use.
let assistantEvents: ReturnType<typeof Compile<typeof assistantEventSchema>> | undefined;
let componentCheck: ReturnType<typeof Compile<typeof componentSchema>> | undefined;
let hostCheck: ReturnType<typeof Compile<typeof hostSchema>> | undefined;
let messageCheck: ReturnType<typeof Compile<typeof messageSchema>> | undefined;

const detailSchema = Type.Object({
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.String()),
    stopReason: Type.Optional(Type.String()),
    usage: Type.Optional(
        Type.Object({
            input: Type.Number(),
            output: Type.Number(),
            cacheRead: Type.Number(),
            cacheWrite: Type.Number(),
        }),
    ),
});
let detailCheck: ReturnType<typeof Compile<typeof detailSchema>> | undefined;

type MessageDetails = StaticDecode<typeof detailSchema>;
type ChatMessage = StaticDecode<typeof messageSchema>;
type AssistantEventMessage = StaticDecode<typeof assistantEventSchema>["message"];

function messageDetails(message: ChatMessage | AssistantEventMessage): MessageDetails | undefined {
    detailCheck ??= Compile(detailSchema);
    if (detailCheck.Check(message)) return message;
    return undefined;
}

function formatTokens(count: number): string {
    if (count < 1000) return String(count);
    return `${(count / 1000).toFixed(1).replace(/\.0$/u, "")}k`;
}

function formatDuration(milliseconds: number): string {
    const seconds = Math.round(milliseconds / 1000);
    if (seconds < 60) return `${seconds}s`;

    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

type Host = StaticDecode<typeof hostSchema> & { chatContainer: { children: unknown[] } };

function isHost(value: unknown): value is Host {
    hostCheck ??= Compile(hostSchema);
    return hostCheck.Check(value) && Array.isArray(value.chatContainer.children);
}

type Component = StaticDecode<typeof componentSchema>;
type Moment = number | string;

type RenderCache = {
    readonly width: number;
    readonly label: string;
    readonly pending: boolean;
    readonly style: string;
    readonly details: string[];
    readonly source: string[];
    readonly wrapped: string[] | undefined;
    readonly lines: string[];
    readonly hit: TimestampHit | undefined;
};

const markerKey = Symbol.for("zigai.pi-message-timestamps.host-patches");

export class Timestamps {
    private readonly patches: { dispose(): void }[] = [];

    private readonly rows = new WeakMap<
        Component,
        { timestamp: Moment | undefined; details: string[] }
    >();

    private readonly rowPatches = new WeakMap<Component, { dispose(): void }[]>();
    private readonly patchedRows = new Set<WeakRef<Component>>();

    private readonly releasedRows = new FinalizationRegistry<WeakRef<Component>>((row) => {
        this.patchedRows.delete(row);
    });

    private readonly completions = new WeakMap<object, number>();
    private readonly history = new WeakMap<object, string>();
    private readonly turnStarts = new WeakMap<object, number | undefined>();
    private readonly prototype: StaticDecode<typeof prototypeSchema>;
    private host: Host | undefined;
    private timer: ReturnType<typeof setInterval> | undefined;
    private format: TimestampFormat;
    private readonly placement: MessageTimestampsSettings["assistantPlacement"];
    private disposed = false;
    private warned = false;
    private readonly ctx: TimestampsContext;

    constructor(ctx: TimestampsContext, settings: MessageTimestampsSettings) {
        this.ctx = ctx;
        this.format = settings.format;
        this.placement = settings.assistantPlacement;

        if (!Value.Check(moduleSchema, sdk)) throw new Error("Interactive host unavailable");

        const prototype: unknown = Object.getOwnPropertyDescriptor(
            sdk.InteractiveMode,
            "prototype",
        )?.value;
        if (!Value.Check(prototypeSchema, prototype))
            throw new Error("Interactive host methods unavailable");

        this.prototype = prototype;

        if (Object.getOwnPropertyDescriptor(prototype, markerKey) !== undefined)
            throw new Error("Message timestamps already active");

        try {
            this.indexBranch();

            const matchHost = this.matchHost.bind(this);
            const timestampFor = this.timestampFor.bind(this);
            const attach = this.attach.bind(this);
            const complete = this.complete.bind(this);
            const warnHost = this.warnHost.bind(this);

            this.patches.push(
                installLinkedMethodPatch(
                    prototype,
                    "addMessageToChat",
                    (previous) =>
                        function (message, options) {
                            let host: Host | undefined;
                            if (isHost(this)) host = matchHost(this);
                            else warnHost();

                            const count = host?.chatContainer.children.length;

                            previous.call(this, message, options);

                            messageCheck ??= Compile(messageSchema);
                            if (!host || count === undefined || !messageCheck.Check(message))
                                return;

                            const children = host.chatContainer.children;
                            if (children.length <= count) return;

                            const row = children.at(-1);
                            if (row === undefined) return;

                            const timestamp = timestampFor(message);
                            if (timestamp !== undefined) {
                                componentCheck ??= Compile(componentSchema);
                                if (componentCheck.Check(row))
                                    attach(row, timestamp, message.role, messageDetails(message));
                                else warnHost();
                            }
                        },
                ),
            );
            this.patches.push(
                installLinkedMethodPatch(
                    prototype,
                    "handleEvent",
                    (previous) =>
                        async function (event) {
                            assistantEvents ??= Compile(assistantEventSchema);
                            if (!assistantEvents.Check(event)) {
                                await previous.call(this, event);
                                return;
                            }

                            let host: Host | undefined;
                            if (isHost(this)) host = matchHost(this);
                            else warnHost();

                            let streaming: unknown;
                            if (event.type === "message_end") streaming = host?.streamingComponent;

                            // Capture observation time before awaiting host event handling.
                            const completed = Date.now();

                            await previous.call(this, event);

                            if (!host || !assistantEvents.Check(event)) return;

                            if (!isHost(host)) {
                                warnHost();
                                return;
                            }

                            if (!matchHost(host)) return;

                            if (event.type === "message_start") {
                                const started = host.streamingComponent;
                                if (started !== undefined) {
                                    componentCheck ??= Compile(componentSchema);
                                    if (componentCheck.Check(started))
                                        attach(started, undefined, "assistant");
                                    else warnHost();
                                }
                            } else if (streaming !== undefined) {
                                componentCheck ??= Compile(componentSchema);
                                if (componentCheck.Check(streaming))
                                    complete(host, streaming, event.message, completed);
                                else warnHost();
                            }
                        },
                ),
            );

            // Publish the owner only after the required host methods are validated and patched.
            Object.defineProperty(prototype, markerKey, { configurable: true, value: this });

            this.updateTimer();
        } catch (cause) {
            this.dispose();
            throw cause;
        }
    }

    private warnHost(): void {
        if (this.warned || this.disposed) return;

        this.warned = true;
        this.ctx.ui.notify(
            "Message timestamps: unsupported interactive host shape; timestamps may be unavailable.",
            "warning",
        );
    }

    private matchHost(value: Host): Host | undefined {
        if (this.disposed) return undefined;

        if (value.sessionManager.getSessionId() !== this.ctx.sessionManager.getSessionId())
            return undefined;

        this.host = value;
        return value;
    }

    private complete(
        host: Host,
        streaming: Component,
        message: AssistantEventMessage,
        completed: number,
    ): void {
        if (this.disposed || !this.matchHost(host)) return;

        this.completions.set(message, completed);
        this.attach(streaming, completed, "assistant", messageDetails(message));
        host.ui.requestRender();
    }

    private timestampFor(message: {
        role: "user" | "assistant";
        timestamp: number;
    }): Moment | undefined {
        if (message.role === "user") return message.timestamp;

        const observed = this.completions.get(message);
        if (observed !== undefined) return observed;

        // The session entry is persisted after completion; message.timestamp is start time.
        const known = this.history.get(message);
        if (known !== undefined) return known;

        // Tree navigation can expose entries outside the branch captured at startup.
        this.indexBranch();

        return this.history.get(message);
    }

    private indexBranch(): number | undefined {
        let start: number | undefined;
        for (const entry of this.ctx.sessionManager.getBranch()) {
            if (entry.type !== "message") continue;

            this.history.set(entry.message, entry.timestamp);
            this.turnStarts.set(entry.message, start);

            if (entry.message.role === "user") start = entry.message.timestamp;
        }

        return start;
    }

    private turnStart(message: MessageDetails): number | undefined {
        if (this.turnStarts.has(message)) return this.turnStarts.get(message);

        const latest = this.indexBranch();

        if (this.turnStarts.has(message)) return this.turnStarts.get(message);
        return latest;
    }

    private details(message: MessageDetails | undefined, completed: Moment | undefined): string[] {
        if (message === undefined || message.stopReason === "toolUse") return [];

        const details: string[] = [];
        if (message.model !== undefined) {
            let model = message.model;
            if (message.thinkingLevel !== undefined && message.thinkingLevel !== "off")
                model += ` (${message.thinkingLevel})`;

            details.push(model);
        }

        const start = this.turnStart(message);
        if (start !== undefined && completed !== undefined) {
            const end = new Date(completed).getTime();
            if (Number.isFinite(end) && end >= start)
                details.push(`worked ${formatDuration(end - start)}`);
        }

        if (message.usage !== undefined) {
            const { input, output, cacheRead, cacheWrite } = message.usage;
            details.push(
                `${formatTokens(input + cacheRead + cacheWrite)} in`,
                `${formatTokens(output)} out`,
            );
        }

        return details;
    }

    private updateTimer(): void {
        if (this.format !== "relative") {
            if (this.timer !== undefined) clearInterval(this.timer);
            this.timer = undefined;
            return;
        }

        if (this.timer !== undefined) return;

        this.timer = setInterval(() => {
            if (!this.disposed) this.host?.ui.requestRender();
        }, 60_000);
        this.timer.unref();
    }

    private cycle(): void {
        const formats: TimestampFormat[] = ["auto", "time-only", "date-time", "relative"];
        this.format = formats[(formats.indexOf(this.format) + 1) % formats.length];
        this.updateTimer();
        this.host?.ui.requestRender();
    }

    private attach(
        component: Component,
        timestamp: Moment | undefined,
        role: "user" | "assistant",
        message?: MessageDetails,
    ): void {
        if (this.disposed) return;

        const details = () => {
            if (role !== "assistant" || this.placement !== "below") return [];
            return this.details(message, timestamp);
        };

        const existing = this.rows.get(component);
        if (existing !== undefined) {
            existing.timestamp = timestamp;
            existing.details = details();
            return;
        }

        const row = { timestamp, details: details() };
        const placement = this.placement;
        const style = (text: string) => this.ctx.ui.theme.fg("dim", text);
        let hit: TimestampHit | undefined;
        let assistantLayout: { width: number; contentWidth: number } | undefined;
        let cache: RenderCache | undefined;
        const cachedLayout = (
            width: number,
            label: string,
            pending: boolean,
            styleKey: string,
        ): RenderCache | undefined => {
            if (
                cache?.width !== width ||
                cache.label !== label ||
                cache.pending !== pending ||
                cache.style !== styleKey
            )
                return undefined;

            return cache;
        };

        const currentFormat = () => this.format;
        const isDisposed = () => this.disposed;
        const cycle = () => this.cycle();
        const background = (padding: string) => this.ctx.ui.theme.bg("userMessageBg", padding);

        // The proxy supplies an absent predecessor without modifying the component first.
        // Linked disposal therefore restores a genuinely absent method, even under successors.
        const mouseTarget = new Proxy(
            {
                handleMouse(
                    this: Component,
                    _event: TuiMouseEvent,
                ): TuiMouseEventResult | undefined {
                    return undefined;
                },
            },
            {
                get(target, key) {
                    if (key !== "handleMouse") return undefined;
                    // Preserve the receiver for existing component handlers.
                    // oxlint-disable-next-line typescript/unbound-method -- The linked patch calls the predecessor with the original component receiver.
                    return component.handleMouse ?? target.handleMouse;
                },
                set(_target, key, value) {
                    return Reflect.set(component, key, value);
                },
                getOwnPropertyDescriptor(_target, key) {
                    return Reflect.getOwnPropertyDescriptor(component, key);
                },
                defineProperty(_target, key, descriptor) {
                    return Reflect.defineProperty(component, key, descriptor);
                },
                deleteProperty(_target, key) {
                    return Reflect.deleteProperty(component, key);
                },
            },
        );

        try {
            const renderPatch = installLinkedMethodPatch(
                component,
                "render",
                (previous) =>
                    function (width) {
                        if (isDisposed()) return previous.call(this, width);

                        if (role === "assistant" && placement !== "first-line") {
                            assistantLayout = undefined;

                            const lines = previous.call(this, width);
                            if (row.timestamp === undefined) {
                                hit = undefined;
                                return lines;
                            }

                            const label = formatTimestamp(row.timestamp, currentFormat());
                            const styleKey = style("x");
                            const cached = cachedLayout(width, label, false, styleKey);
                            if (cached?.details === row.details && cached.source === lines) {
                                hit = cached.hit;
                                return cached.lines;
                            }

                            let placed: TimestampRender;
                            if (placement === "below")
                                placed = renderTimestampBelow(
                                    lines,
                                    width,
                                    label,
                                    row.details,
                                    style,
                                );
                            else placed = renderTimestampAtEnd(lines, width, label, style);

                            cache = {
                                width,
                                label,
                                pending: false,
                                style: styleKey,
                                details: row.details,
                                source: lines,
                                wrapped: undefined,
                                lines: placed.lines,
                                hit: placed.hit,
                            };
                            hit = placed.hit;
                            return placed.lines;
                        }

                        // A pending row reserves the same gutter as its completion label.
                        // Never lay out already-visible thinking at a new width just to
                        // attach a timestamp when message_end arrives.
                        const label = formatTimestamp(row.timestamp ?? Date.now(), currentFormat());
                        const contentWidth = width - visibleWidth(label) - 2;
                        let layoutWidth = width;

                        if (role === "assistant") {
                            if (contentWidth > 0) layoutWidth = contentWidth;
                            assistantLayout = { width, contentWidth: layoutWidth };
                        }

                        const pending = row.timestamp === undefined;
                        let styleKey = style("x");
                        if (role === "user") styleKey += background(" ");

                        const cached = cachedLayout(width, label, pending, styleKey);

                        // A user label that needed the narrower layout keeps rendering at that
                        // width first, so the message is not re-laid out at two widths per frame.
                        let wrapped: string[] | undefined;
                        if (cached?.wrapped !== undefined) {
                            wrapped = previous.call(this, contentWidth);
                            if (wrapped === cached.wrapped) {
                                hit = cached.hit;
                                return cached.lines;
                            }
                        }

                        const source = previous.call(this, layoutWidth);
                        if (cached?.wrapped === undefined && cached?.source === source) {
                            hit = cached.hit;
                            return cached.lines;
                        }

                        let lines = source;

                        if (layoutWidth < width) {
                            lines = lines.map((line) => {
                                if (!isDivider(line, layoutWidth)) return line;

                                return line.replace(
                                    /─{2,}/u,
                                    (divider) => divider + "─".repeat(width - layoutWidth),
                                );
                            });
                        }

                        let rendered: TimestampRender = { lines };
                        let wrappedSource: string[] | undefined;
                        if (!pending) {
                            rendered = renderTimestamp(lines, width, label, style);
                            if (role === "user" && !rendered.hit && contentWidth > 0) {
                                wrappedSource = wrapped ?? previous.call(this, contentWidth);

                                const padded = wrappedSource.map((line, index) => {
                                    let restored = line;
                                    const original = lines.at(index);
                                    if (
                                        original !== undefined &&
                                        isDivider(original, width) &&
                                        isDivider(line, contentWidth)
                                    )
                                        restored = original;

                                    const padding = Math.max(0, width - visibleWidth(restored));
                                    return restored + background(" ".repeat(padding));
                                });

                                rendered = renderTimestamp(padded, width, label, style);
                                if (!rendered.hit) rendered = { lines };
                            }
                        }

                        cache = {
                            width,
                            label,
                            pending,
                            style: styleKey,
                            details: row.details,
                            source,
                            wrapped: wrappedSource,
                            lines: rendered.lines,
                            hit: rendered.hit,
                        };
                        hit = rendered.hit;
                        return rendered.lines;
                    },
            );
            let mousePatch: { dispose(): void };
            try {
                mousePatch = installLinkedMethodPatch(
                    mouseTarget,
                    "handleMouse",
                    (previous) =>
                        function (event) {
                            if (
                                !isDisposed() &&
                                hit &&
                                event.width === hit.renderWidth &&
                                event.y === hit.y &&
                                event.x >= hit.x &&
                                event.x < hit.x + hit.width &&
                                event.button === "left" &&
                                (event.type === "press" || event.type === "click")
                            ) {
                                if (event.type === "click") cycle();
                                return { handled: true };
                            }

                            if (!isDisposed() && assistantLayout?.width === event.width) {
                                return previous.call(component, {
                                    ...event,
                                    width: assistantLayout.contentWidth,
                                });
                            }

                            return previous.call(component, event);
                        },
                );
            } catch (cause) {
                renderPatch.dispose();
                throw cause;
            }

            const patched = new WeakRef(component);

            this.rowPatches.set(component, [renderPatch, mousePatch]);
            this.patchedRows.add(patched);
            this.releasedRows.register(component, patched);
            this.rows.set(component, row);
        } catch {
            if (!this.warned) {
                this.warned = true;
                this.ctx.ui.notify(
                    "Message timestamps: unable to patch a message component.",
                    "warning",
                );
            }
        }
    }

    dispose(): void {
        if (this.disposed) return;

        this.disposed = true;
        if (this.timer !== undefined) clearInterval(this.timer);

        for (const patched of [...this.patchedRows].reverse()) {
            const component = patched.deref();
            if (component === undefined) continue;

            for (const patch of this.rowPatches.get(component)?.reverse() ?? []) patch.dispose();
        }

        this.patchedRows.clear();

        for (const patch of this.patches.reverse()) patch.dispose();
        this.patches.length = 0;
        if (Object.getOwnPropertyDescriptor(this.prototype, markerKey)?.value === this)
            Reflect.deleteProperty(this.prototype, markerKey);

        this.host = undefined;
    }
}
