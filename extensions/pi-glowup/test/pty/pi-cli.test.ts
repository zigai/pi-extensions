import { visibleWidth } from "@earendil-works/pi-tui";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { getGlowupGlobalConfigPath } from "../../src/config/load.ts";
import { PiPtyProcess, type PiProcessOptions, type PtyScreenFrame } from "./pi-process-harness.ts";

const CTRL_O = "\u000f";
const oxfmtExecutable = join(
    dirname(createRequire(import.meta.url).resolve("oxfmt/package.json")),
    "bin",
    "oxfmt",
);
const PTY_TIMEOUT_MS = process.env.CI !== undefined ? 40_000 : 20_000;

type FixtureWorkspace = {
    readonly root: string;
    readonly cwd: string;
    readonly agentDir: string;
    readonly sessionPath: string;
};

function glowupEntrypoint(): string {
    const override = process.env.PI_GLOWUP_ENTRYPOINT;
    if (override !== undefined && override.length > 0) {
        return resolve(override);
    }

    return resolve("src/index.ts");
}

function createFixtureWorkspace(workspaceName = "workspace"): FixtureWorkspace {
    const root = mkdtempSync(join(tmpdir(), "pi-glowup-pty-"));
    const cwd = join(root, workspaceName);
    const agentDir = join(root, "agent");
    const extensionDirectory = join(agentDir, "extensions");
    const configDirectory = join(agentDir, "extension-settings");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(extensionDirectory, { recursive: true });
    mkdirSync(configDirectory, { recursive: true });

    const glowupPath = glowupEntrypoint();
    const providerPath = resolve("test/pty/fixtures/offline-provider.ts");
    writeFileSync(
        join(extensionDirectory, "glowup.ts"),
        `export { default } from ${JSON.stringify(glowupPath)};\n`,
    );

    writeFileSync(
        join(extensionDirectory, "offline-provider.ts"),
        `export { default } from ${JSON.stringify(providerPath)};\n`,
    );

    copyFileSync(resolve("test/pty/fixtures/settings.json"), join(agentDir, "settings.json"));
    copyFileSync(resolve("test/pty/fixtures/keybindings.json"), join(agentDir, "keybindings.json"));
    copyFileSync(resolve("test/pty/fixtures/config.json"), getGlowupGlobalConfigPath(agentDir));
    const sessionPath = join(root, "restored-session.jsonl");
    const sessionFixture = readFileSync(
        resolve("test/pty/fixtures/restored-session.jsonl"),
        "utf8",
    ).replace("/deterministic/pty-fixture", () => JSON.stringify(cwd).slice(1, -1));
    writeFileSync(sessionPath, sessionFixture);

    return { root, cwd, agentDir, sessionPath };
}

const UV_PYTHON_LAUNCHER = "$ uv run --offline --no-project python -c … -- demo --verbose";

function launchOptions(
    fixture: FixtureWorkspace,
    options: Partial<
        Pick<PiProcessOptions, "sessionPath" | "initialPrompt" | "tuiMode" | "columns" | "rows">
    > = {},
): PiProcessOptions {
    return {
        cwd: fixture.cwd,
        agentDir: fixture.agentDir,
        columns: 160,
        rows: 42,
        ...options,
    };
}

function mutationBlock(frame: PtyScreenFrame, path: string, followingText: string): string {
    const start = frame.rows.findIndex((row) => row.text.includes(`Patched ${path}`));
    if (start < 0) throw new Error(`missing completed mutation header for ${path}`);

    const end = frame.rows.findIndex(
        (row, index) => index > start && row.text.includes(followingText),
    );
    if (end < 0) throw new Error(`missing following transcript marker ${followingText}`);
    return frame.rows
        .slice(start, end)
        .map((row) => row.text.trimEnd())
        .join("\n")
        .trimEnd();
}

function countMatches(text: string, pattern: RegExp): number {
    return [...text.matchAll(pattern)].length;
}

function expectTerminalInvariants(frame: PtyScreenFrame, internalPaths: readonly string[]): void {
    expect(frame.text).not.toContain("Patch patch");
    expect(frame.text).not.toContain("undefined");
    expect(frame.text).not.toContain("NaN");
    expect(frame.text).not.toContain("�");
    expect(frame.text).not.toMatch(/"patch"\s*:/u);
    expect(frame.text).not.toContain("artifacts/pty");

    for (const internalPath of internalPaths) expect(frame.text).not.toContain(internalPath);
    expect(
        countMatches(frame.text, /\b(?:Patching|Patched|Failed to patch)\b/gu),
    ).toBeLessThanOrEqual(1);

    for (const row of frame.rows) {
        expect(visibleWidth(row.text)).toBeLessThanOrEqual(frame.columns);
        expect(row.isWrapped).toBe(false);
    }
}

