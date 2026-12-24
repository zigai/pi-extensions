import Type, { type Static } from "typebox";
import Schema from "./typebox-schema.ts";
import { casesHandled } from "./exhaustive.ts";
import {
    lexTypedArgumentString,
    parseTypedCommandArgs,
    quoteSerializedValue,
    type Token,
} from "./parser.ts";
import {
    completionValuesForArgument,
    createArgumentLookup,
    findArgumentName,
    formatArgumentFlagName,
    isPositionalArgument,
    positionalArgumentEntries,
    type ArgumentLookup,
} from "./schema.ts";
import type {
    ArgumentDefinition,
    ArgumentDefinitions,
    CoreRegisteredTypedCommand,
    TypedCommandLookup,
    TypedCompletionContext,
    TypedCompletionItem,
} from "./types.ts";

export type CompletionPathLookup = {
    complete(query: string, cwd: string): Promise<readonly TypedCompletionItem[]>;
};

export type CompletionScheduler = {
    run<T>(
        work: (signal: AbortSignal) => Promise<T>,
        timeoutMs: number | undefined,
    ): Promise<T | undefined>;
};

export type CompletionTaskOwner = {
    /** Retain the task until settlement and install rejection observation before returning. */
    own(task: Promise<unknown>): void;
};

export type CompletionCapabilities = {
    readonly cwd: string;
    readonly paths: CompletionPathLookup;
    readonly commands: TypedCommandLookup;
    readonly scheduler: CompletionScheduler;
    readonly completionTasks: CompletionTaskOwner;
};

export type FormValueCompletionContext = {
    readonly values: Readonly<Record<string, import("./types.ts").ArgumentValue>>;
    readonly provided: ReadonlySet<string>;
};

type CursorState = {
    readonly currentPrefix: string;
    readonly replacementPrefix: string;
    readonly previousToken: Token | undefined;
};

type ValueCompletionItem = TypedCompletionItem & {
    replacementReady?: boolean;
};

const DEFAULT_COMPLETION_TIMEOUT_MS = 1000;
const UnknownCompletionItemsSchema = Type.Array(Type.Unknown());
const CompletionReplacementRangeSchema = Type.Object(
    {
        start: Type.Integer({ minimum: 0 }),
        end: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
);

const ProviderCompletionItemSchema = Type.Object(
    {
        value: Type.String(),
        label: Type.Optional(Type.Unknown()),
        description: Type.Optional(Type.Unknown()),
        replacement: Type.Optional(Type.Unknown()),
        replaceRange: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: true },
);

type ProviderCompletionItemBoundary = Static<typeof ProviderCompletionItemSchema>;

type ProviderCompletionItem = {
    value: string;
    label?: string;
    description?: string;
    replacement?: string;
    replaceRange?: { readonly start: number; readonly end: number };
};

function tokenizeLoose(input: string): readonly Token[] {
    return lexTypedArgumentString(input).tokens;
}

function endsWithWhitespace(value: string): boolean {
    return /\s$/u.test(value);
}

function cursorState(argsBeforeCursor: string, tokens: readonly Token[]): CursorState {
    const lastToken = tokens[tokens.length - 1];
    if (endsWithWhitespace(argsBeforeCursor)) {
        return {
            currentPrefix: "",
            replacementPrefix: "",
            previousToken: lastToken,
        };
    }

    return {
        currentPrefix: lastToken?.value ?? "",
        replacementPrefix: lastToken?.raw ?? "",
        previousToken: tokens[tokens.length - 2],
    };
}

function completionInsertionValue(value: string): string {
    return quoteSerializedValue(value, value.startsWith("-"));
}

function flagConsumesValue(definition: ArgumentDefinition): boolean {
    switch (definition.type) {
        case "string":
        case "number":
        case "enum":
        case "multi-enum":
        case "string-list":
        case "key-value":
            return true;
        case "boolean":
            return false;
        default:
            return casesHandled(definition);
    }
}

function supportsRepeatedCompletion(definition: ArgumentDefinition): boolean {
    switch (definition.type) {
        case "string":
        case "number":
        case "boolean":
        case "enum":
            return false;
        case "multi-enum":
        case "string-list":
        case "key-value":
            return true;
        default:
            return casesHandled(definition);
    }
}

function mapValueItemsForInsertion(items: ValueCompletionItem[]): TypedCompletionItem[] {
    return items.map((item) => {
        if (item.replacementReady === true) {
            return item;
        }

        return {
            ...item,
            value: completionInsertionValue(item.value),
        };
    });
}

function flagItem(name: string, definition: ArgumentDefinition): TypedCompletionItem {
    let value = `${formatArgumentFlagName(name, definition)} `;
    if (!flagConsumesValue(definition)) {
        value = formatArgumentFlagName(name, definition);
    }

    const description = definition.description ?? definition.type;
    return {
        value,
        label: formatArgumentFlagName(name, definition),
        description,
    };
}

function hasCallableThen(value: unknown): boolean {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") {
        return false;
    }

    return "then" in value && typeof value.then === "function";
}

