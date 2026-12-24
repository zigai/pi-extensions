import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { CONFIG_DIR_NAME, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { openArgumentForm } from "../src/form.ts";
import {
    DEFAULT_PI_TYPED_COMMANDS_CONFIG_JSON,
    piTypedCommandsConfigJsonSchema,
} from "../src/pi/config-schema.ts";
import { renderInlineHelper } from "../src/pi/helper.ts";
import { resolvePiTypedCommandsAppearance } from "../src/pi/presentation-config.ts";
import {
    getPiTypedCommandsGlobalConfigPath,
    getPiTypedCommandsGlobalConfigSchemaPath,
    resolvePiTypedCommandsConfigSnapshot,
} from "../src/pi/settings.ts";
import { getPiTypedCommandRegistry } from "../src/pi/registry.ts";
import { resolveTypedCommandSessionOptions } from "../src/pi/session-state.ts";
import { typedSkillCommandFromMetadata } from "../src/skills.ts";
import { formatDetailedHelp } from "../src/usage.ts";
import { installTypedCommandUx, registerTypedCommand } from "../src/index.ts";
import type { FlatArgumentDefinitions, ParsedCommandArguments } from "../src/types.ts";
import type { RegisteredTypedCommand } from "../src/pi/command-types.ts";
import {
    createTestExtensionApi,
    createTestExtensionCommandContext,
    createTestExtensionContext,
    createTestKeybindings,
    createTestTheme,
    createTestTui,
    requireFocusableComponent,
    requireTestWidgetFactory,
    type TestExtensionEventHandler,
    type TestWidgetFactory,
} from "./pi-test-adapter.ts";

const formSymbols = {
    selectedCheckbox: "■",
    unselectedCheckbox: "□",
    selectedRadio: "●",
    unselectedRadio: "○",
};

const identityTheme = createTestTheme();
const tui = createTestTui();
const keybindings = createTestKeybindings();

function resolveAppearance(cwd: string = process.cwd(), projectTrusted = true) {
    return resolvePiTypedCommandsConfigSnapshot({ cwd, projectTrusted }).settings.appearance;
}

function withAgentDirSync<T>(agentDir: string, run: () => T): T {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
        return run();
    } finally {
        if (previousAgentDir === undefined) {
            delete process.env.PI_CODING_AGENT_DIR;
        } else {
            process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        }
    }
}

async function withAgentDir<T>(agentDir: string, run: () => Promise<T>): Promise<T> {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
        return await run();
    } finally {
        if (previousAgentDir === undefined) {
            delete process.env.PI_CODING_AGENT_DIR;
        } else {
            process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        }
    }
}

function writeGlobalConfig(agentDir: string, config: unknown): void {
    const configDir = join(agentDir, "pi-typed-args");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify(config));
}

function writeProjectConfig(cwd: string, config: unknown): void {
    const configDir = join(cwd, CONFIG_DIR_NAME, "pi-typed-args");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify(config));
}

function firstHandler(
    handlers: Map<string, TestExtensionEventHandler[]>,
    name: string,
): TestExtensionEventHandler {
    const handler = handlers.get(name)?.[0];
    if (handler === undefined) {
        throw new Error(`missing ${name} handler`);
    }

    return handler;
}

function helperCommand(): RegisteredTypedCommand {
    return {
        name: "appearance-helper",
        description: "Appearance helper",
        args: {
            count: { type: "number", integer: true, position: 0, default: 1 },
            path: { type: "string", required: true },
            panes: { type: "boolean" },
        },
        formSymbols,
    };
}

function choiceHelperCommand(): RegisteredTypedCommand {
    return {
        name: "choice-helper",
        description: "Choice helper",
        args: {
            count: { type: "number", integer: true, position: 0, default: 1 },
            layout: {
                type: "enum",
                values: ["separate", "current-tab", "new-tab"],
            },
            panes: { type: "boolean" },
        },
        formSymbols,
    };
}

