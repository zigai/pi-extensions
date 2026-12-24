import type { ContextEvent } from "@earendil-works/pi-coding-agent";

import { isTriggerBoundary, parseMentions } from "./chain-syntax.ts";
import type { Candidate, Resolution } from "./source-contract.ts";

export type MentionSnapshot = {
    readonly sourceId: string;
    readonly start: number;
    readonly end: number;
    readonly text: string;
    readonly path: readonly Candidate[];
};

export type ExpansionSource = {
    readonly id: string;
    readonly trigger: string;
    readonly separator?: string;
    readonly expansionPolicy?: "selected-only" | "selected-or-resolved";
    readonly replacementTemplate?: string;
    readonly resolve: (segments: readonly string[], signal?: AbortSignal) => Promise<Resolution>;

    readonly replacement?: (
        path: readonly Candidate[],
        options: { readonly signal?: AbortSignal },
    ) => string | Promise<string>;
};

export type MentionSelections = {
    reconcile(text: string): void;
    record(snapshot: MentionSnapshot, editorText: string): void;
    snapshot(text: string): readonly MentionSnapshot[];
    clear(): void;
};

export type MentionOccurrencePolicy = {
    readonly maxEntries?: number;
    readonly requireTrailingPunctuation: boolean;
    readonly adjacentEditMode: "drop-matching-text" | "drop-adjacent-entry";
};

function occurrenceKey(sourceId: string, start: number): string {
    return `${sourceId}\0${start}`;
}

export class MentionOccurrenceTracker {
    private readonly policy: MentionOccurrencePolicy;
    private previousText = "";
    private entries = new Map<string, MentionSnapshot>();

    constructor(policy: MentionOccurrencePolicy) {
        this.policy = policy;
    }

    reconcile(text: string): boolean {
        if (text === this.previousText) return false;

        let prefix = 0;
        while (
            prefix < text.length &&
            prefix < this.previousText.length &&
            text[prefix] === this.previousText[prefix]
        )
            prefix += 1;

        let suffix = 0;
        while (
            suffix < text.length - prefix &&
            suffix < this.previousText.length - prefix &&
            text[text.length - 1 - suffix] ===
                this.previousText[this.previousText.length - 1 - suffix]
        )
            suffix += 1;

        const oldEnd = this.previousText.length - suffix;
        const delta = text.length - this.previousText.length;
        const removed = this.previousText.slice(prefix, oldEnd);
        const inserted = text.slice(prefix, text.length - suffix);
        let changedText = inserted;
        if (delta < 0) changedText = removed;

        const currentEntries = [...this.entries.values()];
        let ambiguous: Set<string> | undefined;
        if (this.policy.adjacentEditMode === "drop-matching-text") {
            ambiguous = new Set(
                currentEntries
                    .filter(
                        (entry) =>
                            delta !== 0 && entry.end === prefix && changedText.includes(entry.text),
                    )
                    .map((entry) => entry.text),
            );
        }

        const retained = new Map<string, MentionSnapshot>();
        for (const entry of currentEntries) {
            let updated = entry;

            if (ambiguous !== undefined) {
                if (ambiguous.has(entry.text)) continue;

                if (entry.end <= prefix) {
                    updated = entry;
                } else if (entry.start >= oldEnd) {
                    updated = { ...entry, start: entry.start + delta, end: entry.end + delta };
                } else {
                    continue;
                }
            } else if (entry.end <= prefix) {
                if (
                    entry.end === prefix &&
                    (removed.includes(entry.text) || inserted.includes(entry.text))
                )
                    continue;
            } else if (entry.start >= oldEnd) {
                updated = { ...entry, start: entry.start + delta, end: entry.end + delta };
            } else {
                continue;
            }

            if (text.slice(updated.start, updated.end) !== updated.text) continue;
            if (!isTriggerBoundary(text, updated.start)) continue;

            if (this.policy.requireTrailingPunctuation) {
                const adjacent = /^\S*/.exec(text.slice(updated.end))?.[0] ?? "";
                if (!/^[.,;!?)}\]]*$/.test(adjacent)) continue;
            }

            retained.set(occurrenceKey(updated.sourceId, updated.start), updated);
        }

        this.entries = retained;
        this.previousText = text;
        return true;
    }

    get(sourceId: string, start: number): MentionSnapshot | undefined {
        return this.entries.get(occurrenceKey(sourceId, start));
    }

    delete(sourceId: string, start: number): void {
        this.entries.delete(occurrenceKey(sourceId, start));
    }

    set(entry: MentionSnapshot): void {
        this.entries.set(occurrenceKey(entry.sourceId, entry.start), {
            ...entry,
            path: structuredClone(entry.path),
        });

        const maxEntries = this.policy.maxEntries;
        if (maxEntries !== undefined && this.entries.size > maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
        }
    }

    record(snapshot: MentionSnapshot, editorText: string): void {
        this.reconcile(editorText);

        for (const [key, existing] of this.entries) {
            if (!(existing.end <= snapshot.start || existing.start >= snapshot.end)) {
                this.entries.delete(key);
            }
        }

        this.set(snapshot);
    }

    snapshot(text: string): readonly MentionSnapshot[] {
        this.reconcile(text);

        return [...this.entries.values()].map((entry) => ({
            ...entry,
            path: structuredClone(entry.path),
        }));
    }

    clear(): void {
        this.previousText = "";
        this.entries.clear();
    }
}