function isPromiseLike<T>(value: T | Promise<T> | undefined): value is Promise<T> {
    return value instanceof Promise;
}

function normalizedCompletionTimeoutMs(definition: ArgumentDefinition): number | undefined {
    const timeoutMs = definition.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
    if (timeoutMs <= 0) {
        return undefined;
    }

    return timeoutMs;
}

function normalizeProviderCompletionItems(value: unknown): ProviderCompletionItem[] {
    if (!Schema.Check(UnknownCompletionItemsSchema, value)) {
        return [];
    }

    const items: ProviderCompletionItem[] = [];
    for (const item of value) {
        if (!Schema.Check(ProviderCompletionItemSchema, item)) {
            continue;
        }

        const boundaryItem: ProviderCompletionItemBoundary = item;
        const normalized: ProviderCompletionItem = { value: boundaryItem.value };
        if (typeof boundaryItem.label === "string") {
            normalized.label = boundaryItem.label;
        }

        if (typeof boundaryItem.description === "string") {
            normalized.description = boundaryItem.description;
        }

        if (typeof boundaryItem.replacement === "string") {
            normalized.replacement = boundaryItem.replacement;
        }

        if (
            Schema.Check(CompletionReplacementRangeSchema, boundaryItem.replaceRange) &&
            boundaryItem.replaceRange.start <= boundaryItem.replaceRange.end
        ) {
            normalized.replaceRange = Schema.Parse(
                CompletionReplacementRangeSchema,
                boundaryItem.replaceRange,
            );
        }

        items.push(normalized);
    }

    return items;
}

function mapProviderCompletionItems(value: unknown): ValueCompletionItem[] {
    return normalizeProviderCompletionItems(value).map((item) => {
        const mapped: ValueCompletionItem = {
            value: item.replacement ?? item.value,
            label: item.label ?? item.value,
            replacementReady: item.replacement !== undefined,
        };
        if (item.description !== undefined) {
            mapped.description = item.description;
        }

        if (item.replaceRange !== undefined) {
            mapped.replaceRange = item.replaceRange;
        }

        return mapped;
    });
}

function staticArgumentValueItems(
    definition: ArgumentDefinition,
    query: string,
): ValueCompletionItem[] {
    return completionValuesForArgument(definition)
        .filter((value) => value.startsWith(query))
        .map((value) => {
            const item: TypedCompletionItem = { value, label: value };
            if (definition.description !== undefined) {
                item.description = definition.description;
            }

            return item;
        });
}

function commandCompletionItems(
    query: string,
    commands: TypedCommandLookup,
): TypedCompletionItem[] {
    return commands
        .list()
        .map((command) => `/${command.invocationName ?? command.name}`)
        .filter((value) => value.startsWith(query))
        .map((value) => ({ value, label: value, description: "typed command" }));
}

async function pathCompletionItems(
    query: string,
    capabilities: CompletionCapabilities,
): Promise<TypedCompletionItem[]> {
    try {
        return [...(await capabilities.paths.complete(query, capabilities.cwd))];
    } catch {
        return [];
    }
}

