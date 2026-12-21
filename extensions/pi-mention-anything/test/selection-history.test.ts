import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createSelectionHistory } from "../src/selection-history.ts";

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function createHistoryFixture(rawContent: string) {
    const dir = mkdtempSync(join(tmpdir(), "pi-mention-history-"));
    tempDirs.push(dir);
    const filePath = join(dir, "state.json");
    writeFileSync(filePath, rawContent, "utf8");

    const errors: string[] = [];
    const history = createSelectionHistory({
        stateFileName: "state.json",
        errorMessage: "history failed",
        filePath,
        now: () => 5_000,
        onError: (message) => {
            errors.push(message);
        },
    });

    return { filePath, errors, history };
}

test("recovers valid entries when a sibling entry is invalid and preserves them on write", async () => {
    const { filePath, errors, history } = createHistoryFixture(
        JSON.stringify({
            version: 1,
            selections: {
                alpha: { count: 3, lastSelectedAt: 100 },
                beta: { count: 0, lastSelectedAt: 200 },
                gamma: "bad",
                "": { count: 1, lastSelectedAt: 300 },
            },
        }),
    );

    const loaded = await history.load();
    expect([...loaded.entries()]).toEqual([["alpha", { count: 3, lastSelectedAt: 100 }]]);
    expect(errors).toEqual([]);

    history.recordSelection("newcmd");
    await history.flush();

    const persisted: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    expect(persisted).toEqual({
        version: 1,
        selections: {
            alpha: { count: 3, lastSelectedAt: 100 },
            newcmd: { count: 1, lastSelectedAt: 5_000 },
        },
    });
});

test("loads history files with a leading UTF-8 BOM and unknown extra fields", async () => {
    const { history, errors } = createHistoryFixture(
        `\uFEFF${JSON.stringify({
            version: 1,
            metadata: { migrated: true },
            selections: {
                alpha: { count: 2, lastSelectedAt: 150, sourceHint: "file" },
            },
        })}`,
    );

    const loaded = await history.load();
    expect([...loaded.entries()]).toEqual([["alpha", { count: 2, lastSelectedAt: 150 }]]);
    expect(errors).toEqual([]);
});

test("preserves future-version or corrupt files instead of overwriting them on recordSelection", async () => {
    const futureContent = JSON.stringify({
        version: 2,
        selections: { futureItem: { hits: 9 } },
    });
    const future = createHistoryFixture(futureContent);

    expect([...(await future.history.load()).keys()]).toEqual([]);
    future.history.recordSelection("newcmd");
    await future.history.flush();

    expect(future.errors).toEqual(["history failed"]);
    expect(readFileSync(future.filePath, "utf8")).toBe(futureContent);
    expect([...(await future.history.load()).entries()]).toEqual([
        ["newcmd", { count: 1, lastSelectedAt: 5_000 }],
    ]);

    const corruptContent = "{not valid json";
    const corrupt = createHistoryFixture(corruptContent);

    expect([...(await corrupt.history.load()).keys()]).toEqual([]);
    corrupt.history.recordSelection("newcmd");
    await corrupt.history.flush();

    expect(corrupt.errors).toEqual(["history failed"]);
    expect(readFileSync(corrupt.filePath, "utf8")).toBe(corruptContent);

    const allInvalidContent = JSON.stringify({
        version: 1,
        selections: { broken: { count: 0, lastSelectedAt: -1 } },
    });
    const allInvalid = createHistoryFixture(allInvalidContent);

    expect([...(await allInvalid.history.load()).keys()]).toEqual([]);
    allInvalid.history.recordSelection("newcmd");
    await allInvalid.history.flush();

    expect(allInvalid.errors).toEqual(["history failed"]);
    expect(readFileSync(allInvalid.filePath, "utf8")).toBe(allInvalidContent);
});