describe("global presentation config", () => {
    it("uses contextual headings across helpers, help and forms without losing custom tokens", async () => {
        const appearance = resolvePiTypedCommandsAppearance({
            style: "contextual",
            inlineHelp: { format: { tokenPrefix: "<", tokenSuffix: ">" } },
        });
        const command = helperCommand();
        const lines = renderInlineHelper(
            { command, rawArgs: "", trailingBody: "" },
            80,
            identityTheme,
            {},
            appearance.inlineHelp,
        );
        assert.match(lines.join("\n"), /Arguments.*\/appearance-helper/);
        assert.match(lines.join("\n"), /Appearance helper/);
        assert.match(lines.join("\n"), /<--path/);
        assert.match(
            formatDetailedHelp(command, appearance.detailedHelp),
            /Help.*\/appearance-helper/,
        );
        let form: readonly string[] = [];
        const ctx = createTestExtensionCommandContext({
            ui: {
                custom: async (factory) => {
                    const component = await factory(tui, identityTheme, keybindings, () => {});
                    form = component.render(80);
                    return undefined;
                },
            },
        });
        await openArgumentForm(
            command,
            { values: { count: 1 }, provided: new Set(), issues: [], mode: "run" },
            "all",
            ctx,
            { appearance },
        );
        assert.match(form.join("\n"), /Arguments.*appearance-helper/);
        assert.match(form.join("\n"), /path/);
    });

    it("scaffolds missing global config and schema files", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));

        withAgentDirSync(agentDir, () => {
            const appearance = resolveAppearance();
            const scaffoldedConfig: unknown = JSON.parse(
                readFileSync(getPiTypedCommandsGlobalConfigPath(agentDir), "utf8"),
            );
            const scaffoldedSchema: unknown = JSON.parse(
                readFileSync(getPiTypedCommandsGlobalConfigSchemaPath(agentDir), "utf8"),
            );

            assert.equal(appearance.inlineHelp.order, "active-required-available");
            assert.deepEqual(scaffoldedConfig, DEFAULT_PI_TYPED_COMMANDS_CONFIG_JSON);
            assert.deepEqual(scaffoldedSchema, piTypedCommandsConfigJsonSchema());
        });
    });

    it("does not overwrite malformed existing global config", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const configPath = getPiTypedCommandsGlobalConfigPath(agentDir);
        mkdirSync(join(configPath, ".."), { recursive: true });
        writeFileSync(configPath, "{not json");

        withAgentDirSync(agentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: process.cwd(),
                projectTrusted: true,
            });

            assert.equal(
                snapshot.settings.appearance.inlineHelp.order,
                "active-required-available",
            );
            assert.equal(snapshot.global.status, "malformed");
            assert.deepEqual(
                snapshot.diagnostics.map((diagnostic) => diagnostic.code),
                ["config.json.malformed"],
            );
            assert.ok(
                snapshot.diagnostics.every(
                    (diagnostic) => !diagnostic.message.includes("not json"),
                ),
            );
            assert.equal(readFileSync(configPath, "utf8"), "{not json");
        });
    });

    it("classifies schema-invalid global config instead of treating it as absent", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        writeGlobalConfig(agentDir, { helperPlacement: "besideEditor" });

        withAgentDirSync(agentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: process.cwd(),
                projectTrusted: true,
            });

            assert.equal(snapshot.global.status, "schema-invalid");
            assert.equal(snapshot.settings.helperPlacement, "aboveEditor");
            assert.deepEqual(snapshot.diagnostics, [
                {
                    code: "config.schema.invalid",
                    operation: "validate",
                    fileRole: "global-config",
                    message: "pi-typed-args configuration validate failed for global-config",
                },
            ]);
        });
    });

    it.skipIf(process.platform === "win32")(
        "classifies permission failures with only safe file-role and error-code context",
        () => {
            const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
            const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-project-"));
            const projectConfigPath = join(
                projectDir,
                CONFIG_DIR_NAME,
                "pi-typed-args",
                "config.json",
            );
            writeProjectConfig(projectDir, { appearance: { secretValue: "do-not-report" } });
            chmodSync(projectConfigPath, 0o000);

            try {
                withAgentDirSync(agentDir, () => {
                    const snapshot = resolvePiTypedCommandsConfigSnapshot({
                        cwd: projectDir,
                        projectTrusted: true,
                    });

                    assert.equal(snapshot.project.status, "read-failed");
                    assert.deepEqual(snapshot.diagnostics, [
                        {
                            code: "config.read.failed",
                            operation: "read",
                            fileRole: "project-config",
                            errorCode: "EACCES",
                            message:
                                "pi-typed-args configuration read failed for project-config (EACCES)",
                        },
                    ]);
                    assert.doesNotMatch(JSON.stringify(snapshot.diagnostics), /do-not-report/);
                    assert.doesNotMatch(
                        JSON.stringify(snapshot.diagnostics),
                        new RegExp(projectDir),
                    );
                });
            } finally {
                chmodSync(projectConfigPath, 0o600);
            }
        },
    );

    it("preserves scaffold write failures as structured outcomes", () => {
        const parent = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const blockedAgentDir = join(parent, "not-a-directory");
        writeFileSync(blockedAgentDir, "blocker");

        withAgentDirSync(blockedAgentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: process.cwd(),
                projectTrusted: true,
            });

            assert.ok(snapshot.fileOutcomes.every((outcome) => outcome.status === "write-failed"));
            assert.ok(
                snapshot.diagnostics.some(
                    (diagnostic) =>
                        diagnostic.code === "config.write.failed" &&
                        diagnostic.fileRole === "global-config" &&
                        diagnostic.errorCode === "ENOTDIR",
                ),
            );
            assert.ok(
                snapshot.diagnostics.every(
                    (diagnostic) => !diagnostic.message.includes(blockedAgentDir),
                ),
            );
        });
    });

    it("ignores prototype-like unknown project keys instead of inheriting settings", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-prototype-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-prototype-project-"));
        writeGlobalConfig(agentDir, {});
        const prototypeConfig: unknown = JSON.parse(
            '{"__proto__":{"helperPlacement":"belowEditor"}}',
        );
        writeProjectConfig(projectDir, prototypeConfig);

        withAgentDirSync(agentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: projectDir,
                projectTrusted: true,
            });

            assert.equal(snapshot.project.status, "loaded");
            assert.equal(snapshot.settings.helperPlacement, "aboveEditor");
            assert.equal(Object.getPrototypeOf(snapshot.settings.appearance), Object.prototype);
        });
    });

    it("does not read config from an untrusted project", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-project-"));
        writeGlobalConfig(agentDir, {
            appearance: { form: { symbols: { focusedField: "G" } } },
        });

        writeProjectConfig(projectDir, {
            appearance: { form: { symbols: { focusedField: "P" } } },
        });

        withAgentDirSync(agentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: projectDir,
                projectTrusted: false,
            });

            assert.equal(snapshot.project.status, "skipped-untrusted");
            assert.equal(snapshot.settings.appearance.form.symbols.focusedField, "G");
            assert.deepEqual(snapshot.diagnostics, []);
        });
    });

    it("does not create config for an absent trusted project source", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-project-"));
        const projectConfigDir = join(projectDir, CONFIG_DIR_NAME, "pi-typed-args");

        withAgentDirSync(agentDir, () => {
            const snapshot = resolvePiTypedCommandsConfigSnapshot({
                cwd: projectDir,
                projectTrusted: true,
            });

            assert.equal(snapshot.project.status, "absent");
            assert.equal(existsSync(projectConfigDir), false);
        });
    });

    it("surfaces invalid config diagnostics when the Pi UX session starts", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const configPath = getPiTypedCommandsGlobalConfigPath(agentDir);
        mkdirSync(join(configPath, ".."), { recursive: true });
        writeFileSync(configPath, "{private malformed config");
        const handlers = new Map<string, TestExtensionEventHandler[]>();
        const notifications: Array<{ message: string; level: string | undefined }> = [];
        const pi = createTestExtensionApi({
            on(name, handler) {
                const current = handlers.get(name) ?? [];
                handlers.set(name, [...current, handler]);
            },
            getCommands() {
                return [];
            },
        });
        const ctx = createTestExtensionContext({
            cwd: process.cwd(),
            hasUI: true,
            ui: {
                getEditorText() {
                    return "";
                },
                setWidget() {},
                onTerminalInput() {
                    return () => {};
                },
                addAutocompleteProvider() {},
                notify(message: string, level?: string) {
                    notifications.push({ message, level });
                },
            },
        });

        try {
            await withAgentDir(agentDir, async () => {
                installTypedCommandUx(pi);
                await firstHandler(handlers, "session_start")({}, ctx);
            });

            assert.deepEqual(notifications, [
                {
                    message: "pi-typed-args configuration parse failed for global-config",
                    level: "warning",
                },
            ]);
            assert.doesNotMatch(JSON.stringify(notifications), /private malformed config/);
        } finally {
            await firstHandler(handlers, "session_shutdown")({}, ctx);
        }
    });

    it("refreshes stale global schema without rewriting user config", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const configPath = getPiTypedCommandsGlobalConfigPath(agentDir);
        const schemaPath = getPiTypedCommandsGlobalConfigSchemaPath(agentDir);
        mkdirSync(join(configPath, ".."), { recursive: true });
        writeFileSync(configPath, "{not json");
        writeFileSync(schemaPath, "{}\n");

        withAgentDirSync(agentDir, () => {
            const appearance = resolveAppearance();
            const refreshedSchema: unknown = JSON.parse(readFileSync(schemaPath, "utf8"));
            assert.equal(appearance.inlineHelp.order, "active-required-available");
            assert.equal(readFileSync(configPath, "utf8"), "{not json");
            assert.deepEqual(refreshedSchema, piTypedCommandsConfigJsonSchema());
        });
    });

    it("classifies invalid bounded appearance values instead of normalizing them", () => {
        const invalidLayouts = [{ leftPadding: 1.5 }, { minValueWidth: 80, maxValueWidth: 20 }];
        for (const layout of invalidLayouts) {
            const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-invalid-layout-agent-"));
            writeGlobalConfig(agentDir, {
                appearance: {
                    form: { layout },
                },
            });

            withAgentDirSync(agentDir, () => {
                const snapshot = resolvePiTypedCommandsConfigSnapshot({
                    cwd: process.cwd(),
                    projectTrusted: false,
                });

                assert.equal(snapshot.global.status, "schema-invalid");
                assert.deepEqual(
                    snapshot.diagnostics.map((diagnostic) => diagnostic.code),
                    ["config.schema.invalid"],
                );
                assert.deepEqual(
                    snapshot.settings.appearance.form.layout,
                    DEFAULT_PI_TYPED_COMMANDS_CONFIG_JSON.appearance.form.layout,
                );
            });
        }
    });

    it("reuses one resolved configuration snapshot for a command context", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-session-snapshot-agent-"));
        writeGlobalConfig(agentDir, { helperPlacement: "belowEditor" });

        withAgentDirSync(agentDir, () => {
            const ctx = createTestExtensionContext({ isProjectTrusted: () => false });
            const first = resolveTypedCommandSessionOptions(ctx);
            writeGlobalConfig(agentDir, { helperPlacement: "aboveEditor" });
            const second = resolveTypedCommandSessionOptions(ctx);
            assert.equal(first, second);
            assert.equal(second.helperPlacement, "belowEditor");
        });
    });

    it("uses project config as an appearance override", () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-appearance-project-"));
        writeGlobalConfig(agentDir, {
            appearance: {
                form: { symbols: { focusedField: "G", selectedCheckbox: "X" } },
            },
        });

        writeProjectConfig(projectDir, {
            appearance: { form: { symbols: { focusedField: "P" } } },
        });

        withAgentDirSync(agentDir, () => {
            const appearance = resolveAppearance(projectDir);
            assert.equal(appearance.form.symbols.focusedField, "P");
            assert.equal(appearance.form.symbols.selectedCheckbox, "X");
        });
    });

    it("keeps default inline helper output unchanged", () => {
        const command = helperCommand();
        const [line] = renderInlineHelper(
            { command, rawArgs: "1 --panes", trailingBody: "" },
            200,
            identityTheme,
        );

        assert.equal(
            line,
            " ".repeat("/appearance-helper".length + 2) + "[count=1] [--panes]  [--path <path>]",
        );
    });

    it.each([
        {
            source: "provided",
            rawArgs: "a",
            args: {
                token: { type: "string", position: 0, sensitive: true },
            } satisfies FlatArgumentDefinitions,
        },
        {
            source: "default",
            rawArgs: "",
            args: {
                token: { type: "string", position: 0, sensitive: true, default: "a" },
            } satisfies FlatArgumentDefinitions,
        },
    ])(
        "redacts $source sensitive positional values in compact inline help",
        ({ rawArgs, args }) => {
            const command: RegisteredTypedCommand = {
                name: "secure",
                description: "Sensitive argument",
                args,
                formSymbols,
            };

            const lines = renderInlineHelper(
                { command, rawArgs, trailingBody: "" },
                200,
                identityTheme,
            );

            assert.deepEqual(
                lines.map((line) => line.trim()),
                ["[token=<redacted>]"],
            );
        },
    );

    it("hides inline help for commands that opt out", () => {
        const command: RegisteredTypedCommand = {
            ...helperCommand(),
            inlineHelp: "hidden",
        };

        const lines = renderInlineHelper(
            { command, rawArgs: "1 --panes", trailingBody: "" },
            200,
            identityTheme,
        );

        assert.deepEqual(lines, []);
    });

    it("shows fixed choices on a contextual row by default", () => {
        const command = choiceHelperCommand();
        const lines = renderInlineHelper(
            { command, rawArgs: "6 --layout=", trailingBody: "" },
            200,
            identityTheme,
        );

        assert.deepEqual(lines, [
            " ".repeat("/choice-helper".length + 2) + "[count=6] [--layout=<value>]  [--panes]",
            " ".repeat("/choice-helper".length + 2) + "layout: separate  current-tab  new-tab",
        ]);
    });

    it("wraps contextual fixed choices without hiding valid values", () => {
        const command = choiceHelperCommand();
        const lines = renderInlineHelper(
            { command, rawArgs: "6 --layout=", trailingBody: "" },
            38,
            identityTheme,
        );

        assert.ok(
            lines.some((line) => line.includes("separate")),
            JSON.stringify(lines),
        );
        assert.ok(
            lines.some((line) => line.includes("current-tab")),
            JSON.stringify(lines),
        );
        assert.ok(
            lines.some((line) => line.includes("new-tab")),
            JSON.stringify(lines),
        );
    });

    it("supports fixed choices inside the active token", () => {
        const command = choiceHelperCommand();
        const appearance = resolvePiTypedCommandsAppearance({
            inlineHelp: { choiceDisplay: "inline" },
        }).inlineHelp;
        const lines = renderInlineHelper(
            { command, rawArgs: "6 --layout=", trailingBody: "" },
            200,
            identityTheme,
            {},
            appearance,
        );

        assert.deepEqual(lines, [
            " ".repeat("/choice-helper".length + 2) +
                "[count=6] [--layout=<separate|current-tab|new-tab>]  [--panes]",
        ]);
    });

    it("defers invalid-choice errors until the value is committed or submitted", () => {
        const command = choiceHelperCommand();
        const editingLines = renderInlineHelper(
            { command, rawArgs: "6 --layout=wrong", trailingBody: "" },
            200,
            identityTheme,
        );
        const committedLines = renderInlineHelper(
            { command, rawArgs: "6 --layout=wrong ", trailingBody: "" },
            200,
            identityTheme,
        );
        const submittedLines = renderInlineHelper(
            { command, rawArgs: "6 --layout=wrong", trailingBody: "" },
            200,
            identityTheme,
            { submittedInvalidEditorText: "/choice-helper 6 --layout=wrong" },
        );

        assert.ok(editingLines.some((line) => line.includes("layout: separate")));
        assert.ok(!editingLines.some((line) => line.includes("must be one of")));
        assert.ok(committedLines.some((line) => line.includes("must be one of")));
        assert.ok(submittedLines.some((line) => line.includes("must be one of")));
    });

    it("renders type-rich inline helper tokens and custom ordering", () => {
        const command = helperCommand();
        const appearance = resolvePiTypedCommandsAppearance({
            inlineHelp: {
                order: "available-required-active",
                metadata: { types: true },
            },
        }).inlineHelp;

        const [line] = renderInlineHelper(
            { command, rawArgs: "", trailingBody: "" },
            200,
            identityTheme,
            {},
            appearance,
        );
        const renderedLine = line ?? "";

        const availableIndex = renderedLine.indexOf("[--panes:boolean]");
        const requiredIndex = renderedLine.indexOf("[--path:string <path>]");
        const activeIndex = renderedLine.indexOf("[count:int=1]");
        assert.ok(availableIndex >= 0, renderedLine);
        assert.ok(requiredIndex > availableIndex, renderedLine);
        assert.ok(activeIndex > requiredIndex, renderedLine);
    });

    it("honors configured inline helper value separator in compact tokens", () => {
        const command = helperCommand();
        const appearance = resolvePiTypedCommandsAppearance({
            inlineHelp: {
                format: { valueSeparator: " -> " },
            },
        }).inlineHelp;

        const [line] = renderInlineHelper(
            { command, rawArgs: "--path src", trailingBody: "" },
            200,
            identityTheme,
            {},
            appearance,
        );

        assert.equal(
            line,
            " ".repeat("/appearance-helper".length + 2) + "[count -> 1] [--path -> src]  [--panes]",
        );
    });

    it("applies configured inline helper colour roles", () => {
        const command = helperCommand();
        const appearance = resolvePiTypedCommandsAppearance({
            inlineHelp: {
                colors: {
                    active: "success",
                    required: "error",
                    available: "borderMuted",
                    type: "syntaxType",
                    issue: "warning",
                },
                metadata: { types: true },
            },
        }).inlineHelp;
        const calls: Array<{ color: string; text: string }> = [];
        const theme = {
            fg(color: string, text: string) {
                calls.push({ color, text });
                return text;
            },
        };

        renderInlineHelper(
            { command, rawArgs: "bad", trailingBody: "" },
            200,
            theme,
            { submittedInvalidEditorText: "/appearance-helper bad" },
            appearance,
        );

        assert.ok(calls.some((call) => call.color === "success" && call.text.includes("count")));
        assert.ok(calls.some((call) => call.color === "error" && call.text.includes("--path")));
        assert.ok(
            calls.some((call) => call.color === "borderMuted" && call.text.includes("--panes")),
        );
        assert.ok(calls.some((call) => call.color === "syntaxType" && call.text === ":int"));
        assert.ok(calls.some((call) => call.color === "warning" && call.text.includes("expects")));
    });

    it("applies global form marker, symbols, layout, description, and footer modes", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-form-appearance-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-form-appearance-project-"));
        writeGlobalConfig(agentDir, {
            appearance: {
                form: {
                    colors: {
                        title: "success",
                        focusedLabel: "toolTitle",
                        focusedValue: "syntaxString",
                    },
                    symbols: {
                        focusedField: "»",
                        selectedCheckbox: "☑",
                        unselectedCheckbox: "☐",
                    },
                    layout: {
                        leftPadding: 3,
                        fieldGap: 3,
                        descriptions: "hidden",
                        instructions: "hidden",
                    },
                },
            },
        });
        const definitions = {
            enabled: {
                type: "boolean",
                default: true,
                title: "Enabled",
                description: "turn it on",
            },
        } satisfies FlatArgumentDefinitions;
        const command: RegisteredTypedCommand<typeof definitions> = {
            name: "form-appearance",
            description: "Form appearance",
            args: definitions,
            formSymbols,
        };
        const parsed: ParsedCommandArguments = {
            values: { enabled: true },
            provided: new Set(),
            issues: [],
            mode: "run",
        };
        let renderedLines: readonly string[] = [];
        const colorCalls: Array<{ color: string; text: string }> = [];
        const recordingTheme = createTestTheme({
            fg(color: string, text: string) {
                colorCalls.push({ color, text });
                return text;
            },
        });
        const ctx = createTestExtensionCommandContext({
            cwd: projectDir,
            mode: "tui",
            ui: {
                notify() {},
                custom: async (factory) => {
                    const component = requireFocusableComponent(
                        await factory(tui, recordingTheme, keybindings, () => {}),
                    );
                    component.focused = true;
                    renderedLines = component.render(80);
                    return undefined;
                },
            },
        });

        await withAgentDir(agentDir, async () =>
            openArgumentForm(command, parsed, "all", ctx, {
                appearance: resolveAppearance(projectDir),
            }),
        );

        assert.ok(
            renderedLines.some((line) => line.startsWith("   » Enabled")),
            JSON.stringify(renderedLines),
        );
        assert.ok(
            renderedLines.some((line) => line.includes("☑")),
            JSON.stringify(renderedLines),
        );
        assert.ok(
            !renderedLines.some((line) => line.includes("turn it on")),
            JSON.stringify(renderedLines),
        );
        assert.ok(
            !renderedLines.some((line) => line.includes("esc cancel")),
            JSON.stringify(renderedLines),
        );
        assert.ok(
            colorCalls.some(
                (call) => call.color === "success" && call.text.includes("form-appearance"),
            ),
        );
        assert.ok(
            colorCalls.some((call) => call.color === "toolTitle" && call.text.includes("Enabled")),
        );
        assert.ok(
            colorCalls.some((call) => call.color === "syntaxString" && call.text.includes("☑")),
        );
    });

    it("uses global appearance for typed skill inline help", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-skill-appearance-agent-"));
        writeGlobalConfig(agentDir, {
            appearance: {
                inlineHelp: {
                    format: { tokenPrefix: "<", tokenSuffix: ">" },
                },
            },
        });
        const command = typedSkillCommandFromMetadata({
            name: "appearance-demo",
            description: "Appearance demo",
            filePath: join(process.cwd(), "SKILL.md"),
            baseDir: process.cwd(),
            args: { path: { type: "string", required: true } },
            body: "Use {args.path}.",
        });

        const handlers = new Map<string, TestExtensionEventHandler[]>();
        let widgetFactory: TestWidgetFactory | undefined;
        const pi = createTestExtensionApi({
            on(name, handler) {
                const current = handlers.get(name) ?? [];
                handlers.set(name, [...current, handler]);
            },
            getCommands() {
                return [];
            },
        });
        const ctx = createTestExtensionContext({
            cwd: process.cwd(),
            hasUI: true,
            mode: "tui",
            ui: {
                getEditorText() {
                    return "/skill:appearance-demo";
                },
                setWidget(_key, value) {
                    if (value === undefined) {
                        widgetFactory = undefined;
                    } else {
                        widgetFactory = requireTestWidgetFactory(value);
                    }
                },
                onTerminalInput() {
                    return () => {};
                },
                addAutocompleteProvider() {},
                notify() {},
            },
        });

        try {
            await withAgentDir(agentDir, async () => {
                installTypedCommandUx(pi);
                await firstHandler(handlers, "session_start")({}, ctx);
                getPiTypedCommandRegistry().register(command);
            });

            if (widgetFactory === undefined) {
                assert.fail("expected helper widget to be installed");
            }

            const widget = widgetFactory(tui, identityTheme);
            const [line] = widget.render(200);
            assert.match(line ?? "", /<--path <path>>/);
        } finally {
            await firstHandler(handlers, "session_shutdown")({}, ctx);
            getPiTypedCommandRegistry().unregister(command);
        }
    });

    it("uses global detailed help settings through registered command help", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-typed-help-appearance-agent-"));
        const projectDir = mkdtempSync(join(tmpdir(), "pi-typed-help-appearance-project-"));
        writeGlobalConfig(agentDir, {
            appearance: {
                detailedHelp: {
                    order: "required-first",
                },
            },
        });

        let registeredHandler:
            | ((rawArgs: string, ctx: ExtensionCommandContext) => Promise<void>)
            | undefined;
        const pi = createTestExtensionApi({
            registerCommand(_name, options) {
                registeredHandler = options.handler;
            },
        });
        const notifications: Array<{ message: string; level: string | undefined }> = [];
        const ctx = createTestExtensionCommandContext({
            cwd: projectDir,
            hasUI: true,
            mode: "tui",
            ui: {
                notify(message: string, level?: string) {
                    notifications.push({ message, level });
                },
            },
        });

        const handle = registerTypedCommand(pi, {
            name: "help-settings",
            description: "Help settings",
            args: {
                ref: {
                    type: "string",
                    default: "main",
                    aliases: ["r"],
                    description: "Git ref",
                },
                env: {
                    type: "enum",
                    values: ["dev", "prod"],
                    required: true,
                    aliases: ["e"],
                    description: "Target env",
                },
            },
            run() {
                assert.fail("help should not run the command");
            },
        });

        try {
            await withAgentDir(agentDir, async () => {
                if (registeredHandler === undefined) {
                    assert.fail("expected command handler to be registered");
                }

                await registeredHandler("--help", ctx);
            });

            assert.equal(notifications.length, 1);
            assert.equal(notifications[0]?.level, "info");
            const help = notifications[0]?.message ?? "";
            const envIndex = help.indexOf("  --env: dev|prod, required");
            const refIndex = help.indexOf("  --ref");
            assert.ok(envIndex >= 0, help);
            assert.ok(refIndex > envIndex, help);
            assert.doesNotMatch(help, /aliases --e/);
            assert.doesNotMatch(help, /aliases --r/);
        } finally {
            handle.dispose();
        }
    });

    it("formats detailed help with metadata options", () => {
        const command: RegisteredTypedCommand = {
            name: "help-appearance",
            description: "Help appearance",
            args: {
                env: {
                    type: "enum",
                    values: ["dev", "prod"],
                    required: true,
                    aliases: ["e"],
                    description: "Target env",
                },
                ref: { type: "string", default: "main", description: "Git ref" },
            },
            formSymbols,
        };

        const help = formatDetailedHelp(command, {
            order: "required-first",
            metadata: {
                types: true,
                defaults: false,
                required: true,
                aliases: true,
                descriptions: false,
                enumValues: false,
            },
        });

        assert.match(help, /--env: enum, required, aliases --e/);
        assert.doesNotMatch(help, /default main/);
        assert.doesNotMatch(help, /Target env/);
    });
});