export async function getTypedFormValueCompletions(
    definition: ArgumentDefinition,
    query: string,
    form: FormValueCompletionContext,
    capabilities: CompletionCapabilities,
): Promise<readonly TypedCompletionItem[]> {
    const providerContext: TypedCompletionContext = {
        values: form.values,
        provided: form.provided,
        cwd: capabilities.cwd,
    };

    if (definition.completeAsync !== undefined) {
        const completed = await capabilities.scheduler.run(
            async (signal) =>
                definition.completeAsync?.(query, { ...providerContext, signal }) ??
                Promise.resolve([]),
            normalizedCompletionTimeoutMs(definition),
        );

        return normalizeProviderCompletionItems(completed);
    }

    if (definition.complete !== undefined) {
        try {
            const completed: unknown = definition.complete(query, providerContext);
            if (hasCallableThen(completed)) {
                capabilities.completionTasks.own(Promise.resolve(completed));
                return [];
            }

            return normalizeProviderCompletionItems(completed);
        } catch {
            return [];
        }
    }

    if (
        definition.ui?.widget === "path" ||
        definition.ui?.widget === "file" ||
        definition.ui?.widget === "directory"
    ) {
        return pathCompletionItems(query, capabilities);
    }

    if (definition.ui?.widget === "command") {
        return commandCompletionItems(query, capabilities.commands);
    }

    return staticArgumentValueItems(definition, query);
}

function shouldSuggestFlag(
    name: string,
    definition: ArgumentDefinition,
    provided: Set<string>,
): boolean {
    if (isPositionalArgument(definition)) {
        return false;
    }

    return !provided.has(name) || supportsRepeatedCompletion(definition);
}

export type CompletionDecision = {
    readonly items: readonly TypedCompletionItem[];
    readonly prefix: string;
};

function subcommandItems(
    command: CoreRegisteredTypedCommand,
    query: string,
): TypedCompletionItem[] {
    const items: TypedCompletionItem[] = [];
    for (const [name, subcommand] of Object.entries(command.subcommands ?? {})) {
        for (const spelling of [name, ...(subcommand.aliases ?? [])]) {
            if (spelling.startsWith(query)) {
                items.push({
                    value: `${spelling} `,
                    label: spelling,
                    description: subcommand.description,
                });
            }
        }
    }

    return items;
}

class CommandLineCompleter {
    private readonly command: CoreRegisteredTypedCommand;
    private readonly argsBeforeCursor: string;
    private readonly currentPrefix: string;
    private readonly replacementPrefix: string;
    private readonly capabilities: CompletionCapabilities;
    private readonly previousToken: Token | undefined;
    private readonly tokens: readonly Token[];
    private cachedLookup: ArgumentLookup | undefined;

    constructor(
        command: CoreRegisteredTypedCommand,
        argsBeforeCursor: string,
        capabilities: CompletionCapabilities,
    ) {
        const tokens = tokenizeLoose(argsBeforeCursor);
        const cursor = cursorState(argsBeforeCursor, tokens);

        this.command = command;
        this.argsBeforeCursor = argsBeforeCursor;
        this.currentPrefix = cursor.currentPrefix;
        this.replacementPrefix = cursor.replacementPrefix;
        this.previousToken = cursor.previousToken;
        this.capabilities = capabilities;
        this.tokens = tokens;
    }

    static forCommandLine(
        lines: string[],
        cursorLine: number,
        cursorCol: number,
        capabilities: CompletionCapabilities,
    ): CommandLineCompleter | undefined {
        if (cursorLine !== 0) {
            return undefined;
        }

        const line = lines[cursorLine];
        if (line === undefined) {
            return undefined;
        }

        const beforeCursor = line.slice(0, cursorCol);
        const match = /^\/(\S+)(?:\s+(.*))?$/.exec(beforeCursor);
        if (match === null) {
            return undefined;
        }

        const commandName = match[1];
        if (commandName === undefined) {
            return undefined;
        }

        const command = capabilities.commands.get(commandName);
        if (command === undefined) {
            return undefined;
        }

        let argsBeforeCursor = "";
        if (match[2] !== undefined) {
            argsBeforeCursor = match[2];
        }

        return new CommandLineCompleter(command, argsBeforeCursor, capabilities);
    }

    private lookup(): ArgumentLookup {
        this.cachedLookup ??= createArgumentLookup(this.command.args);
        return this.cachedLookup;
    }

    private completionContext(signal?: AbortSignal): TypedCompletionContext {
        const parsed = parseTypedCommandArgs(this.command, this.argsBeforeCursor);
        if (signal === undefined) {
            return {
                values: parsed.values,
                provided: parsed.provided,
                cwd: this.capabilities.cwd,
            };
        }

        return {
            values: parsed.values,
            provided: parsed.provided,
            cwd: this.capabilities.cwd,
            signal,
        };
    }

