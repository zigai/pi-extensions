import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import type {
    Selection,
    SelectionHistory,
    SelectionHistoryOptions,
} from "./initial-suggestions.ts";

const HISTORY_VERSION = 1;
const MAX_HISTORY_ENTRIES = 1_000;

const selectionSchema = Type.Object({
    count: Type.Integer({ minimum: 1 }),
    lastSelectedAt: Type.Integer({ minimum: 0 }),
});

const selectionHistoryDocumentSchema = Type.Object({
    version: Type.Literal(HISTORY_VERSION),
    selections: Type.Record(Type.String(), Type.Unknown()),
});

type SelectionHistoryFile = {
    readonly version: typeof HISTORY_VERSION;
    readonly selections: Record<string, Static<typeof selectionSchema>>;
};

function isNodeErrorWithCode(cause: unknown): cause is Error & { readonly code: string } {
    return cause instanceof Error && "code" in cause && typeof cause.code === "string";
}

function stripBom(text: string): string {
    if (text.startsWith("\uFEFF")) return text.slice(1);
    return text;
}

function parseHistory(text: string): Map<string, Selection> {
    const parsed: unknown = JSON.parse(stripBom(text));
    if (!Value.Check(selectionHistoryDocumentSchema, parsed)) {
        throw new Error("selection history has an invalid structure");
    }

    const rawEntries = Object.entries(parsed.selections);
    const recovered = new Map<string, Selection>();
    for (const [key, rawEntry] of rawEntries) {
        if (key.length === 0 || !Value.Check(selectionSchema, rawEntry)) continue;

        recovered.set(key, {
            count: rawEntry.count,
            lastSelectedAt: rawEntry.lastSelectedAt,
        });
    }

    if (rawEntries.length > 0 && recovered.size === 0) {
        throw new Error("selection history contains no recoverable entries");
    }

    return recovered;
}

function historyFile(selections: ReadonlyMap<string, Selection>): SelectionHistoryFile {
    const recentSelections = [...selections.entries()]
        .sort((left, right) => right[1].lastSelectedAt - left[1].lastSelectedAt)
        .slice(0, MAX_HISTORY_ENTRIES);

    return {
        version: HISTORY_VERSION,
        selections: Object.fromEntries(recentSelections),
    };
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;

    try {
        await fs.writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx" });
        await fs.rename(temporaryPath, filePath);
    } catch (cause) {
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined);

        throw cause;
    }
}

export function createSelectionHistory(options: SelectionHistoryOptions): SelectionHistory {
    const filePath = options.filePath ?? path.join(getAgentDir(), "state", options.stateFileName);
    const now = options.now ?? Date.now;
    let selections = new Map<string, Selection>();
    let loadTask: Promise<void> | undefined;
    let pendingWrites = Promise.resolve();
    let errorReported = false;
    let canPersist = true;

    const reportError = (): void => {
        if (errorReported) return;

        errorReported = true;
        options.onError?.(options.errorMessage);
    };

    const ensureLoaded = async (): Promise<void> => {
        if (loadTask !== undefined) return loadTask;

        loadTask = fs
            .readFile(filePath, "utf8")
            .then((text) => {
                selections = parseHistory(text);
                canPersist = true;
            })
            .catch((cause: unknown) => {
                if (!isNodeErrorWithCode(cause) || cause.code !== "ENOENT") {
                    reportError();
                    canPersist = false;
                }

                selections = new Map();
            });

        return loadTask;
    };

    const persist = async (): Promise<void> => {
        if (!canPersist) return;

        const content = `${JSON.stringify(historyFile(selections), null, 2)}\n`;
        await atomicWrite(filePath, content);
    };

    return {
        async load() {
            await ensureLoaded();
            return new Map(selections);
        },
        recordSelection(name) {
            pendingWrites = pendingWrites
                .then(async () => {
                    await ensureLoaded();

                    const previous = selections.get(name);
                    selections.set(name, {
                        count: (previous?.count ?? 0) + 1,
                        lastSelectedAt: now(),
                    });
                    await persist();
                })
                .catch(() => {
                    reportError();
                });
        },
        async flush() {
            await pendingWrites;
        },
    };
}