function trailingBlankRowsBefore(frame: PtyScreenFrame, text: string): number {
    const end = frame.rows.findIndex((row) => row.text.includes(text));
    if (end < 0) throw new Error(`missing terminal row containing ${text}`);

    let blanks = 0;
    for (let index = end - 1; index >= 0 && frame.rows[index]?.text.trim() === ""; index -= 1) {
        blanks += 1;
    }

    return blanks;
}

function lifecycleState(frame: PtyScreenFrame): string | undefined {
    if (frame.text.includes("Patched src/current.ts")) return "completed";
    if (frame.text.includes("Patching src/current.ts")) return "rewritten";

    if (frame.text.includes("Patching src/obsolete.ts") && !frame.text.includes("staleTailTwo")) {
        return "shrunk";
    }

    if (frame.text.includes("Patching src/obsolete.ts")) return "obsolete";
    if (/\bPatching\b/u.test(frame.text)) return "header";
    return undefined;
}

function compressedLifecycle(frames: readonly PtyScreenFrame[]): readonly string[] {
    const states: string[] = [];
    for (const frame of frames) {
        const state = lifecycleState(frame);
        if (state !== undefined && states.at(-1) !== state) states.push(state);
    }

    return states;
}

describe("actual Pi CLI in a real PTY", () => {
    const fixtures: FixtureWorkspace[] = [];

    afterEach(() => {
        for (const fixture of fixtures.splice(0)) {
            rmSync(fixture.root, { recursive: true, force: true });
        }
    });

    it("keeps restored mutation history immutable through expansion, resize, reload, and resume", async () => {
        const fixture = createFixtureWorkspace('workspace "$&\\end');
        fixtures.push(fixture);
        let pi = new PiPtyProcess(launchOptions(fixture, { sessionPath: fixture.sessionPath }));
        try {
            const initial = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("Patched restored.ts") &&
                    frame.text.includes("SESSION_SENTINEL") &&
                    frame.text.includes("ASK_RESTORE_SENTINEL") &&
                    frame.text.includes("Asked User") &&
                    frame.text.includes("Choose one:"),
                PTY_TIMEOUT_MS,
            );
            expectTerminalInvariants(initial, [
                resolve("test/pty/fixtures/offline-provider.ts"),
                resolve("artifacts/pty"),
            ]);
            const initialBlock = mutationBlock(initial, "restored.ts", "SESSION_SENTINEL");
            expect(initialBlock).toContain("… +");
            expect(initialBlock).not.toContain("ctrl+o");
            expect(initialBlock).not.toContain("restored5");
            expect(initial.text).toContain("Candidates · Which candidates should be restored?");
            expect(initial.text).toContain("Stable only");
            expect(initial.text).not.toContain("questions: 1 item");

            let nextSequence = pi.frames().length;
            pi.sendKey(CTRL_O);
            const expanded = await pi.waitForFrame(
                (frame) => frame.text.includes("restored5"),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            expectTerminalInvariants(expanded, [resolve("test/pty/fixtures/offline-provider.ts")]);
            expect(countMatches(expanded.text, /Patched restored\.ts/gu)).toBe(1);

            nextSequence = pi.frames().length;
            pi.sendKey(CTRL_O);
            const collapsed = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("Patched restored.ts") &&
                    frame.text.includes("SESSION_SENTINEL") &&
                    !frame.text.includes("restored5"),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            expect(mutationBlock(collapsed, "restored.ts", "SESSION_SENTINEL")).toBe(initialBlock);

            nextSequence = pi.frames().length;
            pi.resize(70, 42);
            const narrow = await pi.waitForFrame(
                (frame) => frame.columns === 70 && frame.text.includes("Patched restored.ts"),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            expectTerminalInvariants(narrow, [resolve("test/pty/fixtures/offline-provider.ts")]);

            nextSequence = pi.frames().length;
            pi.resize(160, 42);
            const widened = await pi.waitForFrame(
                (frame) => frame.columns === 160 && frame.text.includes("SESSION_SENTINEL"),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            expect(mutationBlock(widened, "restored.ts", "SESSION_SENTINEL")).toBe(initialBlock);

            nextSequence = pi.frames().length;
            pi.sendText("/reload\r");
            await pi.waitForFrame(
                (frame) => frame.text.includes("Reloading keybindings"),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            const reloaded = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("Patched restored.ts") &&
                    frame.text.includes("SESSION_SENTINEL") &&
                    !frame.text.includes("Reloading keybindings"),
                PTY_TIMEOUT_MS,
                nextSequence + 1,
            );
            expect(mutationBlock(reloaded, "restored.ts", "SESSION_SENTINEL")).toBe(initialBlock);
            expectTerminalInvariants(reloaded, [resolve("test/pty/fixtures/offline-provider.ts")]);

            await pi.stop();
            pi = new PiPtyProcess(launchOptions(fixture, { sessionPath: fixture.sessionPath }));
            const resumed = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("Patched restored.ts") &&
                    frame.text.includes("SESSION_SENTINEL"),
                PTY_TIMEOUT_MS,
            );
            expect(mutationBlock(resumed, "restored.ts", "SESSION_SENTINEL")).toBe(initialBlock);
            expectTerminalInvariants(resumed, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("restored-resize-reload-resume", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 60_000);

    it("shows every restored mutation row and reflows apply_patch in fullscreen", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                toolLabels: { mode: "lifecycle" },
                appearance: { sideBySideLayout: "fixed" },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, {
                sessionPath: fixture.sessionPath,
                tuiMode: "fullscreen",
            }),
        );
        try {
            const wide = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("Patched restored.ts") &&
                    frame.text.includes("restored9") &&
                    frame.text.includes("SESSION_SENTINEL"),
                PTY_TIMEOUT_MS,
            );
            const wideBlock = mutationBlock(wide, "restored.ts", "SESSION_SENTINEL");
            expect(wideBlock).toContain("restored1");
            expect(wideBlock).toContain("restored5");
            expect(wideBlock).toContain("restored9");
            expect(wideBlock).toContain(" │ ");
            expectTerminalInvariants(wide, [resolve("test/pty/fixtures/offline-provider.ts")]);

            const nextSequence = pi.frames().length;
            pi.resize(70, 42);
            const narrow = await pi.waitForFrame(
                (frame) =>
                    frame.columns === 70 &&
                    frame.text.includes("restored9") &&
                    frame.text.includes("SESSION_SENTINEL") &&
                    !mutationBlock(frame, "restored.ts", "SESSION_SENTINEL").includes(" │ "),
                PTY_TIMEOUT_MS,
                nextSequence,
            );
            const narrowBlock = mutationBlock(narrow, "restored.ts", "SESSION_SENTINEL");
            expect(narrowBlock).toContain("restored1");
            expect(narrowBlock).toContain("restored9");
            expect(narrowBlock).not.toContain(" │ ");
            expectTerminalInvariants(narrow, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("full-default-apply-patch", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("uses unified layout when a content-aware split pane would wrap", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        mkdirSync(join(fixture.cwd, "src"), { recursive: true });
        writeFileSync(
            join(fixture.cwd, "src/layout.ts"),
            `export const longValue = "${"x".repeat(72)}old";\n`,
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, {
                initialPrompt: "run the deterministic wrapping patch",
                tuiMode: "fullscreen",
            }),
        );
        try {
            const unified = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.text.includes("Edited src/layout.ts") &&
                    frame.text.includes("old") &&
                    frame.text.includes("new"),
                PTY_TIMEOUT_MS,
            );
            const changedRows = unified.rows.filter(
                (row) =>
                    row.text.includes("longValue") &&
                    (row.text.includes("old") || row.text.includes("new")),
            );
            expect(changedRows).toHaveLength(2);
            expect(changedRows.every((row) => !row.isWrapped)).toBe(true);
            expect(
                changedRows.every((row) => !(row.text.includes("old") && row.text.includes("new"))),
            ).toBe(true);

            expectTerminalInvariants(unified, [resolve("test/pty/fixtures/offline-provider.ts")]);

            const wideSequence = pi.frames().length;
            pi.resize(240, 42);
            const split = await pi.waitForFrame(
                (frame) =>
                    frame.columns === 240 &&
                    frame.rows.some(
                        (row) =>
                            row.text.includes("longValue") &&
                            row.text.includes("old") &&
                            row.text.includes("new"),
                    ),
                PTY_TIMEOUT_MS,
                wideSequence,
            );
            expectTerminalInvariants(split, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("content-aware-wrap-fallback", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it.each(["token", "statement", "block"])(
        "reflows a completed Bash chain in %s mode in the actual Pi process",
        async (code) => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            writeFileSync(
                getGlowupGlobalConfigPath(fixture.agentDir),
                JSON.stringify({ streaming: { code } }),
            );
            const pi = new PiPtyProcess(
                launchOptions(fixture, { initialPrompt: "run the deterministic bash chain" }),
            );
            try {
                const wide = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes("STREAM_COMPLETE") &&
                        frame.rows.some((row) => row.text.includes("$ printf 'CHAIN_ALPHA")),
                    PTY_TIMEOUT_MS,
                );
                const wideCallRows = wide.rows.filter((row) =>
                    row.text.includes("$ printf 'CHAIN_ALPHA"),
                );
                expect(wideCallRows).toHaveLength(1);
                expect(wideCallRows[0]?.text).toContain("&& printf");
                expectTerminalInvariants(wide, [resolve("test/pty/fixtures/offline-provider.ts")]);

                const narrowSequence = pi.frames().length;
                pi.resize(44, 42);
                const narrow = await pi.waitForFrame(
                    (frame) =>
                        frame.columns === 44 &&
                        frame.rows.some(
                            (row) =>
                                row.text.includes("$ printf 'CHAIN_ALPHA\\n' &&") &&
                                !row.text.includes("CHAIN_BETA"),
                        ) &&
                        frame.rows.some((row) => row.text.includes("printf 'CHAIN_BETA\\n'")),
                    PTY_TIMEOUT_MS,
                    narrowSequence,
                );
                expect(
                    narrow.rows
                        .filter(
                            (row) =>
                                row.text.includes("CHAIN_ALPHA") || row.text.includes("CHAIN_BETA"),
                        )
                        .every((row) => !row.isWrapped),
                ).toBe(true);

                expectTerminalInvariants(narrow, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);

                const restoredSequence = pi.frames().length;
                pi.resize(160, 42);
                const restored = await pi.waitForFrame(
                    (frame) =>
                        frame.columns === 160 &&
                        frame.rows.some(
                            (row) =>
                                row.text.includes("$ printf 'CHAIN_ALPHA") &&
                                row.text.includes("&& printf 'CHAIN_BETA"),
                        ),
                    PTY_TIMEOUT_MS,
                    restoredSequence,
                );
                expect(
                    restored.rows.filter((row) => row.text.includes("$ printf 'CHAIN_ALPHA")),
                ).toHaveLength(1);

                expectTerminalInvariants(restored, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts("bash-chain-resize", cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        45_000,
    );

    it.each(["token", "statement", "block"])(
        "separates and structures compound Bash in %s mode even when the command fits",
        async (code) => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            writeFileSync(
                getGlowupGlobalConfigPath(fixture.agentDir),
                JSON.stringify({ streaming: { code } }),
            );
            const pi = new PiPtyProcess(
                launchOptions(fixture, {
                    columns: 312,
                    initialPrompt: "run the deterministic bash layout",
                }),
            );
            try {
                const completed = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes("STREAM_COMPLETE") &&
                        frame.rows.some((row) =>
                            row.text.includes("$ for item in alpha beta gamma delta; do"),
                        ) &&
                        frame.rows.some((row) => row.text.includes("    if test")) &&
                        frame.rows.some((row) => row.text.includes("  done | sort")),
                    PTY_TIMEOUT_MS,
                );

                expect(completed.text).not.toContain("• Bash");
                expectTerminalInvariants(completed, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts("wide-compound-bash-layout", cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        45_000,
    );

    it("shows a restored Bash command after leading blank lines", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        const source = readFileSync(fixture.sessionPath, "utf8").trimEnd();
        const usage = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };

        const restored = [
            {
                type: "message",
                id: "00000008",
                parentId: "00000007",
                timestamp: "2026-07-15T12:00:08.000Z",
                message: {
                    role: "assistant",
                    content: [
                        {
                            type: "toolCall",
                            id: "blank-bash",
                            name: "bash",
                            arguments: { command: `${"\n".repeat(12)}printf 'visible-command'` },
                        },
                    ],
                    api: "pty-offline",
                    provider: "pty-offline",
                    model: "deterministic",
                    usage,
                    stopReason: "toolUse",
                    timestamp: 1784116808000,
                },
            },
            {
                type: "message",
                id: "00000009",
                parentId: "00000008",
                timestamp: "2026-07-15T12:00:09.000Z",
                message: {
                    role: "toolResult",
                    toolCallId: "blank-bash",
                    toolName: "bash",
                    content: [{ type: "text", text: "result-marker" }],
                    isError: false,
                    timestamp: 1784116809000,
                },
            },
        ];
        writeFileSync(
            fixture.sessionPath,
            `${source}\n${restored.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
        );
        const pi = new PiPtyProcess(launchOptions(fixture, { sessionPath: fixture.sessionPath }));
        try {
            const frame = await pi.waitForFrame(
                (current) => current.text.includes("result-marker"),
                PTY_TIMEOUT_MS,
            );
            expect(frame.text).toContain("printf");
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("leading-blank-bash", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("formats a restored Node call in the real transcript", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        javascript: { kind: "javascript", command: [oxfmtExecutable] },
                    },
                },
            }),
        );
        const source = readFileSync(fixture.sessionPath, "utf8").trimEnd();
        const usage = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };

        const restored = [
            {
                type: "message",
                id: "00000008",
                parentId: "00000007",
                timestamp: "2026-07-15T12:00:08.000Z",
                message: {
                    role: "assistant",
                    content: [
                        {
                            type: "toolCall",
                            id: "restored-node",
                            name: "bash",
                            arguments: {
                                command: `node -e 'const value = "RESTORED_NODE_SOURCE"; console.log(value)'`,
                            },
                        },
                    ],
                    api: "pty-offline",
                    provider: "pty-offline",
                    model: "deterministic",
                    usage,
                    stopReason: "toolUse",
                    timestamp: 1784116808000,
                },
            },
            {
                type: "message",
                id: "00000009",
                parentId: "00000008",
                timestamp: "2026-07-15T12:00:09.000Z",
                message: {
                    role: "toolResult",
                    toolCallId: "restored-node",
                    toolName: "bash",
                    content: [{ type: "text", text: "RESTORED_NODE_SOURCE" }],
                    isError: false,
                    timestamp: 1784116809000,
                },
            },
        ];
        writeFileSync(
            fixture.sessionPath,
            `${source}\n${restored.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
        );
        const pi = new PiPtyProcess(launchOptions(fixture, { sessionPath: fixture.sessionPath }));
        try {
            const formatted = await pi.waitForFrame(
                (frame) =>
                    frame.rows.some((row) => row.text.startsWith("  const value")) &&
                    frame.rows.some((row) => row.text.startsWith("  console.log(value)")),
                PTY_TIMEOUT_MS,
            );

            expect(formatted.text).toMatch(/^\$ node -e\b/mu);
            expect(formatted.text).toContain("RESTORED_NODE_SOURCE");
            expectTerminalInvariants(formatted, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("restored-node-formatter-preview", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it.each(["compact", "outline"])(
        "enforces generated-content policy in %s results while stdout stays immediate",
        async (presentation) => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            writeFileSync(
                getGlowupGlobalConfigPath(fixture.agentDir),
                JSON.stringify({
                    presentation,
                    streaming: { prose: "sentence", code: "statement" },
                }),
            );
            const pi = new PiPtyProcess(
                launchOptions(fixture, { initialPrompt: "run the deterministic generated policy" }),
            );
            try {
                const partial = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes("const POLICY_READY = 1;") &&
                        frame.text.includes("POLICY_PROSE_READY.") &&
                        frame.text.includes("POLICY_STDOUT_IMMEDIATE"),
                    PTY_TIMEOUT_MS,
                );
                expect(partial.text).not.toContain("POLICY_PENDING");
                expect(partial.text).not.toContain("POLICY_PROSE_PENDING");
                const expandedSequence = pi.frames().length;
                pi.sendKey(CTRL_O);
                pi.resize(80, 42);
                const expanded = await pi.waitForFrame(
                    (frame) => frame.columns === 80 && frame.text.includes("POLICY_READY"),
                    PTY_TIMEOUT_MS,
                    expandedSequence,
                );
                expect(expanded.text).not.toContain("POLICY_PENDING");
                expect(expanded.text).not.toContain("POLICY_PROSE_PENDING");

                for (const frame of pi.frames()) {
                    expect(frame.text).not.toContain("POLICY_PENDING");
                    expect(frame.text).not.toContain("POLICY_PROSE_PENDING");
                }

                writeFileSync(join(fixture.cwd, "release-generated-policy"), "release");
                const completed = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes("STREAM_COMPLETE") &&
                        frame.text.includes("const POLICY_PENDING = 2;") &&
                        frame.text.includes("POLICY_PROSE_PENDING"),
                    PTY_TIMEOUT_MS,
                );
                expectTerminalInvariants(completed, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts(`generated-policy-${presentation}`, cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        45_000,
    );

    it.each(["!", "!!"])(
        "leaves the user's %s shell output immediate",
        async (prefix) => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            writeFileSync(
                getGlowupGlobalConfigPath(fixture.agentDir),
                JSON.stringify({ streaming: { prose: "paragraph", code: "block" } }),
            );
            const pi = new PiPtyProcess(launchOptions(fixture));
            try {
                await pi.waitForText("POLICY_FIXTURE_READY", PTY_TIMEOUT_MS);
                pi.sendText(`${prefix}printf '%s' SHELL_RAW_MARKER\r`);
                await pi.waitForFrame(
                    (frame) => frame.rows.some((row) => row.text.trim() === "SHELL_RAW_MARKER"),
                    PTY_TIMEOUT_MS,
                );
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts(`untouched-shell-${prefix.length}`, cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        45_000,
    );

    it("formats codemode JavaScript in the real transcript", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        javascript: { kind: "javascript", command: [oxfmtExecutable] },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic codemode format" }),
        );
        try {
            const formatted = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.rows.some((row) => row.text.includes("│ const message")) &&
                    frame.rows.some((row) => row.text.includes("│ text(message);")),
                PTY_TIMEOUT_MS,
            );

            expect(formatted.text).toContain("Codemode");
            expect(formatted.text).toContain("CODEMODE_SOURCE");
            expectTerminalInvariants(formatted, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("codemode-formatter-preview", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("preserves exported declarations and constructor callbacks in real streamed Markdown", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                streaming: { code: "statement" },
                scriptPreview: {
                    formatters: {
                        typescript: { kind: "typescript", command: [oxfmtExecutable] },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "show the deterministic structural source" }),
        );
        try {
            const rendered = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STRUCTURAL_SOURCE_COMPLETE") &&
                    frame.text.includes("export async function verify()") &&
                    frame.text.includes("await new Promise<void>((resolve, reject) => {"),
                PTY_TIMEOUT_MS,
            );
            expect(rendered.text).toContain("ready(resolve, reject);");
            expect(rendered.text).not.toContain("exportasync");
            expect(rendered.text).not.toContain("display formatter");
            expectTerminalInvariants(rendered, [resolve("test/pty/fixtures/offline-provider.ts")]);

            for (const frame of pi.frames()) {
                expect(frame.text).not.toContain("exportasync");
                expect(frame.text).not.toContain("Promise<void>(resolve, reject) =>");
            }
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("structural-source-fidelity", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("shows formatter failures as notifications without corrupting the input draft", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        javascript: {
                            kind: "command",
                            command: [
                                process.execPath,
                                "-e",
                                "process.stdin.resume();process.stdin.on('end',()=>process.exit(2))",
                            ],
                        },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic formatter failure" }),
        );
        try {
            const warning = "[pi-glowup] javascript display formatter exited with status 2";
            const frame = await pi.waitForFrame(
                (candidate) =>
                    candidate.text.includes("STREAM_COMPLETE") &&
                    candidate.text.includes(warning) &&
                    candidate.text.includes("DIAGNOSTIC_DRAFT"),
                PTY_TIMEOUT_MS,
            );
            expect(pi.unframedOutput()).not.toContain(warning);
            const drafts = frame.rows.filter((row) => row.text.includes("DIAGNOSTIC_DRAFT"));
            expect(drafts.map((row) => row.text.trim())).toEqual(["DIAGNOSTIC_DRAFT"]);
            expect(
                frame.rows.some(
                    (row) => row.text.includes(warning) && !row.text.includes("DIAGNOSTIC_DRAFT"),
                ),
            ).toBe(true);

            expectTerminalInvariants(frame, [resolve("test/pty/fixtures/offline-provider.ts")]);
            expect(
                pi
                    .frames()
                    .some((candidate) =>
                        candidate.rows.some(
                            (row) =>
                                row.text.includes(warning) && row.text.includes("DIAGNOSTIC_DRAFT"),
                        ),
                    ),
            ).toBe(false);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("formatter-diagnostic-input", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("keeps original Node source while running and decorates after completion", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        javascript: { kind: "javascript", command: [oxfmtExecutable] },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic formatted node" }),
        );
        try {
            const running = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("NODE_BEGIN") &&
                    !frame.rows.some((row) => row.text.trim() === "NODE_DONE"),
                PTY_TIMEOUT_MS,
            );

            expect(running.text).toMatch(/^\$ node --input-type=module -e\b/mu);
            expect(running.text).not.toContain("STREAM_COMPLETE");
            expect(running.text).toContain('console.log("NODE_BEGIN");');
            expect(running.rows.some((row) => row.text.startsWith("  await new Promise"))).toBe(
                false,
            );
            const completed = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.rows.some((row) => row.text.startsWith("  await new Promise")),
                PTY_TIMEOUT_MS,
            );
            expectTerminalInvariants(completed, [resolve("test/pty/fixtures/offline-provider.ts")]);
            expectTerminalInvariants(running, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("running-node-formatter-preview", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("formats a completed short Node call after a delayed formatter finishes", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        javascript: {
                            kind: "command",
                            command: [
                                process.execPath,
                                "-e",
                                "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(s.replace('; ', ';\\n')), 350))",
                            ],
                        },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic fast node" }),
        );
        try {
            const formatted = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.rows.some((row) => row.text.startsWith("  const value")) &&
                    frame.rows.some((row) => row.text.startsWith("  console.log(value)")),
                PTY_TIMEOUT_MS,
            );

            expect(formatted.text).toMatch(/^\$ node -e\b/mu);
            expect(formatted.text).toContain("FAST_NODE_SOURCE");
            expectTerminalInvariants(formatted, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("fast-node-formatter-preview", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("redraws a completed standalone script when language formatting finishes", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        writeFileSync(
            getGlowupGlobalConfigPath(fixture.agentDir),
            JSON.stringify({
                scriptPreview: {
                    formatters: {
                        python: {
                            kind: "command",
                            command: [
                                process.execPath,
                                "-e",
                                "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s.replace('; ', '\\n')))",
                            ],
                        },
                    },
                },
            }),
        );
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic formatted python" }),
        );
        try {
            const formatted = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.rows.some((row) => row.text.startsWith("  import os")) &&
                    frame.rows.some((row) => row.text.startsWith("  print(os.getcwd())")),
                PTY_TIMEOUT_MS,
            );

            expect(formatted.text).toMatch(/^\$ python -c\b/mu);
            expect(formatted.text).not.toContain("one Bash execution");
            expect(formatted.text).not.toContain("import os; print(os.getcwd())");
            expectTerminalInvariants(formatted, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("standalone-script-formatter-redraw", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it(
        "renders uv Python argv as Python and restores silent imports when expanded",
        async () => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            const pi = new PiPtyProcess(
                launchOptions(fixture, {
                    rows: 70,
                    initialPrompt: "run the deterministic uv python args",
                }),
            );
            try {
                const collapsed = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes("STREAM_COMPLETE") &&
                        frame.text.includes(UV_PYTHON_LAUNCHER) &&
                        frame.rows.some((row) => row.text.includes('"argv"')) &&
                        frame.rows.some((row) => row.text.includes('"median_ms"')),
                    PTY_TIMEOUT_MS,
                );
                expect(collapsed.text).not.toContain("import json");
                expect(collapsed.text).not.toContain("import/setup lines omitted");
                expect(collapsed.text).toMatch(/… \+6 lines/u);
                expect(collapsed.text).not.toContain("ctrl+o");
                const argvIndex = collapsed.rows.findIndex((row) => row.text.includes('"argv"'));
                const outputMarkerIndex = collapsed.rows.findIndex(
                    (row, index) => index > argvIndex && row.text.includes("… +8 lines"),
                );
                const medianIndex = collapsed.rows.findIndex((row) =>
                    row.text.includes('"median_ms"'),
                );
                expect(argvIndex).toBeGreaterThanOrEqual(0);
                expect(outputMarkerIndex).toBeGreaterThan(argvIndex);
                expect(medianIndex).toBeGreaterThan(outputMarkerIndex);
                expectTerminalInvariants(collapsed, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);

                const nextSequence = pi.frames().length;
                pi.sendKey(CTRL_O);
                const expanded = await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes(UV_PYTHON_LAUNCHER) &&
                        frame.text.includes("import json") &&
                        frame.text.includes("from collections import Counter"),
                    PTY_TIMEOUT_MS,
                    nextSequence,
                );

                expectTerminalInvariants(expanded, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts("uv-python-args", cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        process.env.CI !== undefined ? 60_000 : 45_000,
    );

    it("keeps an inline Python pipeline as one Bash call", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        const pi = new PiPtyProcess(
            launchOptions(fixture, {
                initialPrompt: "run the deterministic inline python pipeline",
            }),
        );
        try {
            const completed = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.text.includes("$ printf '%s\\n' '8 read'") &&
                    frame.text.includes("python3 -c 'import sys") &&
                    frame.text.includes("0013 patch"),
                PTY_TIMEOUT_MS,
            );

            expect(completed.text).toContain("| sort -nr | head -n 3");
            expect(completed.text).not.toContain("• Python");
            expectTerminalInvariants(completed, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("inline-python-pipeline", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it("reclassifies a speculative Python partial as completed Bash", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic reclassified bash" }),
        );
        try {
            const completed = await pi.waitForFrame(
                (frame) =>
                    frame.text.includes("STREAM_COMPLETE") &&
                    frame.text.includes("FINAL_BASH_RENDER"),
                PTY_TIMEOUT_MS,
            );

            expect(completed.text).toContain("$ printf 'FINAL_BASH_PREFIX\\n' || true");
            expect(completed.text).toContain("node --input-type=module");
            expect(completed.text).not.toContain("• Python");
            expect(completed.text).not.toContain("SPECULATIVE_PYTHON");
            expectTerminalInvariants(completed, [resolve("test/pty/fixtures/offline-provider.ts")]);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("reclassified-bash", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);

    it.each(["regular", "fullscreen"] as const)(
        "retains large embedded syntax in every compound Bash streaming frame (%s)",
        async (tuiMode) => {
            const fixture = createFixtureWorkspace();
            fixtures.push(fixture);
            writeFileSync(
                getGlowupGlobalConfigPath(fixture.agentDir),
                JSON.stringify({
                    streaming: { code: "statement", prose: "token" },
                }),
            );
            const pi = new PiPtyProcess({
                ...launchOptions(fixture, {
                    initialPrompt: "run the deterministic stable compound bash",
                    tuiMode,
                    columns: 120,
                    rows: 40,
                }),
                captureColors: true,
            });
            const marker = 'console.log("STABLE_COMPOUND_ANCHOR");';
            const colors = (frame: PtyScreenFrame) => {
                const row = frame.rows.find((item) => item.text.includes(marker));
                const start = row?.text.indexOf(marker);
                if (row === undefined || start === undefined) return undefined;
                return row.foregrounds?.slice(start, start + marker.length);
            };
            try {
                const initial = await pi.waitForFrame(
                    (frame) => new Set(colors(frame)).size > 2,
                    PTY_TIMEOUT_MS,
                );
                const initialColors = colors(initial);
                const omission = /… \+(\d+) lines/u.exec(initial.text)?.[1];
                if (omission === undefined) throw new Error("Expected bounded compound preview");

                writeFileSync(join(fixture.cwd, "release-compound-0"), "");
                await pi.waitForFrame(
                    (frame) =>
                        frame.text.includes(`+${Number(omission) + 1} lines`) &&
                        new Set(colors(frame)).size > 2,
                    PTY_TIMEOUT_MS,
                    initial.sequence + 1,
                );
                writeFileSync(join(fixture.cwd, "release-compound-1"), "");
                const completed = await pi.waitForText("STREAM_COMPLETE", PTY_TIMEOUT_MS);
                let checked = 0;
                for (const frame of pi.frames()) {
                    if (frame.sequence < initial.sequence || frame.sequence > completed.sequence)
                        continue;

                    const current = colors(frame);
                    if (current === undefined)
                        throw new Error(`Embedded source disappeared in frame ${frame.sequence}`);

                    expect(current, `syntax colors in frame ${frame.sequence}`).toEqual(
                        initialColors,
                    );
                    checked++;
                }

                expect(checked).toBeGreaterThan(3);
                expectTerminalInvariants(completed, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                ]);
            } catch (cause: unknown) {
                await pi.writeFailureArtifacts(`compound-syntax-${tuiMode}`, cause);
                throw cause;
            } finally {
                await pi.stop();
            }
        },
        60_000,
    );

    it("captures every deterministic streaming apply_patch lifecycle without stale or duplicate rows", async () => {
        const fixture = createFixtureWorkspace();
        fixtures.push(fixture);
        const pi = new PiPtyProcess(
            launchOptions(fixture, { initialPrompt: "run the deterministic patch stream" }),
        );
        try {
            const completed = await pi.waitForText("STREAM_COMPLETE", PTY_TIMEOUT_MS);
            const frames = pi.frames();
            const firstLifecycle = frames.findIndex((frame) => lifecycleState(frame) !== undefined);
            expect(firstLifecycle).toBeGreaterThanOrEqual(0);
            const lifecycleFrames = frames.slice(firstLifecycle);
            const states = compressedLifecycle(lifecycleFrames);
            expect(states).toEqual(["header", "obsolete", "shrunk", "rewritten", "completed"]);

            const rewrittenIndex = lifecycleFrames.findIndex(
                (frame) => lifecycleState(frame) === "rewritten",
            );
            expect(rewrittenIndex).toBeGreaterThanOrEqual(0);

            for (const frame of lifecycleFrames.slice(rewrittenIndex)) {
                expect(frame.text).not.toContain("src/obsolete.ts");
                expect(frame.text).not.toContain("OBSOLETE_STREAM_MARKER");
                expect(frame.text).not.toContain("staleTailTwo");
            }

            for (const frame of lifecycleFrames) {
                expectTerminalInvariants(frame, [
                    resolve("test/pty/fixtures/offline-provider.ts"),
                    resolve("artifacts/pty"),
                ]);
            }

            expect(countMatches(completed.text, /Patched src\/current\.ts/gu)).toBe(1);
            expect(completed.text).toContain("CURRENT_STREAM_MARKER");
            expect(completed.text).toContain("🧪");
            expect(completed.text).not.toContain("Done!");
            expect(trailingBlankRowsBefore(completed, "STREAM_COMPLETE")).toBeLessThanOrEqual(1);
        } catch (cause: unknown) {
            await pi.writeFailureArtifacts("streaming-apply-patch", cause);
            throw cause;
        } finally {
            await pi.stop();
        }
    }, 45_000);
});