    private syncProviderArgumentValueItems(
        definition: ArgumentDefinition,
        query: string,
    ): ValueCompletionItem[] {
        if (definition.complete === undefined) {
            return [];
        }

        try {
            const completed: unknown = definition.complete(query, this.completionContext());
            if (hasCallableThen(completed)) {
                this.capabilities.completionTasks.own(Promise.resolve(completed));
                return [];
            }

            return mapProviderCompletionItems(completed);
        } catch {
            return [];
        }
    }

    private async asyncProviderArgumentValueItems(
        definition: ArgumentDefinition,
        query: string,
    ): Promise<ValueCompletionItem[]> {
        const completeAsync = definition.completeAsync;
        if (completeAsync === undefined) {
            return this.syncProviderArgumentValueItems(definition, query);
        }

        const completed = await this.capabilities.scheduler.run(
            async (signal) => completeAsync(query, this.completionContext(signal)),
            normalizedCompletionTimeoutMs(definition),
        );
        return mapProviderCompletionItems(completed);
    }

    private syncArgumentValueItems(
        definition: ArgumentDefinition,
        query: string,
    ): ValueCompletionItem[] {
        if (definition.complete !== undefined) {
            return this.syncProviderArgumentValueItems(definition, query);
        }

        if (definition.ui?.widget === "command") {
            return commandCompletionItems(query, this.capabilities.commands);
        }

        return staticArgumentValueItems(definition, query);
    }

    private async asyncArgumentValueItems(
        definition: ArgumentDefinition,
        query: string,
    ): Promise<ValueCompletionItem[]> {
        if (definition.completeAsync !== undefined) {
            return this.asyncProviderArgumentValueItems(definition, query);
        }

        if (
            definition.ui?.widget === "path" ||
            definition.ui?.widget === "file" ||
            definition.ui?.widget === "directory"
        ) {
            return pathCompletionItems(query, this.capabilities);
        }

        return this.syncArgumentValueItems(definition, query);
    }

    private argumentValueItemsForMode(
        definition: ArgumentDefinition,
        query: string,
        mode: "async" | "sync",
    ): ValueCompletionItem[] | Promise<ValueCompletionItem[]> {
        if (mode === "async") {
            return this.asyncArgumentValueItems(definition, query);
        }

        return this.syncArgumentValueItems(definition, query);
    }

    private inlineFlagValueCompletion(
        mode: "async" | "sync",
    ): TypedCompletionItem[] | Promise<TypedCompletionItem[] | undefined> | undefined {
        if (this.hasEndOfOptionsBeforeCurrentToken()) {
            return undefined;
        }

        if (!this.currentPrefix.startsWith("-")) {
            return undefined;
        }

        const equalsIndex = this.currentPrefix.indexOf("=");
        if (equalsIndex < 0) {
            return undefined;
        }

        const flagToken = this.currentPrefix.slice(0, equalsIndex);
        const rawQuery = this.currentPrefix.slice(equalsIndex + 1);
        const commaIndex = rawQuery.lastIndexOf(",");
        let query = rawQuery;
        let valuePrefix = "";
        if (commaIndex >= 0) {
            query = rawQuery.slice(commaIndex + 1);
            valuePrefix = rawQuery.slice(0, commaIndex + 1);
        }

        const name = findArgumentName(this.lookup(), flagToken);
        if (name === undefined) {
            return undefined;
        }

        const definition = this.command.args[name];
        if (definition === undefined || !flagConsumesValue(definition)) {
            return undefined;
        }

        if (!supportsRepeatedCompletion(definition) && commaIndex >= 0) {
            return undefined;
        }

        const mapItems = (items: TypedCompletionItem[]): TypedCompletionItem[] | undefined => {
            const mapped = items.map((item) => ({
                ...item,
                value: `${flagToken}=${valuePrefix}${completionInsertionValue(item.value)}`,
            }));
            if (mapped.length === 0) {
                return undefined;
            }

            return mapped;
        };

        const items = this.argumentValueItemsForMode(definition, query, mode);
        if (isPromiseLike(items)) {
            return items.then(mapItems);
        }

        return mapItems(items);
    }