/** Snapshots belong to exact editor occurrences. Edits overlapping one discard it. */
export function createMentionSelections(): MentionSelections {
    const tracker = new MentionOccurrenceTracker({
        requireTrailingPunctuation: true,
        adjacentEditMode: "drop-matching-text",
    });

    return {
        reconcile(text: string): void {
            tracker.reconcile(text);
        },
        record(snapshot: MentionSnapshot, editorText: string): void {
            tracker.record(snapshot, editorText);
        },
        snapshot(text: string): readonly MentionSnapshot[] {
            return tracker.snapshot(text);
        },
        clear(): void {
            tracker.clear();
        },
    };
}

/** Declarative fields only: no property traversal or provider-data serialization. */
export function renderReplacementTemplate(template: string, path: readonly Candidate[]): string {
    const target = path.at(-1);
    if (target === undefined) throw new Error("Cannot render an empty mention target.");

    const fields = new Map<string, string>([
        ["id", target.id],
        ["label", target.label],
        ["segment", target.segment],
        ["path", path.map((candidate) => candidate.segment).join(":")],
        ["ids", path.map((candidate) => candidate.id).join(":")],
    ]);

    return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match: string, field: string) => {
        const value = fields.get(field);
        if (value === undefined)
            throw new Error("Mention replacement template contains an undeclared field.");

        return value;
    });
}

export async function expandMentionText(
    text: string,
    sources: readonly ExpansionSource[],
    options: {
        readonly snapshots?: readonly MentionSnapshot[];
        readonly signal?: AbortSignal;
        readonly onUnresolved?: (sourceId: string) => void;
    } = {},
): Promise<string> {
    const selectedSpans = (options.snapshots ?? []).filter(
        (snapshot) =>
            text.slice(snapshot.start, snapshot.end) === snapshot.text &&
            sources.some((source) => source.id === snapshot.sourceId),
    );
    const spans = [
        ...parseMentions(text, sources).filter(
            (span) =>
                !selectedSpans.some(
                    (snapshot) => snapshot.start < span.end && snapshot.end > span.start,
                ),
        ),
        ...selectedSpans.map((snapshot) => ({
            ...snapshot,
            complete: true,
            segments: snapshot.path.map((candidate) => candidate.segment),
        })),
    ].sort((left, right) => left.start - right.start);
    let result = "";
    let offset = 0;

    // Bounded sequential resolution avoids command bursts in a large pasted prompt.
    for (const span of spans) {
        options.signal?.throwIfAborted();
        result += text.slice(offset, span.start);
        offset = span.end;

        const literal = text.slice(span.start, span.end);
        const source = sources.find((candidate) => candidate.id === span.sourceId);
        if (!span.complete || source === undefined) {
            result += literal;
            continue;
        }

        const selected = options.snapshots?.find(
            (snapshot) =>
                snapshot.sourceId === source.id &&
                snapshot.start === span.start &&
                snapshot.end === span.end &&
                snapshot.text === literal,
        );
        let resolution: Resolution;
        if (selected !== undefined) resolution = { status: "resolved", path: selected.path };
        else if (source.expansionPolicy === "selected-only") {
            result += literal;
            continue;
        } else {
            try {
                resolution = await source.resolve(span.segments, options.signal);
            } catch {
                options.signal?.throwIfAborted();
                result += literal;
                options.onUnresolved?.(source.id);
                continue;
            }
        }

        if (resolution.status !== "resolved") {
            result += literal;
            options.onUnresolved?.(source.id);
            continue;
        }

        const target = resolution.path.at(-1);
        if (target === undefined || !target.selectable) {
            result += literal;
            options.onUnresolved?.(source.id);
            continue;
        }

        try {
            let replacement = resolution.replacement ?? target.replacement ?? target.segment;
            if (source.replacement !== undefined) {
                replacement = await source.replacement(resolution.path, { signal: options.signal });
            } else if (source.replacementTemplate !== undefined) {
                replacement = renderReplacementTemplate(
                    source.replacementTemplate,
                    resolution.path,
                );
            }

            result += replacement;
        } catch {
            options.signal?.throwIfAborted();
            result += literal;
            options.onUnresolved?.(source.id);
        }
    }

    return result + text.slice(offset);
}

/** One pass over original user blocks. Memoized submissions survive context rebuilds/retries. */
export type MentionExpansion = {
    messages(
        messages: ContextEvent["messages"],
        sources: readonly ExpansionSource[],
        options?: {
            readonly signal?: AbortSignal;
            readonly snapshots?: readonly MentionSnapshot[];
            readonly onUnresolved?: (sourceId: string) => void;
        },
    ): Promise<ContextEvent["messages"]>;

    clear(): void;
};

