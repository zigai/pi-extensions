import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
    createCommandScriptFormatter,
    parseScriptFormatterCommandsValue,
} from "../../../../src/tools/built-in/bash/formatter.ts";
import { createFormatterOutputStore } from "../../../../src/tools/built-in/bash/formatter-store.ts";

type Fixture = {
    readonly root: string;
    readonly store: string;
    readonly program: string;
    readonly runs: () => number;
};

function fixture(exitCode = 0): Fixture {
    const root = mkdtempSync(join(tmpdir(), "pi-glowup-formatter-store-"));
    onTestFinished(() => {
        chmodSync(root, 0o700);
        rmSync(root, { recursive: true, force: true });
    });
    const program = join(root, "upper.mjs");
    const counter = join(root, "runs");
    writeFileSync(counter, "");
    let body = "process.stdout.write(input.toUpperCase());";
    if (exitCode !== 0) body = `process.exit(${exitCode});`;

    writeFileSync(
        program,
        `import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(counter)}, "run\\n");\nconst input = readFileSync(0, "utf8");\n${body}\n`,
    );

    return {
        root,
        store: join(root, "store"),
        program,
        runs: () => readFileSync(counter, "utf8").split("\n").filter(Boolean).length,
    };
}

function formatterFor(
    setup: Fixture,
    args: readonly string[] = [],
    reportWarning: (message: string) => void = () => {},
) {
    const formatter = createCommandScriptFormatter(
        parseScriptFormatterCommandsValue({
            python: { kind: "command", command: [process.execPath, setup.program, ...args] },
        }),
        reportWarning,
        createFormatterOutputStore(setup.store, reportWarning),
    );
    if (formatter === undefined) throw new Error("Expected a formatter");

    return formatter;
}

async function storedEntries(setup: Fixture, count: number): Promise<void> {
    await vi.waitUntil(
        () => {
            try {
                return (
                    readdirSync(setup.store).filter((name) => name.endsWith(".txt")).length >= count
                );
            } catch {
                return false;
            }
        },
        { timeout: 5_000 },
    );
}

const input = { label: "Python", language: "python", code: "print(value)" };

describe("formatter output store", () => {
    it("serves a later session from stored output without running the formatter", async () => {
        const setup = fixture();
        await expect(formatterFor(setup)(input)).resolves.toBe("PRINT(VALUE)");
        await storedEntries(setup, 1);

        await expect(formatterFor(setup)(input)).resolves.toBe("PRINT(VALUE)");
        expect(setup.runs()).toBe(1);
    });

    it("runs again when the profile arguments change", async () => {
        const setup = fixture();
        await formatterFor(setup)(input);
        await storedEntries(setup, 1);

        await formatterFor(setup, ["--other"])(input);
        expect(setup.runs()).toBe(2);
    });

    it.skipIf(process.platform === "win32")(
        "runs again when the formatter executable is replaced",
        async () => {
            const setup = fixture();
            const wrapper = join(setup.root, "upper");
            writeFileSync(
                wrapper,
                `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(setup.program)} "$@"\n`,
                { mode: 0o755 },
            );
            const runWrapper = () => {
                const formatter = createCommandScriptFormatter(
                    parseScriptFormatterCommandsValue({
                        python: { kind: "command", command: [wrapper] },
                    }),
                    () => {},
                    createFormatterOutputStore(setup.store, () => {}),
                );
                if (formatter === undefined) throw new Error("Expected a formatter");

                return formatter(input);
            };

            await runWrapper();
            await storedEntries(setup, 1);

            const later = new Date(Date.now() + 60_000);
            utimesSync(wrapper, later, later);

            await runWrapper();
            expect(setup.runs()).toBe(2);
        },
    );

    it("does not keep output from a formatter that rejected the source", async () => {
        const setup = fixture(3);
        await expect(formatterFor(setup)(input)).resolves.toBeUndefined();
        const firstSessionRuns = setup.runs();

        await expect(formatterFor(setup)(input)).resolves.toBeUndefined();
        expect(setup.runs()).toBeGreaterThan(firstSessionRuns);
    });

    it.skipIf(process.platform === "win32")(
        "keeps formatting and reports once when the store cannot be written",
        async () => {
            const setup = fixture();
            mkdirSync(setup.store);
            chmodSync(setup.store, 0o500);
            const warnings: string[] = [];
            const formatter = formatterFor(setup, [], (message) => {
                warnings.push(message);
            });

            await expect(formatter(input)).resolves.toBe("PRINT(VALUE)");
            await expect(formatter({ ...input, code: "print(other)" })).resolves.toBe(
                "PRINT(OTHER)",
            );
            await vi.waitUntil(() => warnings.length > 0, { timeout: 5_000 });

            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("Formatter output cache is unavailable");
        },
    );

    it("bounds the number of stored outputs", async () => {
        const setup = fixture();
        mkdirSync(setup.store);

        for (let index = 0; index < 2001; index += 1)
            writeFileSync(join(setup.store, `${String(index).padStart(64, "0")}.txt`), "old");

        await formatterFor(setup)(input);
        await vi.waitUntil(
            () => readdirSync(setup.store).filter((name) => name.endsWith(".txt")).length <= 1501,
            { timeout: 5_000 },
        );
    });
});