    private valueCompletionForPreviousFlag(
        mode: "async" | "sync",
    ): TypedCompletionItem[] | Promise<TypedCompletionItem[] | undefined> | undefined {
        if (this.hasEndOfOptionsBeforeCurrentToken()) {
            return undefined;
        }

        if (this.previousToken === undefined) {
            return undefined;
        }

        if (this.previousToken.quote !== undefined || !this.previousToken.value.startsWith("-")) {
            return undefined;
        }

        if (this.previousToken.value.includes("=")) {
            return undefined;
        }

        const name = findArgumentName(this.lookup(), this.previousToken.value);
        if (name === undefined) {
            return undefined;
        }

        const definition = this.command.args[name];
        if (definition === undefined) {
            return undefined;
        }

        if (!flagConsumesValue(definition)) {
            return undefined;
        }

        let query = this.currentPrefix;
        let valuePrefix = "";
        if (supportsRepeatedCompletion(definition)) {
            const commaIndex = this.currentPrefix.lastIndexOf(",");
            if (commaIndex >= 0) {
                query = this.currentPrefix.slice(commaIndex + 1);
                valuePrefix = this.currentPrefix.slice(0, commaIndex + 1);
            }
        }

        const mapItems = (items: TypedCompletionItem[]): TypedCompletionItem[] | undefined => {
            if (items.length === 0) {
                return undefined;
            }

            if (valuePrefix.length === 0) {
                return mapValueItemsForInsertion(items);
            }

            return items.map((item) => ({
                ...item,
                value: `${valuePrefix}${completionInsertionValue(item.value)}`,
            }));
        };

        const items = this.argumentValueItemsForMode(definition, query, mode);
        if (isPromiseLike(items)) {
            return items.then(mapItems);
        }

        return mapItems(items);
    }

    private hasEndOfOptions(): boolean {
        return this.tokens.some((token) => token.quote === undefined && token.value === "--");
    }

    private hasEndOfOptionsBeforeCurrentToken(): boolean {
        let earlier = this.tokens;
        if (!endsWithWhitespace(this.argsBeforeCursor)) {
            earlier = this.tokens.slice(0, -1);
        }

        return earlier.some((token) => token.quote === undefined && token.value === "--");
    }

    private providedArgumentNames(): Set<string> {
        const lookup = this.lookup();
        const provided = new Set<string>();
        let optionsEnded = false;

        for (const token of this.tokens) {
            if (token.quote === undefined && token.value === "--") {
                optionsEnded = true;
                continue;
            }

            if (optionsEnded || token.quote !== undefined || !token.value.startsWith("-")) {
                continue;
            }

            let flag = token.value;
            const equalsIndex = flag.indexOf("=");
            if (equalsIndex >= 0) {
                flag = flag.slice(0, equalsIndex);
            }

            if (flag.startsWith("--no-")) {
                flag = `--${flag.slice(5)}`;
            }

            const name = findArgumentName(lookup, flag);
            if (name !== undefined) {
                provided.add(name);
            }
        }

        return provided;
    }

    private flagDefinitionForToken(token: Token | undefined): ArgumentDefinition | undefined {
        if (token === undefined || token.quote !== undefined || !token.value.startsWith("-")) {
            return undefined;
        }

        let flagToken = token.value;
        if (flagToken.includes("=")) {
            flagToken = flagToken.slice(0, flagToken.indexOf("="));
        }

        const name = findArgumentName(this.lookup(), flagToken);
        if (name === undefined) {
            return undefined;
        }

        return this.command.args[name];
    }

    private currentTokenIsFlagValue(): boolean {
        if (this.hasEndOfOptionsBeforeCurrentToken()) {
            return false;
        }

        const previousDefinition = this.flagDefinitionForToken(this.previousToken);
        return (
            previousDefinition !== undefined &&
            flagConsumesValue(previousDefinition) &&
            this.previousToken?.value.includes("=") !== true
        );
    }