type Submission = {
    readonly timestamp: number;
    readonly block: number;
    readonly text: string;
    value: string;
};

function mayContainMention(text: string, sources: readonly ExpansionSource[]): boolean {
    return sources.some((source) => text.includes(source.trigger));
}

export function createMentionExpansion(): MentionExpansion {
    // Keyed by the original text strings so repeated passes reuse their cached hashes instead of
    // serializing every prompt; `order` keeps insertion order for bounded eviction.
    const submissions = new Map<number, Map<number, Map<string, Submission>>>();
    const order = new Set<Submission>();
    const processed = new WeakSet<ContextEvent["messages"]>();
    const find = (timestamp: number, block: number, text: string): Submission | undefined =>
        submissions.get(timestamp)?.get(block)?.get(text);

    const remember = (
        timestamp: number,
        block: number,
        text: string,
        value: string,
    ): Submission => {
        const existing = find(timestamp, block, text);
        if (existing !== undefined) {
            existing.value = value;
            return existing;
        }

        let blocks = submissions.get(timestamp);
        if (blocks === undefined) {
            blocks = new Map();
            submissions.set(timestamp, blocks);
        }

        let texts = blocks.get(block);
        if (texts === undefined) {
            texts = new Map();
            blocks.set(block, texts);
        }

        const submission: Submission = { timestamp, block, text, value };
        texts.set(text, submission);
        order.add(submission);

        return submission;
    };

    const forget = (submission: Submission): void => {
        order.delete(submission);

        const blocks = submissions.get(submission.timestamp);
        const texts = blocks?.get(submission.block);
        texts?.delete(submission.text);

        if (texts?.size === 0) blocks?.delete(submission.block);
        if (blocks?.size === 0) submissions.delete(submission.timestamp);
    };

    return {
        async messages(
            messages: ContextEvent["messages"],
            sources: readonly ExpansionSource[],
            options: {
                readonly signal?: AbortSignal;
                readonly snapshots?: readonly MentionSnapshot[];
                readonly onUnresolved?: (sourceId: string) => void;
            } = {},
        ): Promise<ContextEvent["messages"]> {
            if (processed.has(messages)) return messages;

            let changed = false;
            const active = new Set<Submission>();
            const expanded: ContextEvent["messages"] = [];
            let latestUser = -1;
            for (let index = messages.length - 1; index >= 0; index -= 1) {
                if (messages[index]?.role !== "user") continue;
                latestUser = index;
                break;
            }

            for (const [messageIndex, message] of messages.entries()) {
                if (message.role !== "user") {
                    expanded.push(message);
                    continue;
                }

                let firstTextBlock = 0;
                if (Array.isArray(message.content)) {
                    firstTextBlock = message.content.findIndex((block) => block.type === "text");
                }

                const expandBlock = async (text: string, block: number): Promise<string> => {
                    const cached = find(message.timestamp, block, text);
                    if (cached !== undefined) {
                        active.add(cached);

                        const generated = find(message.timestamp, block, cached.value);
                        if (generated !== undefined) active.add(generated);
                        return cached.value;
                    }

                    let snapshots: readonly MentionSnapshot[] | undefined;
                    if (messageIndex === latestUser && block === firstTextBlock) {
                        snapshots = options.snapshots;
                    }

                    let value = text;
                    if (snapshots !== undefined || mayContainMention(text, sources)) {
                        value = await expandMentionText(text, sources, {
                            ...options,
                            snapshots,
                        });
                    }

                    active.add(remember(message.timestamp, block, text, value));

                    // A subsequent context handler must not reinterpret generated text.
                    active.add(remember(message.timestamp, block, value, value));

                    return value;
                };
                if (!Array.isArray(message.content)) {
                    const content = await expandBlock(message.content, 0);
                    changed ||= content !== message.content;

                    if (content === message.content) expanded.push(message);
                    else expanded.push({ ...message, content });
                } else {
                    let blockChanged = false;
                    const content: typeof message.content = [];
                    for (const [index, block] of message.content.entries()) {
                        if (block.type !== "text") {
                            content.push(block);
                            continue;
                        }

                        const text = await expandBlock(block.text, index);
                        blockChanged ||= text !== block.text;

                        if (text === block.text) content.push(block);
                        else content.push({ ...block, text });
                    }

                    changed ||= blockChanged;

                    if (blockChanged) expanded.push({ ...message, content });
                    else expanded.push(message);
                }
            }

            // Keep all active-context resolutions; only the historical tail is bounded.
            let historical = order.size - active.size;
            for (const submission of order) {
                if (historical <= 512) break;
                if (active.has(submission)) continue;
                forget(submission);
                historical -= 1;
            }

            let result = messages;
            if (changed) result = expanded;
            processed.add(result);

            return result;
        },
        clear(): void {
            submissions.clear();
            order.clear();
        },
    };
}
