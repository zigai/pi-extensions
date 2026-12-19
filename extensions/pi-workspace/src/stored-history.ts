import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export type HistoryScope = "branch" | "all";

export type StoredEntry = {
    readonly id: string;
    readonly timestamp: string;
    readonly kind: string;
    readonly text: string;
    readonly onCurrentBranch: boolean;
};

type IndexedEntry = {
    readonly entry: StoredEntry;
    readonly searchable: string;
};

type StoredList = readonly StoredNode[];
type StoredRecord = { readonly [key: string]: StoredNode | undefined };
type StoredNode = string | number | boolean | null | StoredList | StoredRecord;

function isStoredNode(value: unknown): value is StoredNode {
    return (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        typeof value === "object"
    );
}

function isStoredText(node: StoredNode): node is string | number | boolean {
    return (
        typeof node === "string" ||
        (typeof node === "number" && Number.isFinite(node)) ||
        typeof node === "boolean"
    );
}

function isStoredList(node: StoredNode): node is StoredList {
    return Array.isArray(node);
}

function appendStoredContent(node: StoredNode, content: string[]): void {
    if (isStoredText(node)) {
        content.push(String(node));
        return;
    }

    if (isStoredList(node)) {
        for (const [index, item] of node.entries()) {
            content.push(String(index));

            if (isStoredNode(item)) appendStoredContent(item, content);
        }

        return;
    }

    if (node === null) return;

    for (const [key, item] of Object.entries(node)) {
        if (!isStoredNode(item)) continue;

        content.push(key);
        appendStoredContent(item, content);
    }
}

function storedContent(entry: SessionEntry): string {
    const content: string[] = [];
    if (isStoredNode(entry)) appendStoredContent(entry, content);

    return content.join("\n");
}

export class StoredHistory {
    private readonly entries = new Map<string, IndexedEntry>();

    constructor(session: ExtensionContext["sessionManager"]) {
        const branch = new Set(session.getBranch().map((entry) => entry.id));
        for (const rawEntry of session.getEntries()) {
            let formattedText: string | undefined;
            const entry: StoredEntry = {
                id: rawEntry.id,
                timestamp: rawEntry.timestamp,
                kind: rawEntry.type,
                onCurrentBranch: branch.has(rawEntry.id),
                get text(): string {
                    formattedText ??= JSON.stringify(rawEntry, null, 2);
                    return formattedText;
                },
            };

            this.entries.set(rawEntry.id, {
                entry,
                searchable: storedContent(rawEntry).toLowerCase(),
            });
        }
    }

    list(scope: HistoryScope = "branch"): readonly StoredEntry[] {
        return this.scopedEntries(scope).map((record) => record.entry);
    }

    search(query: string, scope: HistoryScope = "branch"): readonly StoredEntry[] {
        if (query.length === 0) return [];

        const literal = query.toLowerCase();
        return this.scopedEntries(scope)
            .filter((record) => record.searchable.includes(literal))
            .map((record) => record.entry);
    }

    open(id: string): StoredEntry | undefined {
        return this.entries.get(id)?.entry;
    }

    private scopedEntries(scope: HistoryScope): readonly IndexedEntry[] {
        const entries = [...this.entries.values()];
        if (scope === "all") return entries;

        return entries.filter((record) => record.entry.onCurrentBranch);
    }
}
