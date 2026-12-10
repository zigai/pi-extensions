const FRECENCY_HALF_LIFE_DAYS = 30;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;

export type InitialSuggestionStrategy =
    | "frecency"
    | "recent"
    | "frequent"
    | "alphabetical"
    | "sourceOrder";

export type InitialSuggestions = {
    readonly strategy: InitialSuggestionStrategy;
    readonly pinned: readonly string[];
};

export type Selection = {
    readonly count: number;
    readonly lastSelectedAt: number;
};

export type SelectionHistory = {
    load(): Promise<ReadonlyMap<string, Selection>>;
    recordSelection(name: string): void;
    flush(): Promise<void>;
};

export type SelectionHistoryOptions = {
    readonly stateFileName: string;
    readonly errorMessage: string;
    readonly filePath?: string;
    readonly now?: () => number;
    readonly onError?: (message: string) => void;
};

const compareNames = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

function historyRankingNeeded(strategy: InitialSuggestionStrategy): boolean {
    return strategy === "frecency" || strategy === "recent" || strategy === "frequent";
}

function frecencyScore(selection: Selection | undefined, now: number): number {
    if (selection === undefined) return 0;

    const ageDays = Math.max(0, now - selection.lastSelectedAt) / MILLISECONDS_PER_DAY;
    return selection.count / (1 + ageDays / FRECENCY_HALF_LIFE_DAYS);
}

function primaryHistoryScore(
    strategy: InitialSuggestionStrategy,
    selection: Selection | undefined,
    now: number,
): number {
    switch (strategy) {
        case "recent":
            return selection?.lastSelectedAt ?? -1;
        case "frequent":
            return selection?.count ?? 0;
        case "frecency":
            return frecencyScore(selection, now);
        case "alphabetical":
        case "sourceOrder":
            return 0;
    }

    return 0;
}

export function rankInitialSuggestions<T>(
    items: readonly T[],
    nameOf: (item: T) => string,
    settings: InitialSuggestions,
    selections: ReadonlyMap<string, Selection>,
    now = Date.now(),
    priorityOf?: (item: T) => number,
): T[] {
    const pinnedIndexes = new Map(settings.pinned.map((name, index) => [name, index]));
    const ranked = items.map((item, sourceIndex) => {
        let priority = 0;
        if (priorityOf !== undefined) priority = priorityOf(item);

        const name = nameOf(item);
        const selection = selections.get(name);

        return {
            item,
            name,
            priority,
            sourceIndex,
            pinIndex: pinnedIndexes.get(name),
            primaryScore: primaryHistoryScore(settings.strategy, selection, now),
            lastSelectedAt: selection?.lastSelectedAt ?? -1,
        };
    });

    ranked.sort((left, right) => {
        const leftPin = left.pinIndex;
        const rightPin = right.pinIndex;
        if (leftPin !== undefined || rightPin !== undefined) {
            if (leftPin === undefined) return 1;
            if (rightPin === undefined) return -1;
            return leftPin - rightPin;
        }

        const priorityComparison = left.priority - right.priority;
        if (priorityComparison !== 0) return priorityComparison;

        switch (settings.strategy) {
            case "alphabetical": {
                const comparison = compareNames(left.name, right.name);
                if (comparison !== 0) return comparison;
                break;
            }
            case "recent": {
                const comparison = right.primaryScore - left.primaryScore;
                if (comparison !== 0) return comparison;
                break;
            }
            case "frequent":
            case "frecency": {
                const comparison = right.primaryScore - left.primaryScore;
                if (comparison !== 0) return comparison;

                const recencyComparison = right.lastSelectedAt - left.lastSelectedAt;
                if (recencyComparison !== 0) return recencyComparison;
                break;
            }
            case "sourceOrder":
                break;
        }

        return left.sourceIndex - right.sourceIndex;
    });

    return ranked.map(({ item }) => item);
}

export async function rankWithSelectionHistory<T>(
    items: readonly T[],
    nameOf: (item: T) => string,
    settings: InitialSuggestions,
    history: SelectionHistory | undefined,
    priorityOf?: (item: T) => number,
): Promise<T[]> {
    let selections: ReadonlyMap<string, Selection> = new Map();
    if (history !== undefined && historyRankingNeeded(settings.strategy)) {
        selections = await history.load();
    }

    return rankInitialSuggestions(items, nameOf, settings, selections, Date.now(), priorityOf);
}

export function createLazySelectionHistory(options: SelectionHistoryOptions): SelectionHistory {
    let historyTask: Promise<SelectionHistory> | undefined;
    let pendingRecords = Promise.resolve();
    let errorReported = false;

    const reportError = (): void => {
        if (errorReported) return;

        errorReported = true;
        options.onError?.(options.errorMessage);
    };

    const unavailableHistory: SelectionHistory = {
        async load() {
            return new Map();
        },
        recordSelection() {
            return;
        },
        async flush() {
            return;
        },
    };
    const getHistory = async (): Promise<SelectionHistory> => {
        if (historyTask !== undefined) return historyTask;

        historyTask = import("./selection-history.ts")
            .then(({ createSelectionHistory }) => createSelectionHistory(options))
            .catch(() => {
                reportError();
                return unavailableHistory;
            });

        return historyTask;
    };

    return {
        async load() {
            return (await getHistory()).load();
        },
        recordSelection(name) {
            pendingRecords = pendingRecords.then(async () => {
                const history = await getHistory();
                history.recordSelection(name);
            });
        },
        async flush() {
            await pendingRecords;

            if (historyTask === undefined) return;

            await (await historyTask).flush();
        },
    };
}
