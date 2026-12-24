import { reportExtensionDiagnostic } from "@zigai/pi-extension-internals";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { parseDocument as ParseDocumentFn } from "yaml";
import { registerSystemPromptPreparation } from "@zigai/pi-extension-internals/prompt-preparation";

import {
    type AgentStartEvent,
    type BuildSystemPromptOptions,
    type SessionShutdownEvent,
    type BeforeAgentStartEvent,
    type BeforeAgentStartEventResult,
    type BeforeProviderRequestEvent,
    type BeforeProviderRequestEventResult,
    getAgentDir,
    isReadToolResult,
    parseFrontmatter,
    type SessionStartEvent,
    type ToolResultEvent,
    type ContextEvent,
    type ExtensionContext,
    type ExtensionAPI,
    type InputEvent,
    type InputSource,
    type InputEventResult,
    type Skill,
    type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";

export const extensionName = "Pi Enhanced Skills";

export const packageName = "pi-enhanced-skills";

const INLINE_COMMAND_PATTERN = /(^|[ \t])!`([^`\r\n]+)`/gm;
const FENCED_COMMAND_PATTERN = /^([ \t]*)```![ \t]*\r?\n([\s\S]*?)^\1```[ \t]*$/gm;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const MAX_COMMAND_OUTPUT_CHARS = 12_000;
const SKILL_USAGE_SCHEMA_VERSION = 1;
const SKILL_USAGE_STATE_DIR = "state";
const SKILL_USAGE_LOG_FILE = "skill-usage.jsonl";
const MARKDOWN_INLINE_LINK_PATTERN = /!?\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g;
const MARKDOWN_REFERENCE_LINK_PATTERN = /^[ \t]*\[[^\]\r\n]+\]:[ \t]*(\S+)/gm;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const SKILL_BLOCK_OPEN_PATTERN = /<skill name="([^"]+)" location="([^"]+)">/g;

type DynamicShell = "bash" | "powershell";

type SkillMetadata = {
    readonly disableModelInvocation: boolean;
    readonly userInvocable: boolean;
    readonly shell: DynamicShell;
};

type DynamicCommandResult = {
    readonly stdout: string;
    readonly stderr: string;
    readonly code: number;
    readonly killed: boolean;
};

type DynamicCommandExecutor = (
    command: string,
    shell: DynamicShell,
    cwd: string,
) => Promise<DynamicCommandResult>;

type CompletionItem = {
    readonly value: string;
    readonly label: string;
    readonly description?: string;
};

type CompletionSuggestions = {
    readonly items: CompletionItem[];
    readonly prefix: string;
};

type ExtensionOptions = {
    readonly skillUsageStore?: SkillUsageStore;
};

export type SkillExtensionContext = Pick<ExtensionContext, "cwd" | "hasUI" | "abort"> & {
    readonly model:
        | {
              readonly provider: string;
              readonly id: string;
          }
        | undefined;
    readonly sessionManager: Pick<
        ExtensionContext["sessionManager"],
        "getSessionFile" | "getSessionId"
    >;
    readonly ui: Pick<ExtensionContext["ui"], "addAutocompleteProvider" | "notify">;
};

type SkillExtensionHandler<Event, Result = undefined> = (
    event: Event,
    ctx: SkillExtensionContext,
) => Promise<Result | void> | Result | void;

export type SkillExtensionEventHandlers = {
    readonly agent_start: SkillExtensionHandler<AgentStartEvent>;
    readonly before_agent_start: SkillExtensionHandler<
        BeforeAgentStartEvent,
        BeforeAgentStartEventResult
    >;
    readonly before_provider_request: SkillExtensionHandler<
        BeforeProviderRequestEvent,
        BeforeProviderRequestEventResult
    >;
    readonly context: SkillExtensionHandler<
        ContextEvent,
        { readonly messages?: ContextEvent["messages"] }
    >;
    readonly input: SkillExtensionHandler<InputEvent, InputEventResult>;
    readonly session_start: SkillExtensionHandler<SessionStartEvent>;
    readonly session_shutdown: SkillExtensionHandler<SessionShutdownEvent>;
    readonly tool_result: SkillExtensionHandler<
        ToolResultEvent,
        {
            readonly content?: ToolResultEvent["content"];
            readonly details?: unknown;
            readonly isError?: boolean;
        }
    >;
};

export type SkillExtensionApi = Pick<ExtensionAPI, "exec" | "getCommands" | "events"> & {
    on<Event extends keyof SkillExtensionEventHandlers>(
        event: Event,
        handler: SkillExtensionEventHandlers[Event],
    ): void;
};

type SkillUsageStore = {
    readonly record: (record: SkillUsageRecord) => Promise<void>;
};

type SkillFileRole = "main" | "referenced" | "skill-directory-file";

type SkillUsageModel = {
    readonly provider: string;
    readonly id: string;
};

type SkillUsageContextFields = {
    readonly sessionId: string;
    readonly sessionFile?: string;
    readonly model?: SkillUsageModel;
    readonly projectFolder: string;
};

type SkillUsageRead = {
    readonly toolCallId: string;
    readonly offset?: number;
    readonly limit?: number;
};

type SkillUsageInvocation = {
    readonly inputSource: InputSource;
    readonly hasArguments: boolean;
};

type SkillUsageMention = {
    readonly source: "context" | "provider_payload";
};

type SkillUsageRecord = SkillUsageContextFields & {
    readonly schemaVersion: typeof SKILL_USAGE_SCHEMA_VERSION;
    readonly timestamp: string;
    readonly event: "agent_read" | "mention_expansion" | "user_invocation";
    readonly skillName: string;
    readonly skillPath: string;
    readonly skillBaseDir: string;
    readonly filePath: string;
    readonly relativePath: string;
    readonly fileRole: SkillFileRole;
    readonly commandSource: {
        readonly source: string;
        readonly scope: string;
        readonly origin: string;
    };
    readonly read?: SkillUsageRead;
    readonly invocation?: SkillUsageInvocation;
    readonly mention?: SkillUsageMention;
};

type SkillFileTarget = {
    readonly command: SlashCommandInfo;
    readonly skillName: string;
    readonly skillPath: string;
    readonly skillBaseDir: string;
    readonly filePath: string;
    readonly relativePath: string;
    readonly fileRole: SkillFileRole;
};

type ReadResultInput = {
    readonly path: string;
    readonly offset?: number;
    readonly limit?: number;
};

type ReferencedSkillFileCache = Map<string, Promise<ReadonlySet<string>>>;

type MentionSkillBlock = {
    readonly names: readonly string[];
    readonly location: string;
};

type TextBlockLike = {
    readonly type: "text";
    readonly text: string;
};

type SkillFile = {
    readonly content: string;
    readonly frontmatterDisableModelInvocation: boolean;
    readonly userInvocable: boolean;
    readonly shell: DynamicShell;
};

type VersionedFileCache<Value> = Map<string, { readonly version: string; readonly value: Value }>;

type SkillCommandIndex = {
    readonly byName: ReadonlyMap<string, SlashCommandInfo>;
    readonly byResolvedPath: ReadonlyMap<string, SlashCommandInfo>;
};

type SkillTargetEntry = {
    readonly command: SlashCommandInfo;
    readonly skillPath: string;
    readonly skillBaseDir: string;
};

type SkillTargetIndex = {
    readonly cwd: string;
    readonly skillCommands: readonly SlashCommandInfo[];
    readonly entries: readonly SkillTargetEntry[];
};

const MAX_FILE_CACHE_ENTRIES = 256;
const MAX_SEEN_MENTION_KEYS = 1_000;
const SKIPPED_PAYLOAD_KEYS = new Set([
    "tools",
    "functions",
    "tool_definitions",
    "parameters",
    "input_schema",
    "schema",
    "image_url",
    "data",
]);

const skillFileCache: VersionedFileCache<SkillFile> = new Map();
const openAiPolicyCache: VersionedFileCache<boolean | undefined> = new Map();

let cachedYamlParseDocument: typeof ParseDocumentFn | undefined;
const localRequire = createRequire(import.meta.url);

function loadYamlParseDocument(): typeof ParseDocumentFn {
    if (cachedYamlParseDocument === undefined) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- yaml is a declared dependency with typed exports.
        const yamlModule = localRequire("yaml") as typeof import("yaml");
        cachedYamlParseDocument = yamlModule.parseDocument;
    }

    return cachedYamlParseDocument;
}

function setBoundedCacheEntry<Value>(
    cache: VersionedFileCache<Value>,
    key: string,
    entry: { readonly version: string; readonly value: Value },
): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, entry);

    while (cache.size > MAX_FILE_CACHE_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done === true) break;
        cache.delete(oldest.value);
    }
}

export default function extension(pi: SkillExtensionApi, options?: ExtensionOptions): void {
    const skillUsageStore =
        options?.skillUsageStore ?? createJsonlSkillUsageStore(defaultSkillUsageLogPath());
    const usageTracker = new SkillUsageTracker(skillUsageStore, () => pi.getCommands());
    const targetResolver = new SkillTargetResolver();

    let generation = 0;
    let active = true;
    let preparations = new WeakMap<BuildSystemPromptOptions, Promise<void>>();
    const prepareSkills = (
        input: BuildSystemPromptOptions,
        current = generation,
    ): Promise<void> => {
        if (!active || current !== generation) return Promise.resolve();
        const pending = preparations.get(input);
        if (pending !== undefined) return pending;
        const operation = (async () => {
            const skills = input.skills ?? [];
            const results = await Promise.allSettled(
                skills.map((skill) => loadSkillMetadata(skill.filePath, skill)),
            );
            const filtered: Skill[] = [];
            const metadataErrors: unknown[] = [];
            for (const [index, result] of results.entries()) {
                const skill = skills[index];
                if (skill === undefined) continue;
                if (result.status === "rejected") {
                    const cause: unknown = result.reason;
                    metadataErrors.push(cause);
                } else if (result.value !== undefined && !result.value.disableModelInvocation) {
                    filtered.push(skill);
                }
            }

            if (active && current === generation && filtered.length !== skills.length)
                input.skills = filtered;
            if (metadataErrors.length > 0) {
                throw new AggregateError(
                    metadataErrors,
                    `Unable to validate skill metadata:\n${metadataErrors.map(String).join("\n")}`,
                );
            }
        })();
        preparations.set(input, operation);
        return operation;
    };
    const registerPreparation = () => {
        const current = generation;
        return registerSystemPromptPreparation(pi.events, (input) => prepareSkills(input, current));
    };
    let unregisterPreparation = registerPreparation();

    pi.on("before_agent_start", async (event, ctx) => {
        const current = generation;
        try {
            await prepareSkills(event.systemPromptOptions, current);
        } catch (cause) {
            if (active && current === generation) ctx.abort();
            throw cause;
        }
    });
    pi.on("session_shutdown", () => {
        unregisterPreparation();
        active = false;
        generation += 1;
        preparations = new WeakMap();
        targetResolver.clearReferencedFiles();
        usageTracker.deactivate();
    });

    pi.on("input", async (event, ctx): Promise<InputEventResult | void> => {
        const usageRecorder = usageTracker.forSession(ctx);
        const invocation = parseSkillInvocation(event.text);
        if (!invocation) {
            return;
        }

        const command = findSkillCommand(pi.getCommands(), invocation.name);
        if (!command) {
            return;
        }

        const skillFile = await loadSkillFile(command.sourceInfo.path);
        if (skillFile === undefined) {
            if (ctx.hasUI) {
                ctx.ui.notify(`Skill "${invocation.name}" is no longer available.`, "warning");
            }
            return { action: "handled" };
        }

        if (!skillFile.userInvocable) {
            if (ctx.hasUI) {
                ctx.ui.notify(`Skill "${invocation.name}" is not user-invocable.`, "warning");
            }
            return { action: "handled" };
        }

        const renderedContent = await renderSkillContent(
            skillFile.content,
            dirname(command.sourceInfo.path),
            createPiCommandExecutor(pi),
            skillFile.shell,
        );
        const text = appendSkillArguments(renderedContent, invocation.args);

        await usageRecorder.record({
            event: "user_invocation",
            invocation: {
                inputSource: event.source,
                hasArguments: invocation.args.trim().length > 0,
            },
            target: makeSkillMainFileTarget(command),
        });

        return event.images === undefined
            ? {
                  action: "transform",
                  text,
              }
            : {
                  action: "transform",
                  text,
                  images: event.images,
              };
    });

    pi.on("tool_result", async (event, ctx) => {
        const usageRecorder = usageTracker.forSession(ctx);
        if (!isReadToolResult(event) || event.isError) {
            return;
        }

        const readInput = parseReadResultInput(event.input);
        if (!readInput) {
            return;
        }

        const inputPath = resolveReadInputPath(readInput.path, ctx.cwd);
        const target = await targetResolver.findTarget(pi.getCommands(), inputPath);
        if (!target) {
            return;
        }

        await usageRecorder.record({
            event: "agent_read",
            read: {
                toolCallId: event.toolCallId,
                ...(readInput.offset === undefined ? {} : { offset: readInput.offset }),
                ...(readInput.limit === undefined ? {} : { limit: readInput.limit }),
            },
            target,
        });

        if (
            target.fileRole !== "main" ||
            readInput.offset !== undefined ||
            readInput.limit !== undefined
        ) {
            return;
        }

        const textContent = event.content.find((content) => content.type === "text");
        if (!textContent) {
            return;
        }

        if (!containsDynamicCommands(textContent.text)) {
            return;
        }

        const metadata = await loadSkillMetadata(target.skillPath);
        const renderedText = await renderSkillContent(
            textContent.text,
            target.skillBaseDir,
            createPiCommandExecutor(pi),
            metadata?.shell,
        );
        return {
            content: event.content.map((content) =>
                content === textContent
                    ? {
                          ...content,
                          text: renderedText,
                      }
                    : content,
            ),
            details: event.details,
            isError: event.isError,
        };
    });

    pi.on("agent_start", () => {
        usageTracker.pruneMentions();
    });

    pi.on("context", async (event, ctx) => {
        const usageRecorder = usageTracker.forSession(ctx);
        await usageRecorder.recordMentions(
            "context",
            collectContextSkillBlockTexts(event.messages),
        );
    });

    pi.on("before_provider_request", async (event, ctx) => {
        const usageRecorder = usageTracker.forSession(ctx);
        await usageRecorder.recordMentions(
            "provider_payload",
            collectUnknownSkillBlockTexts(event.payload),
        );
    });

    pi.on("session_start", (_event, ctx) => {
        unregisterPreparation();
        generation += 1;
        active = true;
        preparations = new WeakMap();
        targetResolver.reset();
        usageTracker.activate();
        unregisterPreparation = registerPreparation();
        if (!ctx.hasUI) {
            return;
        }

        ctx.ui.addAutocompleteProvider((current) => ({
            ...(current.triggerCharacters === undefined
                ? {}
                : { triggerCharacters: current.triggerCharacters }),
            getSuggestions: async (lines, cursorLine, cursorCol, options) => {
                const suggestions = await current.getSuggestions(
                    lines,
                    cursorLine,
                    cursorCol,
                    options,
                );
                if (!isSkillSuggestionContext(lines, cursorLine, cursorCol) || !suggestions) {
                    return suggestions;
                }

                return filterUserInvocableSuggestions(suggestions, pi.getCommands());
            },
            applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
                current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
            shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) =>
                current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
        }));
    });
}

function createJsonlSkillUsageStore(filePath: string): SkillUsageStore {
    let previousWrite = Promise.resolve();
    return {
        async record(record) {
            const line = `${JSON.stringify(record)}\n`;
            const write = previousWrite
                .catch(() => undefined)
                .then(async () => {
                    await mkdir(dirname(filePath), { recursive: true });
                    await appendFile(filePath, line, { encoding: "utf-8", flag: "a" });
                });
            previousWrite = write;
            await write;
        },
    };
}

function defaultSkillUsageLogPath(): string {
    return join(getAgentDir(), SKILL_USAGE_STATE_DIR, packageName, SKILL_USAGE_LOG_FILE);
}

class SkillUsageTracker {
    private readonly store: SkillUsageStore;
    private readonly getCommands: () => readonly SlashCommandInfo[];
    private readonly seenMentionExpansionKeys = new Set<string>();
    private generation = 0;
    private active = true;

    constructor(store: SkillUsageStore, getCommands: () => readonly SlashCommandInfo[]) {
        this.store = store;
        this.getCommands = getCommands;
    }

    activate(): void {
        this.generation += 1;
        this.active = true;
        this.seenMentionExpansionKeys.clear();
    }

    deactivate(): void {
        this.active = false;
        this.generation += 1;
        this.seenMentionExpansionKeys.clear();
    }

    pruneMentions(): void {
        while (this.seenMentionExpansionKeys.size > MAX_SEEN_MENTION_KEYS) {
            const oldest = this.seenMentionExpansionKeys.values().next();
            if (oldest.done === true) break;
            this.seenMentionExpansionKeys.delete(oldest.value);
        }
    }

    forSession(ctx: SkillExtensionContext): {
        record(input: SkillUsageRecordInput): Promise<void>;
        recordMentions(
            source: SkillUsageMention["source"],
            texts: readonly string[],
        ): Promise<void>;
    } {
        const current = this.generation;
        const isCurrent = () => this.active && current === this.generation;
        const record = async (input: SkillUsageRecordInput): Promise<void> => {
            if (!isCurrent()) return;
            const entry = makeSkillUsageRecord({ ...input, ctx });
            try {
                await this.store.record(entry);
            } catch (cause: unknown) {
                if (!isCurrent()) return;
                reportExtensionDiagnostic(
                    `[${packageName}] Failed to persist skill usage: ${formatSafeErrorSummary(cause)}`,
                    "warning",
                    ctx,
                );
            }
        };
        const recordMentions = async (
            source: SkillUsageMention["source"],
            texts: readonly string[],
        ): Promise<void> => {
            let commandIndex: SkillCommandIndex | undefined;
            for (const text of texts) {
                if (!isCurrent()) return;
                const blocks = extractMentionSkillBlocks(text);
                if (blocks.length === 0) {
                    continue;
                }

                const fingerprint = hashSkillUsageSource(text);
                commandIndex ??= indexSkillCommands(this.getCommands());
                for (const block of blocks) {
                    if (!isCurrent()) return;
                    for (const target of findMentionSkillTargets(commandIndex, block)) {
                        if (!isCurrent()) return;
                        const key = `${ctx.sessionManager.getSessionId()}:${fingerprint}:${target.skillPath}`;
                        if (this.seenMentionExpansionKeys.has(key)) {
                            continue;
                        }

                        this.seenMentionExpansionKeys.add(key);
                        await record({
                            event: "mention_expansion",
                            mention: { source },
                            target,
                        });
                    }
                }
            }
        };
        return { record, recordMentions };
    }
}

interface SkillUsageRecordInput {
    readonly event: SkillUsageRecord["event"];
    readonly target: SkillFileTarget;
    readonly read?: SkillUsageRead;
    readonly invocation?: SkillUsageInvocation;
    readonly mention?: SkillUsageMention;
}

function makeSkillUsageRecord(
    input: SkillUsageRecordInput & { readonly ctx: SkillExtensionContext },
): SkillUsageRecord {
    return {
        schemaVersion: SKILL_USAGE_SCHEMA_VERSION,
        timestamp: new Date().toISOString(),
        event: input.event,
        ...makeSkillUsageContextFields(input.ctx),
        skillName: input.target.skillName,
        skillPath: input.target.skillPath,
        skillBaseDir: input.target.skillBaseDir,
        filePath: input.target.filePath,
        relativePath: input.target.relativePath,
        fileRole: input.target.fileRole,
        commandSource: {
            source: input.target.command.sourceInfo.source,
            scope: input.target.command.sourceInfo.scope,
            origin: input.target.command.sourceInfo.origin,
        },
        ...(input.read === undefined ? {} : { read: input.read }),
        ...(input.invocation === undefined ? {} : { invocation: input.invocation }),
        ...(input.mention === undefined ? {} : { mention: input.mention }),
    };
}

function collectContextSkillBlockTexts(messages: ContextEvent["messages"]): string[] {
    const texts: string[] = [];
    for (const message of messages) {
        if (message.role !== "user") {
            continue;
        }

        if (typeof message.content === "string") {
            if (message.content.includes("<skill ")) {
                texts.push(message.content);
            }
            continue;
        }

        for (const block of message.content) {
            if (isTextBlockLike(block) && block.text.includes("<skill ")) {
                texts.push(block.text);
            }
        }
    }
    return texts;
}

function collectUnknownSkillBlockTexts(value: unknown): string[] {
    const texts: string[] = [];
    collectUnknownSkillBlockTextsInto(value, texts, 0);
    return texts;
}

function collectUnknownSkillBlockTextsInto(value: unknown, texts: string[], depth: number): void {
    if (depth > 8) {
        return;
    }

    if (typeof value === "string") {
        if (value.includes("<skill ")) {
            texts.push(value);
        }
        return;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            collectUnknownSkillBlockTextsInto(item, texts, depth + 1);
        }
        return;
    }

    if (!isUnknownRecord(value)) {
        return;
    }

    for (const key in value) {
        if (Object.hasOwn(value, key) && !SKIPPED_PAYLOAD_KEYS.has(key)) {
            collectUnknownSkillBlockTextsInto(value[key], texts, depth + 1);
        }
    }
}

function isTextBlockLike(value: unknown): value is TextBlockLike {
    if (!isUnknownRecord(value)) {
        return false;
    }
    return value.type === "text" && typeof value.text === "string";
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function decodeSkillAttribute(value: string): string {
    return value
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&");
}

function extractMentionSkillBlocks(text: string): MentionSkillBlock[] {
    SKILL_BLOCK_OPEN_PATTERN.lastIndex = 0;
    const blocks: MentionSkillBlock[] = [];
    for (const match of text.matchAll(SKILL_BLOCK_OPEN_PATTERN)) {
        const names = decodeSkillAttribute(match[1] ?? "")
            .split(",")
            .map((name) => name.trim())
            .filter((name) => name.length > 0);
        const location = decodeSkillAttribute(match[2] ?? "");
        if (names.length > 0 && location.length > 0) {
            blocks.push({ names, location });
        }
    }
    SKILL_BLOCK_OPEN_PATTERN.lastIndex = 0;
    return blocks;
}

function indexSkillCommands(commands: readonly SlashCommandInfo[]): SkillCommandIndex {
    const byName = new Map<string, SlashCommandInfo>();
    const byResolvedPath = new Map<string, SlashCommandInfo>();
    for (const command of commands) {
        if (command.source !== "skill") {
            continue;
        }

        if (!byName.has(command.name)) {
            byName.set(command.name, command);
        }
        const resolvedPath = resolve(command.sourceInfo.path);
        if (!byResolvedPath.has(resolvedPath)) {
            byResolvedPath.set(resolvedPath, command);
        }
    }
    return { byName, byResolvedPath };
}

function findMentionSkillTargets(
    commandIndex: SkillCommandIndex,
    block: MentionSkillBlock,
): SkillFileTarget[] {
    const targets: SkillFileTarget[] = [];
    const seenPaths = new Set<string>();

    for (const name of block.names) {
        const command = commandIndex.byName.get(`skill:${name}`);
        if (!command) {
            continue;
        }

        const target = makeSkillMainFileTarget(command);
        seenPaths.add(target.skillPath);
        targets.push(target);
    }

    if (block.location === "multiple") {
        return targets;
    }

    const locationPath = resolve(block.location);
    if (seenPaths.has(locationPath)) {
        return targets;
    }

    const command = commandIndex.byResolvedPath.get(locationPath);
    if (!command) {
        return targets;
    }

    targets.push(makeSkillMainFileTarget(command));
    return targets;
}

function hashSkillUsageSource(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function makeSkillUsageContextFields(ctx: SkillExtensionContext): SkillUsageContextFields {
    const sessionFile = ctx.sessionManager.getSessionFile();
    const model = ctx.model === undefined ? undefined : formatSkillUsageModel(ctx.model);
    return {
        sessionId: ctx.sessionManager.getSessionId(),
        projectFolder: ctx.cwd,
        ...(sessionFile === undefined ? {} : { sessionFile }),
        ...(model === undefined ? {} : { model }),
    };
}

function formatSkillUsageModel(model: {
    readonly provider: string;
    readonly id: string;
}): SkillUsageModel {
    return {
        provider: model.provider,
        id: model.id,
    };
}

function parseReadResultInput(input: Record<string, unknown>): ReadResultInput | undefined {
    if (typeof input.path !== "string") {
        return undefined;
    }

    return {
        path: input.path,
        ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
        ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    };
}

function resolveReadInputPath(path: string, cwd: string): string {
    const normalizedPath = path.startsWith("@") ? path.slice(1) : path;
    return resolve(cwd, normalizedPath);
}

class SkillTargetResolver {
    private index: SkillTargetIndex | undefined;
    private readonly referencedSkillFiles: ReferencedSkillFileCache = new Map();

    async findTarget(
        commands: readonly SlashCommandInfo[],
        filePath: string,
    ): Promise<SkillFileTarget | undefined> {
        const cwd = process.cwd();
        const skillCommands = commands.filter((command) => command.source === "skill");
        if (
            this.index === undefined ||
            this.index.cwd !== cwd ||
            !haveSameSkillSources(this.index.skillCommands, skillCommands)
        ) {
            const entries = skillCommands
                .map((command) => ({
                    command,
                    skillPath: resolve(command.sourceInfo.path),
                    skillBaseDir: resolve(
                        command.sourceInfo.baseDir ?? dirname(command.sourceInfo.path),
                    ),
                }))
                .sort((left, right) => right.skillBaseDir.length - left.skillBaseDir.length);
            this.index = { cwd, skillCommands, entries };
        }

        for (const skill of this.index.entries) {
            if (filePath === skill.skillPath) {
                return makeSkillFileTarget(
                    skill.command,
                    skill.skillPath,
                    skill.skillBaseDir,
                    "main",
                );
            }

            if (!isPathInDirectory(skill.skillBaseDir, filePath)) {
                continue;
            }

            const referencedFiles = await this.loadReferencedSkillFilePaths(
                skill.skillPath,
                skill.skillBaseDir,
            );
            return makeSkillFileTarget(
                skill.command,
                skill.skillPath,
                skill.skillBaseDir,
                referencedFiles.has(filePath) ? "referenced" : "skill-directory-file",
                filePath,
            );
        }

        return undefined;
    }

    clearReferencedFiles(): void {
        this.referencedSkillFiles.clear();
    }

    reset(): void {
        this.index = undefined;
        this.referencedSkillFiles.clear();
    }

    private async loadReferencedSkillFilePaths(
        skillPath: string,
        skillBaseDir: string,
    ): Promise<ReadonlySet<string>> {
        const cached = this.referencedSkillFiles.get(skillPath);
        if (cached) {
            return cached;
        }

        const loaded: Promise<ReadonlySet<string>> = readFile(skillPath, "utf-8").then(
            (content) => extractReferencedSkillFilePaths(content, skillBaseDir),
            () => {
                if (this.referencedSkillFiles.get(skillPath) === loaded) {
                    this.referencedSkillFiles.delete(skillPath);
                }
                return new Set<string>();
            },
        );
        this.referencedSkillFiles.set(skillPath, loaded);
        return loaded;
    }
}

function haveSameSkillSources(
    previous: readonly SlashCommandInfo[],
    current: readonly SlashCommandInfo[],
): boolean {
    if (previous.length !== current.length) {
        return false;
    }

    for (const [index, left] of previous.entries()) {
        const right = current[index];
        if (
            right === undefined ||
            left.name !== right.name ||
            left.sourceInfo.path !== right.sourceInfo.path ||
            left.sourceInfo.baseDir !== right.sourceInfo.baseDir ||
            left.sourceInfo.source !== right.sourceInfo.source ||
            left.sourceInfo.scope !== right.sourceInfo.scope ||
            left.sourceInfo.origin !== right.sourceInfo.origin
        ) {
            return false;
        }
    }
    return true;
}

function makeSkillMainFileTarget(command: SlashCommandInfo): SkillFileTarget {
    const skillPath = resolve(command.sourceInfo.path);
    const skillBaseDir = resolve(command.sourceInfo.baseDir ?? dirname(command.sourceInfo.path));
    return makeSkillFileTarget(command, skillPath, skillBaseDir, "main");
}

function makeSkillFileTarget(
    command: SlashCommandInfo,
    skillPath: string,
    skillBaseDir: string,
    fileRole: SkillFileRole,
    filePath = skillPath,
): SkillFileTarget {
    return {
        command,
        skillName: normalizeSkillCommandName(command),
        skillPath,
        skillBaseDir,
        filePath,
        relativePath: relative(skillBaseDir, filePath) || ".",
        fileRole,
    };
}

function normalizeSkillCommandName(command: SlashCommandInfo): string {
    return command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name;
}

function extractReferencedSkillFilePaths(
    content: string,
    skillBaseDir: string,
): ReadonlySet<string> {
    const references = new Set<string>();
    for (const pattern of [MARKDOWN_INLINE_LINK_PATTERN, MARKDOWN_REFERENCE_LINK_PATTERN]) {
        pattern.lastIndex = 0;
        for (const match of content.matchAll(pattern)) {
            const reference = resolveSkillReference(match[1] ?? "", skillBaseDir);
            if (reference) {
                references.add(reference);
            }
        }
        pattern.lastIndex = 0;
    }
    return references;
}

function resolveSkillReference(rawTarget: string, skillBaseDir: string): string | undefined {
    const target = parseMarkdownLinkTarget(rawTarget);
    if (
        !target ||
        target.startsWith("#") ||
        target.startsWith("//") ||
        URL_SCHEME_PATTERN.test(target)
    ) {
        return undefined;
    }

    const pathPart = target.split(/[?#]/, 1)[0] ?? "";
    if (!pathPart) {
        return undefined;
    }

    const resolvedPath = resolve(skillBaseDir, pathPart);
    return isPathInDirectory(skillBaseDir, resolvedPath) ? resolvedPath : undefined;
}

function parseMarkdownLinkTarget(rawTarget: string): string {
    const trimmedTarget = rawTarget.trim();
    if (trimmedTarget.startsWith("<")) {
        const end = trimmedTarget.indexOf(">");
        if (end > 0) {
            return trimmedTarget.slice(1, end);
        }
    }

    const firstWhitespace = trimmedTarget.search(/[ \t]/);
    return firstWhitespace === -1 ? trimmedTarget : trimmedTarget.slice(0, firstWhitespace);
}

function isPathInDirectory(parentPath: string, childPath: string): boolean {
    const childRelativePath = relative(parentPath, childPath);
    return (
        childRelativePath.length > 0 &&
        !childRelativePath.startsWith("..") &&
        !isAbsolute(childRelativePath)
    );
}

function formatSafeErrorSummary(cause: unknown): string {
    if (cause instanceof Error) {
        return `${cause.name}: ${cause.message}`;
    }
    return typeof cause;
}

async function loadSkillMetadata(
    filePath: string,
    loadedSkill?: Skill,
): Promise<SkillMetadata | undefined> {
    const [skillFileResult, allowImplicitInvocationResult] = await Promise.allSettled([
        loadSkillFile(filePath),
        loadOpenAiAllowImplicitInvocation(dirname(filePath)),
    ]);
    if (skillFileResult.status === "rejected") {
        const cause: unknown = skillFileResult.reason;
        throw cause;
    }
    const skillFile = skillFileResult.value;
    if (skillFile === undefined) {
        return undefined;
    }
    if (allowImplicitInvocationResult.status === "rejected") {
        const cause: unknown = allowImplicitInvocationResult.reason;
        throw cause;
    }

    const frontmatterDisableModelInvocation =
        loadedSkill?.disableModelInvocation ?? skillFile.frontmatterDisableModelInvocation;
    return {
        disableModelInvocation:
            frontmatterDisableModelInvocation || allowImplicitInvocationResult.value === false,
        userInvocable: skillFile.userInvocable,
        shell: skillFile.shell,
    };
}

function loadSkillFile(filePath: string): Promise<SkillFile | undefined> {
    return loadVersionedFile(skillFileCache, filePath, (content) => {
        const { frontmatter } = parseFrontmatter(content);
        return {
            content,
            frontmatterDisableModelInvocation: frontmatter["disable-model-invocation"] === true,
            userInvocable: frontmatter["user-invocable"] !== false,
            shell: parseDynamicShell(frontmatter.shell),
        };
    });
}

function loadOpenAiAllowImplicitInvocation(skillDir: string): Promise<boolean | undefined> {
    return loadVersionedFile(
        openAiPolicyCache,
        join(skillDir, "agents", "openai.yaml"),
        parseOpenAiAllowImplicitInvocation,
    );
}

async function loadVersionedFile<Value>(
    cache: VersionedFileCache<Value>,
    filePath: string,
    parse: (content: string) => Value,
): Promise<Value | undefined> {
    const version = await readFileVersion(filePath);
    if (version === undefined) {
        cache.delete(filePath);
        return undefined;
    }

    const cached = cache.get(filePath);
    if (cached !== undefined && cached.version === version) {
        return cached.value;
    }

    const content = await readOptionalFile(filePath);
    if (content === undefined) {
        cache.delete(filePath);
        return undefined;
    }

    const value = parse(content);
    setBoundedCacheEntry(cache, filePath, { version, value });
    return value;
}

async function readFileVersion(filePath: string): Promise<string | undefined> {
    try {
        const stats = await stat(filePath, { bigint: true });
        return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
    } catch (cause: unknown) {
        if (isNodeError(cause) && cause.code === "ENOENT") {
            return undefined;
        }
        throw cause;
    }
}

async function readOptionalFile(filePath: string): Promise<string | undefined> {
    try {
        return await readFile(filePath, "utf-8");
    } catch (cause: unknown) {
        if (isNodeError(cause) && cause.code === "ENOENT") {
            return undefined;
        }
        throw cause;
    }
}

export function parseOpenAiAllowImplicitInvocation(rawContent: string): boolean | undefined {
    const document = loadYamlParseDocument()(rawContent);
    if (document.errors.length !== 0) {
        throw new Error("Invalid OpenAI skill policy YAML");
    }
    let parsed: unknown;
    try {
        parsed = document.toJS();
    } catch {
        throw new Error("Invalid OpenAI skill policy YAML");
    }
    if (!isUnknownRecord(parsed) || !isUnknownRecord(parsed.policy)) {
        return undefined;
    }
    const value = parsed.policy.allow_implicit_invocation;
    if (typeof value === "boolean") {
        return value;
    }
    return undefined;
}

export async function renderSkillContent(
    content: string,
    cwd: string,
    executeCommand: DynamicCommandExecutor,
    shell?: DynamicShell,
): Promise<string> {
    const effectiveShell = shell ?? parseDynamicShell(parseFrontmatter(content).frontmatter.shell);
    FENCED_COMMAND_PATTERN.lastIndex = 0;
    const fencedMatches = Array.from(content.matchAll(FENCED_COMMAND_PATTERN));
    FENCED_COMMAND_PATTERN.lastIndex = 0;
    const fencedOutputs: { readonly start: number; readonly end: number; readonly text: string }[] =
        [];
    for (const match of fencedMatches) {
        const output = await runDynamicCommand(
            (match[2] ?? "").trim(),
            effectiveShell,
            cwd,
            executeCommand,
        );
        fencedOutputs.push({
            start: match.index,
            end: match.index + match[0].length,
            text: `${match[1] ?? ""}${output}`,
        });
    }

    const renderInline = (text: string): Promise<string> =>
        replaceMatches(text, INLINE_COMMAND_PATTERN, async (_match, prefix, command) => {
            const output = await runDynamicCommand(
                command.trim(),
                effectiveShell,
                cwd,
                executeCommand,
            );
            return `${prefix}${output}`;
        });

    let rendered = "";
    let cursor = 0;
    for (const fenced of fencedOutputs) {
        rendered += await renderInline(content.slice(cursor, fenced.start));
        rendered += fenced.text;
        cursor = fenced.end;
    }
    return rendered + (await renderInline(content.slice(cursor)));
}

function createPiCommandExecutor(pi: Pick<SkillExtensionApi, "exec">): DynamicCommandExecutor {
    return async (command, shell, cwd) => {
        const [executable, args] = makeShellCommand(shell, command);
        return pi.exec(executable, args, {
            cwd,
            timeout: DEFAULT_COMMAND_TIMEOUT_MS,
        });
    };
}

function makeShellCommand(shell: DynamicShell, command: string): readonly [string, string[]] {
    if (shell === "powershell") {
        return ["pwsh", ["-NoProfile", "-Command", command]];
    }
    return ["bash", ["-lc", command]];
}

async function runDynamicCommand(
    command: string,
    shell: DynamicShell,
    cwd: string,
    executeCommand: DynamicCommandExecutor,
): Promise<string> {
    if (!command) {
        return "[skill command skipped: empty command]";
    }

    const result = await executeCommand(command, shell, cwd);
    if (result.code === 0 && !result.killed) {
        return truncateCommandOutput(result.stdout);
    }

    const parts = [
        `[skill command failed: ${result.killed ? "timed out" : `exit ${result.code}`}]`,
    ];
    if (result.stdout) {
        parts.push("stdout:", result.stdout.trimEnd());
    }
    if (result.stderr) {
        parts.push("stderr:", result.stderr.trimEnd());
    }
    return truncateCommandOutput(parts.join("\n"));
}

function truncateCommandOutput(output: string): string {
    if (output.length <= MAX_COMMAND_OUTPUT_CHARS) {
        return output.trimEnd();
    }

    const omittedChars = output.length - MAX_COMMAND_OUTPUT_CHARS;
    return `${output.slice(0, MAX_COMMAND_OUTPUT_CHARS).trimEnd()}\n[skill command output truncated: ${omittedChars} characters omitted]`;
}

async function replaceMatches(
    input: string,
    pattern: RegExp,
    replacement: (...args: string[]) => Promise<string>,
): Promise<string> {
    pattern.lastIndex = 0;
    const matches = Array.from(input.matchAll(pattern));
    pattern.lastIndex = 0;
    if (matches.length === 0) {
        return input;
    }

    let output = "";
    let cursor = 0;
    for (const match of matches) {
        output += input.slice(cursor, match.index);
        output += await replacement(...match.map((value) => value ?? ""));
        cursor = (match.index ?? 0) + match[0].length;
    }
    output += input.slice(cursor);
    return output;
}

function parseDynamicShell(value: unknown): DynamicShell {
    return value === "powershell" ? "powershell" : "bash";
}

function containsDynamicCommands(content: string): boolean {
    INLINE_COMMAND_PATTERN.lastIndex = 0;
    FENCED_COMMAND_PATTERN.lastIndex = 0;
    return INLINE_COMMAND_PATTERN.test(content) || FENCED_COMMAND_PATTERN.test(content);
}

function parseSkillInvocation(
    text: string,
): { readonly name: string; readonly args: string } | undefined {
    const match = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) {
        return undefined;
    }

    return {
        name: match[1] ?? "",
        args: match[2] ?? "",
    };
}

function appendSkillArguments(content: string, args: string): string {
    const trimmedArgs = args.trim();
    if (!trimmedArgs) {
        return content;
    }

    return `${content}\n\nUser: ${trimmedArgs}`;
}

function findSkillCommand(
    commands: readonly SlashCommandInfo[],
    skillName: string,
): SlashCommandInfo | undefined {
    return commands.find(
        (command) => command.source === "skill" && command.name === `skill:${skillName}`,
    );
}

function isSkillSuggestionContext(
    lines: readonly string[],
    cursorLine: number,
    cursorCol: number,
): boolean {
    const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
    return /^\/skill:[^\s]*$/.test(beforeCursor);
}

async function filterUserInvocableSuggestions(
    suggestions: CompletionSuggestions,
    commands: readonly SlashCommandInfo[],
): Promise<CompletionSuggestions> {
    const suggestedNames = new Set(suggestions.items.map(normalizeSuggestionCommandName));
    const hiddenNames = new Set<string>();
    await Promise.all(
        commands
            .filter((command) => command.source === "skill" && suggestedNames.has(command.name))
            .map(async (command) => {
                const skillFile = await loadSkillFile(command.sourceInfo.path);
                if (skillFile === undefined || !skillFile.userInvocable) {
                    hiddenNames.add(command.name);
                }
            }),
    );

    return {
        ...suggestions,
        items: suggestions.items.filter(
            (item) => !hiddenNames.has(normalizeSuggestionCommandName(item)),
        ),
    };
}

function normalizeSuggestionCommandName(item: CompletionItem): string {
    const candidate = item.value || item.label;
    return candidate.startsWith("/") ? candidate.slice(1) : candidate;
}

function isNodeError(cause: unknown): cause is NodeJS.ErrnoException {
    return cause instanceof Error && "code" in cause;
}

export const internals = {
    appendSkillArguments,
    containsDynamicCommands,
    defaultSkillUsageLogPath,
    extractReferencedSkillFilePaths,
    filterUserInvocableSuggestions,
    parseSkillInvocation,
    parseDynamicShell,
    truncateCommandOutput,
};