    private nextPositionalValueCompletion(
        mode: "async" | "sync",
    ): TypedCompletionItem[] | Promise<TypedCompletionItem[] | undefined> | undefined {
        if (this.currentTokenIsFlagValue()) {
            return undefined;
        }

        const optionsEnded = this.hasEndOfOptions();
        if (!optionsEnded && this.currentPrefix.startsWith("-")) {
            return undefined;
        }

        const positionalEntries = positionalArgumentEntries(this.command.args);
        if (positionalEntries.length === 0) {
            return undefined;
        }

        let completedTokenCount = this.tokens.length - 1;
        if (endsWithWhitespace(this.argsBeforeCursor)) {
            completedTokenCount = this.tokens.length;
        }

        let positionalIndex = 0;
        let skipNextValue = false;
        let afterEndOfOptions = false;

        for (let index = 0; index < completedTokenCount; index += 1) {
            const token = this.tokens[index];
            if (token === undefined) {
                continue;
            }

            if (skipNextValue) {
                skipNextValue = false;
                continue;
            }

            if (!afterEndOfOptions && token.quote === undefined && token.value === "--") {
                afterEndOfOptions = true;
                continue;
            }

            let flagDefinition: ArgumentDefinition | undefined;
            if (!afterEndOfOptions) {
                flagDefinition = this.flagDefinitionForToken(token);
            }

            if (flagDefinition !== undefined) {
                if (flagConsumesValue(flagDefinition) && !token.value.includes("=")) {
                    skipNextValue = true;
                }
                continue;
            }

            const currentEntry = positionalEntries[positionalIndex];
            if (currentEntry?.[1].rest !== true) {
                positionalIndex += 1;
            }
        }

        const entry = positionalEntries[positionalIndex];
        if (entry === undefined) {
            return undefined;
        }

        const [, definition] = entry;
        let query = this.currentPrefix;
        if (endsWithWhitespace(this.argsBeforeCursor)) {
            query = "";
        }

        const mapItems = (items: TypedCompletionItem[]): TypedCompletionItem[] | undefined => {
            if (items.length === 0) {
                return undefined;
            }

            return mapValueItemsForInsertion(items);
        };

        const items = this.argumentValueItemsForMode(definition, query, mode);
        if (isPromiseLike(items)) {
            return items.then(mapItems);
        }

        return mapItems(items);
    }

    private flagCompletionDecision(): CompletionDecision | undefined {
        if (this.hasEndOfOptionsBeforeCurrentToken()) {
            return undefined;
        }

        const provided = this.providedArgumentNames();
        const items = Object.entries(this.command.args)
            .filter(([name, definition]) => shouldSuggestFlag(name, definition, provided))
            .map(([name, definition]) => flagItem(name, definition))
            .filter(
                (item) =>
                    item.value.startsWith(this.currentPrefix) ||
                    (item.label ?? item.value).startsWith(this.currentPrefix),
            );

        if (items.length === 0) {
            return undefined;
        }

        return { items, prefix: this.replacementPrefix };
    }

    async resolve(): Promise<CompletionDecision | undefined> {
        const inlineItems = await this.inlineFlagValueCompletion("async");
        if (inlineItems !== undefined) {
            return { items: inlineItems, prefix: this.replacementPrefix };
        }

        const previousFlagItems = await this.valueCompletionForPreviousFlag("async");
        if (previousFlagItems !== undefined) {
            return { items: previousFlagItems, prefix: this.replacementPrefix };
        }

        const positionalItems = await this.nextPositionalValueCompletion("async");
        if (positionalItems !== undefined) {
            return { items: positionalItems, prefix: this.replacementPrefix };
        }

        return this.flagCompletionDecision();
    }

    resolveSync(): CompletionDecision | undefined {
        const inlineItems = this.inlineFlagValueCompletion("sync");
        if (inlineItems !== undefined && !isPromiseLike(inlineItems)) {
            return { items: inlineItems, prefix: this.replacementPrefix };
        }

        const previousFlagItems = this.valueCompletionForPreviousFlag("sync");
        if (previousFlagItems !== undefined && !isPromiseLike(previousFlagItems)) {
            return { items: previousFlagItems, prefix: this.replacementPrefix };
        }

        const positionalItems = this.nextPositionalValueCompletion("sync");
        if (positionalItems !== undefined && !isPromiseLike(positionalItems)) {
            return { items: positionalItems, prefix: this.replacementPrefix };
        }

        return this.flagCompletionDecision();
    }

    subcommandCompletionDecision(): CompletionDecision | undefined {
        if (this.command.subcommands === undefined) {
            return undefined;
        }

        const first = this.tokens[0];
        if (first === undefined) {
            return { items: subcommandItems(this.command, ""), prefix: "" };
        }

        if (first.quote !== undefined || first.value.startsWith("-")) {
            if (this.command.hasRootHandler === true) {
                return undefined;
            }

            return { items: [], prefix: this.replacementPrefix };
        }

        const selected = Object.entries(this.command.subcommands).find(
            ([name, subcommand]) =>
                name === first.value || subcommand.aliases?.includes(first.value) === true,
        );
        if (selected !== undefined) {
            return undefined;
        }

        if (this.tokens.length === 1 && !endsWithWhitespace(this.argsBeforeCursor)) {
            return {
                items: subcommandItems(this.command, first.value),
                prefix: first.raw,
            };
        }

        return { items: [], prefix: this.replacementPrefix };
    }

    selectedSubcommand(): CommandLineCompleter {
        const subcommands = this.command.subcommands;
        if (subcommands === undefined) {
            return this;
        }

        const first = this.tokens[0];
        if (first === undefined || first.quote !== undefined) {
            return this;
        }

        const selected = Object.entries(subcommands).find(
            ([name, subcommand]) =>
                name === first.value || subcommand.aliases?.includes(first.value) === true,
        );
        if (selected === undefined) {
            return this;
        }

        const argsBeforeCursor = this.argsBeforeCursor.slice(first.endUtf16Offset).trimStart();
        return new CommandLineCompleter(selected[1], argsBeforeCursor, this.capabilities);
    }

    projectCommandHookItems(
        argumentPrefix: string,
        decision: CompletionDecision,
    ): readonly TypedCompletionItem[] {
        const contextOffset = argumentPrefix.length - this.argsBeforeCursor.length;
        const replacementOffset = this.argsBeforeCursor.length - decision.prefix.length;
        const retainedPrefix = argumentPrefix.slice(0, contextOffset + replacementOffset);
        return decision.items.map((item) => ({ ...item, value: `${retainedPrefix}${item.value}` }));
    }
}

/**
 * Compute completions for Pi's command-level completion hook.
 *
 * Returns `null` when typed completions have no suggestion so Pi can continue its normal behavior.
 */
export async function getTypedArgumentCompletions<Definitions extends ArgumentDefinitions>(
    command: CoreRegisteredTypedCommand<Definitions>,
    argumentPrefix: string,
    capabilities: CompletionCapabilities,
): Promise<readonly TypedCompletionItem[] | null> {
    const completer = new CommandLineCompleter(command, argumentPrefix, capabilities);
    const subcommandDecision = completer.subcommandCompletionDecision();
    if (subcommandDecision !== undefined) {
        return completer.projectCommandHookItems(argumentPrefix, subcommandDecision);
    }

    const selected = completer.selectedSubcommand();
    const decision = await selected.resolve();
    if (decision === undefined) {
        return null;
    }

    return selected.projectCommandHookItems(argumentPrefix, decision);
}

/**
 * Compute editor autocomplete suggestions for the slash command under the cursor.
 *
 * Returns `undefined` when the current editor state is not handled by typed-command UX.
 */
export function getTypedAutocompleteSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    capabilities: CompletionCapabilities,
): CompletionDecision | undefined {
    const completer = CommandLineCompleter.forCommandLine(
        lines,
        cursorLine,
        cursorCol,
        capabilities,
    );
    if (completer === undefined) {
        return undefined;
    }

    const subcommandDecision = completer.subcommandCompletionDecision();
    if (subcommandDecision !== undefined) {
        return subcommandDecision;
    }

    return completer.selectedSubcommand().resolveSync();
}

export async function getTypedAutocompleteSuggestionsAsync(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    capabilities: CompletionCapabilities,
): Promise<CompletionDecision | undefined> {
    const completer = CommandLineCompleter.forCommandLine(
        lines,
        cursorLine,
        cursorCol,
        capabilities,
    );
    if (completer === undefined) {
        return undefined;
    }

    const subcommandDecision = completer.subcommandCompletionDecision();
    if (subcommandDecision !== undefined) {
        return subcommandDecision;
    }

    return completer.selectedSubcommand().resolve();
}
