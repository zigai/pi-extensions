import type {
    ExtensionContext,
    SlashCommandInfo,
    WidgetPlacement,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolveTypedCommandRoute } from "../command/subcommands.ts";
import { casesHandled } from "../exhaustive.ts";
import { lexTypedArgumentString, parseTypedCommandArgs, type Token } from "../parser.ts";
import {
    argumentFlagNames,
    argumentTypeHint,
    argumentValueHint,
    createArgumentLookup,
    findArgumentName,
    formatArgumentFlagName,
    isPositionalArgument,
    orderedCommandArgumentEntries,
    positionalArgumentEntries,
} from "../schema.ts";
import type {
    ArgumentDefinition,
    ArgumentValue,
    EnumArgumentDefinition,
    MultiEnumArgumentDefinition,
    ParseIssue,
} from "../types.ts";
import type { RegisteredTypedCommand } from "./command-types.ts";
import {
    commandDisplayName,
    editorTextForInvocation,
    type EditorTypedCommandInvocation,
} from "./editor-invocation.ts";
import {
    DEFAULT_PI_TYPED_COMMANDS_APPEARANCE,
    type InlineHelpOrder,
    type ResolvedInlineHelpAppearance,
} from "./presentation-config.ts";

export const WIDGET_KEY = "pi-typed-args.helper";
export const DEFAULT_HELPER_PLACEMENT: WidgetPlacement = "aboveEditor";

export type HelperRenderState = {
    submittedInvalidEditorText?: string | undefined;
};

export type ChoiceArgumentDefinition = EnumArgumentDefinition | MultiEnumArgumentDefinition;

export type ActiveChoiceContext = {
    name: string;
    definition: ChoiceArgumentDefinition;
    query: string;
    replacementStart: number;
    replacementEnd: number;
};

function isChoiceArgumentDefinition(
    definition: ArgumentDefinition,
): definition is ChoiceArgumentDefinition {
    return definition.type === "enum" || definition.type === "multi-enum";
}

function helperHasNamedFlag(tokens: readonly Token[]): boolean {
    for (const token of tokens) {
        if (token.quote === undefined && token.value === "--") {
            return false;
        }

        if (token.quote === undefined && /^--?[^\s-]/.test(token.value)) {
            return true;
        }
    }

    return false;
}

function choiceContextForName(
    command: RegisteredTypedCommand,
    name: string,
    query: string,
    replacementStart: number,
    replacementEnd: number,
): ActiveChoiceContext | undefined {
    const definition = command.args[name];
    if (definition === undefined || !isChoiceArgumentDefinition(definition)) {
        return undefined;
    }

    const commaIndex = query.lastIndexOf(",");
    const queryAfterComma = query.slice(commaIndex + 1);
    return {
        name,
        definition,
        query: queryAfterComma,
        replacementStart: replacementStart + commaIndex + 1,
        replacementEnd,
    };
}

function namedChoiceContext(
    command: RegisteredTypedCommand,
    rawArgs: string,
    tokens: readonly Token[],
): ActiveChoiceContext | undefined {
    const lastToken = tokens[tokens.length - 1];
    if (lastToken === undefined) {
        return undefined;
    }

    const endsWithWhitespace = /\s$/.test(rawArgs);
    const lookup = createArgumentLookup(command.args);
    let earlierTokens = tokens;
    if (!endsWithWhitespace) {
        earlierTokens = tokens.slice(0, -1);
    }
    if (earlierTokens.some((token) => token.quote === undefined && token.value === "--")) {
        return undefined;
    }

    if (lastToken.quote === undefined && lastToken.value.startsWith("-")) {
        const equalsIndex = lastToken.value.indexOf("=");
        if (equalsIndex >= 0) {
            if (endsWithWhitespace) {
                return undefined;
            }

            const name = findArgumentName(lookup, lastToken.value.slice(0, equalsIndex));
            if (name === undefined) {
                return undefined;
            }

            return choiceContextForName(
                command,
                name,
                lastToken.value.slice(equalsIndex + 1),
                lastToken.startUtf16Offset + equalsIndex + 1,
                lastToken.endUtf16Offset,
            );
        }

        if (endsWithWhitespace) {
            const name = findArgumentName(lookup, lastToken.value);
            if (name !== undefined) {
                return choiceContextForName(command, name, "", rawArgs.length, rawArgs.length);
            }
        }

        return undefined;
    }

    if (endsWithWhitespace) {
        return undefined;
    }

    const previousToken = tokens[tokens.length - 2];
    if (
        previousToken === undefined ||
        previousToken.quote !== undefined ||
        !previousToken.value.startsWith("-") ||
        previousToken.value.includes("=")
    ) {
        return undefined;
    }

    const name = findArgumentName(lookup, previousToken.value);
    if (name === undefined) {
        return undefined;
    }

    return choiceContextForName(
        command,
        name,
        lastToken.value,
        lastToken.startUtf16Offset,
        lastToken.endUtf16Offset,
    );
}

function flagConsumesHelperValue(definition: ArgumentDefinition): boolean {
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

function positionalChoiceContext(
    command: RegisteredTypedCommand,
    rawArgs: string,
    tokens: readonly Token[],
): ActiveChoiceContext | undefined {
    const endsWithWhitespace = /\s$/.test(rawArgs);
    const lookup = createArgumentLookup(command.args);
    if (!endsWithWhitespace && tokens.length > 0) {
        const currentToken = tokens[tokens.length - 1];
        const earlierTokens = tokens.slice(0, -1);
        const optionsEnded = earlierTokens.some(
            (token) => token.quote === undefined && token.value === "--",
        );
        if (
            !optionsEnded &&
            currentToken?.quote === undefined &&
            currentToken?.value.startsWith("-") === true
        ) {
            return undefined;
        }

        const previousToken = tokens[tokens.length - 2];
        if (
            !optionsEnded &&
            previousToken?.quote === undefined &&
            previousToken?.value.startsWith("-") === true &&
            !previousToken.value.includes("=")
        ) {
            const previousName = findArgumentName(lookup, previousToken.value);
            let previousDefinition: ArgumentDefinition | undefined;
            if (previousName !== undefined) {
                previousDefinition = command.args[previousName];
            }

            if (previousDefinition !== undefined && flagConsumesHelperValue(previousDefinition)) {
                return undefined;
            }
        }
    }

    let completedTokenCount = tokens.length;
    let query = "";
    if (!endsWithWhitespace && tokens.length > 0) {
        completedTokenCount -= 1;
        query = tokens[tokens.length - 1]?.value ?? "";
    }

    const positionalEntries = positionalArgumentEntries(command.args);
    let positionalIndex = 0;
    let skipNextFlagValue = false;
    let optionsEnded = false;
    for (let index = 0; index < completedTokenCount; index += 1) {
        const token = tokens[index];
        if (token === undefined) {
            continue;
        }

        if (skipNextFlagValue) {
            skipNextFlagValue = false;
            continue;
        }

        if (!optionsEnded && token.quote === undefined && token.value === "--") {
            optionsEnded = true;
            continue;
        }

        if (!optionsEnded && token.quote === undefined && token.value.startsWith("-")) {
            let flag = token.value;
            const equalsIndex = flag.indexOf("=");
            if (equalsIndex >= 0) {
                flag = flag.slice(0, equalsIndex);
            }

            const name = findArgumentName(lookup, flag);
            let definition: ArgumentDefinition | undefined;
            if (name !== undefined) {
                definition = command.args[name];
            }

            if (
                definition !== undefined &&
                flagConsumesHelperValue(definition) &&
                equalsIndex < 0
            ) {
                skipNextFlagValue = true;
            }
            continue;
        }

        if (positionalEntries[positionalIndex]?.[1].rest !== true) {
            positionalIndex += 1;
        }
    }

    const entry = positionalEntries[positionalIndex];
    if (entry === undefined) {
        return undefined;
    }

    let replacementStart = rawArgs.length;
    let replacementEnd = rawArgs.length;
    if (!endsWithWhitespace) {
        const currentToken = tokens[tokens.length - 1];
        if (currentToken !== undefined) {
            replacementStart = currentToken.startUtf16Offset;
            replacementEnd = currentToken.endUtf16Offset;
        }
    }

    return choiceContextForName(command, entry[0], query, replacementStart, replacementEnd);
}

function resolveActiveChoiceContext(
    command: RegisteredTypedCommand,
    rawArgs: string,
    tokens: readonly Token[],
): ActiveChoiceContext | undefined {
    return (
        namedChoiceContext(command, rawArgs, tokens) ??
        positionalChoiceContext(command, rawArgs, tokens)
    );
}

export function activeChoiceContext(
    invocation: EditorTypedCommandInvocation,
): ActiveChoiceContext | undefined {
    const tokens = lexTypedArgumentString(invocation.rawArgs).tokens;
    return resolveActiveChoiceContext(invocation.command, invocation.rawArgs, tokens);
}

function isHelperMultiValue(value: ArgumentValue): value is readonly string[] {
    return Array.isArray(value);
}

function formatHelperValue(value: ArgumentValue): string {
    if (isHelperMultiValue(value)) {
        return value.map((item) => formatHelperValue(item)).join(",");
    }

    if (value === undefined) {
        return "?";
    }

    if (typeof value === "string") {
        return value;
    }

    if (typeof value === "number" && Object.is(value, -0)) {
        return "-0";
    }

    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }

    return Object.entries(value)
        .map(([key, entryValue]) => `${key}=${entryValue}`)
        .join(",");
}

function formatArgumentHelperValue(definition: ArgumentDefinition, value: ArgumentValue): string {
    if (definition.type === "string" && definition.sensitive === true && value !== undefined) {
        return "<redacted>";
    }

    return formatHelperValue(value);
}

function providedHelperToken(
    name: string,
    definition: ArgumentDefinition,
    value: ArgumentValue,
    valueSeparator: string,
): string {
    if (isPositionalArgument(definition)) {
        return `${name}${valueSeparator}${formatArgumentHelperValue(definition, value)}`;
    }

    const flag = formatArgumentFlagName(name, definition);
    if (definition.type === "string" && definition.sensitive === true) {
        return `${flag}${valueSeparator}<redacted>`;
    }

    if (definition.type === "boolean") {
        if (value === true) {
            return flag;
        }

        return `${flag}${valueSeparator}false`;
    }

    return `${flag}${valueSeparator}${formatHelperValue(value)}`;
}

type InlineHelpDisplayState = "active" | "required" | "available";
type InlineHelpValueSource = "provided" | "default";

type InlineHelpItem = {
    name: string;
    definition: ArgumentDefinition;
    state: InlineHelpDisplayState;
    valueSource?: InlineHelpValueSource;
    value?: ArgumentValue;
    index: number;
};

type InlineTokenCoreSegments = {
    beforeType: string;
    typeSuffix: string | undefined;
    afterType: string;
};

function shouldDisplayDefaultToken(
    definition: ArgumentDefinition,
    value: ArgumentValue | undefined,
): boolean {
    if (value === undefined) {
        return false;
    }

    if (definition.type === "boolean") {
        return value === true;
    }

    if (definition.type === "multi-enum" && Array.isArray(value)) {
        return value.length > 0;
    }

    return true;
}

function defaultHelperToken(
    name: string,
    definition: ArgumentDefinition,
    value: ArgumentValue | undefined,
    valueSeparator: string,
): string {
    if (isPositionalArgument(definition)) {
        return `${name}${valueSeparator}${formatArgumentHelperValue(definition, value)}`;
    }

    const flag = formatArgumentFlagName(name, definition);
    if (definition.type === "string" && definition.sensitive === true) {
        return `${flag}${valueSeparator}<redacted>`;
    }

    if (definition.type === "boolean") {
        return `${flag}${valueSeparator}true`;
    }

    return `${flag}${valueSeparator}${formatHelperValue(value)}`;
}

function helperValueHint(
    name: string,
    definition: ArgumentDefinition,
    appearance: ResolvedInlineHelpAppearance,
): string {
    if (isChoiceArgumentDefinition(definition) && definition.placeholder === undefined) {
        if (!appearance.metadata.enumValues) {
            return argumentTypeHint(definition);
        }

        if (appearance.choiceDisplay === "contextual") {
            return "value";
        }
    }

    return argumentValueHint(definition, name);
}

function helperAvailableToken(
    name: string,
    definition: ArgumentDefinition,
    appearance: ResolvedInlineHelpAppearance,
): string {
    if (isPositionalArgument(definition)) {
        return name;
    }

    if (definition.type === "boolean") {
        return formatArgumentFlagName(name, definition);
    }

    return `${formatArgumentFlagName(name, definition)} <${helperValueHint(
        name,
        definition,
        appearance,
    )}>`;
}

function inlineHelpLabel(name: string, definition: ArgumentDefinition): string {
    if (isPositionalArgument(definition)) {
        return name;
    }

    return formatArgumentFlagName(name, definition);
}

function helperTypeSuffix(
    definition: ArgumentDefinition,
    appearance: ResolvedInlineHelpAppearance,
): string | undefined {
    if (!appearance.metadata.types) {
        return undefined;
    }

    return `${appearance.format.typeSeparator}${argumentTypeHint(definition)}`;
}

function helperRequiredMarker(
    definition: ArgumentDefinition,
    appearance: ResolvedInlineHelpAppearance,
): string {
    if (!appearance.metadata.required || definition.required !== true) {
        return "";
    }

    return "!";
}

function helperAliasesMetadata(name: string, definition: ArgumentDefinition): string | undefined {
    if (isPositionalArgument(definition)) {
        return undefined;
    }

    const aliases = argumentFlagNames(name, definition)
        .slice(1)
        .map((alias) => `--${alias}`);
    if (aliases.length === 0) {
        return undefined;
    }

    return `aliases ${aliases.join(",")}`;
}

function helperDefaultMetadata(definition: ArgumentDefinition): string | undefined {
    if (definition.default === undefined) {
        return undefined;
    }

    return `default ${formatArgumentHelperValue(definition, definition.default)}`;
}

function renderInlineMetadata(parts: string[]): string {
    if (parts.length === 0) {
        return "";
    }

    return ` (${parts.join(", ")})`;
}

function inlineTokenSegments(
    beforeType: string,
    typeSuffix?: string,
    afterType = "",
): InlineTokenCoreSegments {
    return { beforeType, typeSuffix, afterType };
}

function renderColoredPart(theme: HelperTheme, color: string, text: string): string {
    if (text.length === 0) {
        return "";
    }

    return theme.fg(color, text);
}

function orderGroups(order: InlineHelpOrder): InlineHelpDisplayState[] {
    switch (order) {
        case "active-required-available":
        case "definition":
            return ["active", "required", "available"];
        case "active-available-required":
            return ["active", "available", "required"];
        case "required-active-available":
            return ["required", "active", "available"];
        case "required-available-active":
            return ["required", "available", "active"];
        case "available-active-required":
            return ["available", "active", "required"];
        case "available-required-active":
            return ["available", "required", "active"];
        default:
            return casesHandled(order);
    }
}

function orderedInlineHelpItems(
    items: InlineHelpItem[],
    appearance: ResolvedInlineHelpAppearance,
): InlineHelpItem[][] {
    if (appearance.order === "definition") {
        return [[...items].sort((left, right) => left.index - right.index)];
    }

    const groups: InlineHelpItem[][] = [];
    for (const state of orderGroups(appearance.order)) {
        const group = items.filter((item) => item.state === state);
        if (group.length > 0) {
            groups.push(group);
        }
    }

    return groups;
}

type ArgumentToken = { raw: string; value: string };

function issueMatchesArgumentToken(issue: ParseIssue, token: ArgumentToken): boolean {
    return issue.token === token.raw || issue.token === token.value;
}

function quoteInlineArgumentLabel(label: string): string {
    return `'${label}'`;
}

function bareInlineArgumentLabel(name: string, definition: ArgumentDefinition | undefined): string {
    if (definition === undefined) {
        return name;
    }

    return formatArgumentFlagName(name, definition).replace(/^--/, "");
}

function uniqueStrings(values: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const value of values) {
        if (value.length === 0 || seen.has(value)) {
            continue;
        }

        seen.add(value);
        result.push(value);
    }

    return result;
}

type HelperTheme = {
    fg(color: string, text: string): string;
};

class InlineHelperRenderer {
    private readonly invocation: EditorTypedCommandInvocation;
    private readonly theme: HelperTheme;
    private readonly state: HelperRenderState;
    private readonly appearance: ResolvedInlineHelpAppearance;
    private readonly helperIndent: string;
    private cachedTokens: readonly Token[] | undefined;
    private cachedParsed: ReturnType<typeof parseTypedCommandArgs> | undefined;
    private cachedChoiceContext: ActiveChoiceContext | undefined;
    private choiceContextComputed = false;

    constructor(
        invocation: EditorTypedCommandInvocation,
        theme: HelperTheme,
        state: HelperRenderState,
        appearance: ResolvedInlineHelpAppearance,
    ) {
        this.invocation = invocation;
        this.theme = theme;
        this.state = state;
        this.appearance = appearance;

        const commandPrefix = `/${commandDisplayName(invocation.command)}`;

        if (appearance.style === "contextual") {
            this.helperIndent = "  ";
        } else {
            this.helperIndent = " ".repeat(commandPrefix.length + 2);
        }
    }

    private tokens(): readonly Token[] {
        this.cachedTokens ??= lexTypedArgumentString(this.invocation.rawArgs).tokens;
        return this.cachedTokens;
    }

    private parsed(): ReturnType<typeof parseTypedCommandArgs> {
        this.cachedParsed ??= parseTypedCommandArgs(
            this.invocation.command,
            this.invocation.rawArgs,
        );
        return this.cachedParsed;
    }

    private choiceContext(): ActiveChoiceContext | undefined {
        if (!this.choiceContextComputed) {
            this.cachedChoiceContext = resolveActiveChoiceContext(
                this.invocation.command,
                this.invocation.rawArgs,
                this.tokens(),
            );
            this.choiceContextComputed = true;
        }

        return this.cachedChoiceContext;
    }

    private collectItems(): InlineHelpItem[] {
        const parsed = this.parsed();
        const hasNamedFlag = helperHasNamedFlag(this.tokens());
        const items: InlineHelpItem[] = [];
        const entries = orderedCommandArgumentEntries(this.invocation.command);

        for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index];
            if (entry === undefined) {
                continue;
            }

            const [name, definition] = entry;
            const value = parsed.values[name];
            const source = parsed.sources?.get(name);

            if (parsed.provided.has(name)) {
                items.push({
                    name,
                    definition,
                    state: "active",
                    value,
                    valueSource: "provided",
                    index,
                });
                continue;
            }

            if (
                source === "default" &&
                this.appearance.metadata.defaults &&
                shouldDisplayDefaultToken(definition, value)
            ) {
                items.push({
                    name,
                    definition,
                    state: "active",
                    value,
                    valueSource: "default",
                    index,
                });
                continue;
            }

            if (hasNamedFlag && isPositionalArgument(definition)) {
                continue;
            }

            if (definition.required === true) {
                items.push({ name, definition, state: "required", index });
            } else {
                items.push({ name, definition, state: "available", index });
            }
        }

        return items;
    }

    private tokenCoreSegments(item: InlineHelpItem): InlineTokenCoreSegments {
        const appearance = this.appearance;
        const choiceContext = this.choiceContext();
        if (choiceContext?.name === item.name && item.value === undefined) {
            const label = `${inlineHelpLabel(item.name, item.definition)}${helperRequiredMarker(
                item.definition,
                appearance,
            )}`;
            return inlineTokenSegments(
                label,
                helperTypeSuffix(item.definition, appearance),
                `${appearance.format.valueSeparator}<${helperValueHint(
                    item.name,
                    item.definition,
                    appearance,
                )}>`,
            );
        }

        if (item.valueSource === "provided") {
            if (!appearance.metadata.types && !appearance.metadata.required) {
                return inlineTokenSegments(
                    providedHelperToken(
                        item.name,
                        item.definition,
                        item.value,
                        appearance.format.valueSeparator,
                    ),
                );
            }

            const label = `${inlineHelpLabel(item.name, item.definition)}${helperRequiredMarker(
                item.definition,
                appearance,
            )}`;
            const typeSuffix = helperTypeSuffix(item.definition, appearance);
            if (item.definition.type === "boolean") {
                if (item.value === true && !appearance.metadata.types) {
                    return inlineTokenSegments(label, typeSuffix);
                }

                return inlineTokenSegments(
                    label,
                    typeSuffix,
                    `${appearance.format.valueSeparator}${formatArgumentHelperValue(item.definition, item.value)}`,
                );
            }

            return inlineTokenSegments(
                label,
                typeSuffix,
                `${appearance.format.valueSeparator}${formatArgumentHelperValue(item.definition, item.value)}`,
            );
        }

        if (item.valueSource === "default") {
            if (!appearance.metadata.types && !appearance.metadata.required) {
                return inlineTokenSegments(
                    defaultHelperToken(
                        item.name,
                        item.definition,
                        item.value,
                        appearance.format.valueSeparator,
                    ),
                );
            }

            const label = `${inlineHelpLabel(item.name, item.definition)}${helperRequiredMarker(
                item.definition,
                appearance,
            )}`;
            return inlineTokenSegments(
                label,
                helperTypeSuffix(item.definition, appearance),
                `${appearance.format.valueSeparator}${formatArgumentHelperValue(item.definition, item.value)}`,
            );
        }

        if (!appearance.metadata.types && !appearance.metadata.required) {
            return inlineTokenSegments(
                helperAvailableToken(item.name, item.definition, appearance),
            );
        }

        const label = `${inlineHelpLabel(item.name, item.definition)}${helperRequiredMarker(
            item.definition,
            appearance,
        )}`;
        const typeSuffix = helperTypeSuffix(item.definition, appearance);
        if (isPositionalArgument(item.definition) || item.definition.type === "boolean") {
            return inlineTokenSegments(label, typeSuffix);
        }

        return inlineTokenSegments(
            label,
            typeSuffix,
            ` <${helperValueHint(item.name, item.definition, appearance)}>`,
        );
    }

    private renderToken(item: InlineHelpItem): string {
        const appearance = this.appearance;
        const metadataParts: string[] = [];
        if (
            appearance.metadata.defaults &&
            appearance.metadata.types &&
            item.valueSource !== "default"
        ) {
            const defaultMetadata = helperDefaultMetadata(item.definition);
            if (defaultMetadata !== undefined) {
                metadataParts.push(defaultMetadata);
            }
        }

        if (appearance.metadata.aliases) {
            const aliases = helperAliasesMetadata(item.name, item.definition);
            if (aliases !== undefined) {
                metadataParts.push(aliases);
            }
        }

        if (appearance.metadata.descriptions && item.definition.description !== undefined) {
            metadataParts.push(item.definition.description);
        }

        const metadata = renderInlineMetadata(metadataParts);
        let renderedMetadata = "";
        if (metadata.length > 0) {
            renderedMetadata = this.theme.fg(appearance.colors.metadata, metadata);
        }

        const segments = this.tokenCoreSegments(item);
        const stateColor = appearance.colors[item.state];

        return (
            renderColoredPart(
                this.theme,
                stateColor,
                appearance.format.tokenPrefix + segments.beforeType,
            ) +
            renderColoredPart(this.theme, appearance.colors.type, segments.typeSuffix ?? "") +
            renderColoredPart(this.theme, stateColor, segments.afterType) +
            renderedMetadata +
            renderColoredPart(this.theme, stateColor, appearance.format.tokenSuffix)
        );
    }

    private lastArgumentToken(): ArgumentToken | undefined {
        const tokens = this.tokens();
        const token = tokens[tokens.length - 1];
        if (token === undefined) {
            return undefined;
        }

        return { raw: token.raw, value: token.value };
    }

    private shouldShowInlineIssue(issue: ParseIssue): boolean {
        if (editorTextForInvocation(this.invocation) === this.state.submittedInvalidEditorText) {
            return true;
        }

        const lastToken = this.lastArgumentToken();
        if (lastToken === undefined) {
            return false;
        }

        const issueIsForLastToken = issueMatchesArgumentToken(issue, lastToken);
        if (issue.kind === "missing-value") {
            return !issueIsForLastToken;
        }

        if (issue.kind === "unterminated-quote") {
            return false;
        }

        if (issueIsForLastToken) {
            return /\s$/.test(this.invocation.rawArgs);
        }

        return true;
    }

    private formatInlineIssueMessage(issue: ParseIssue): string {
        if (issue.name !== undefined) {
            const definition = this.invocation.command.args[issue.name];
            const label = bareInlineArgumentLabel(issue.name, definition);
            const quoted = quoteInlineArgumentLabel(label);
            const candidates = [issue.token ?? ""];
            if (definition !== undefined) {
                candidates.push(formatArgumentFlagName(issue.name, definition));
            }

            candidates.push(`--${label}`, label);

            const sortedCandidates = uniqueStrings(candidates).sort(
                (left, right) => right.length - left.length,
            );
            for (const candidate of sortedCandidates) {
                if (issue.message.startsWith(candidate)) {
                    return `${quoted}${issue.message.slice(candidate.length)}`;
                }
            }
        }

        if (issue.kind === "unknown-argument" && issue.token !== undefined) {
            const label = quoteInlineArgumentLabel(issue.token.replace(/^-+/, ""));
            return issue.message.replace(issue.token, label);
        }

        return issue.message;
    }

    private inlineIssueLine(): string | undefined {
        const submitted =
            editorTextForInvocation(this.invocation) === this.state.submittedInvalidEditorText;
        const choiceContext = this.choiceContext();
        const issue = this.parsed().issues.find((item) => {
            if (item.kind === "missing-required") {
                return false;
            }

            if (!submitted && choiceContext?.name === item.name) {
                return false;
            }

            return this.shouldShowInlineIssue(item);
        });
        if (issue === undefined) {
            return undefined;
        }

        return `✕ ${this.formatInlineIssueMessage(issue)}`;
    }

    private renderContextualChoiceLines(context: ActiveChoiceContext, width: number): string[] {
        const label = bareInlineArgumentLabel(context.name, context.definition);
        const firstPrefix = `${this.helperIndent}${label}: `;
        const continuationPrefix = " ".repeat(firstPrefix.length);
        const separator = this.appearance.format.groupSeparator;
        const rows: Array<{ prefix: string; values: string[] }> = [];
        let prefix = firstPrefix;
        let values: string[] = [];
        let rowWidth = prefix.length;

        for (const value of context.definition.values) {
            let separatorWidth = 0;
            if (values.length > 0) {
                separatorWidth = separator.length;
            }

            if (values.length > 0 && rowWidth + separatorWidth + value.length > width) {
                rows.push({ prefix, values });
                prefix = continuationPrefix;
                values = [];
                rowWidth = prefix.length;
            }

            if (values.length > 0) {
                rowWidth += separator.length;
            }

            values.push(value);
            rowWidth += value.length;
        }

        if (values.length > 0) {
            rows.push({ prefix, values });
        }

        return rows.map((row) => {
            const renderedValues = row.values
                .map((value) => {
                    let color = this.appearance.colors.type;
                    if (context.query.length > 0 && value.startsWith(context.query)) {
                        color = this.appearance.colors.active;
                    }

                    return this.theme.fg(color, value);
                })
                .join(separator);

            return truncateToWidth(
                `${this.theme.fg(this.appearance.colors.active, row.prefix)}${renderedValues}`,
                width,
                "",
            );
        });
    }

    renderInvocationHeading(width: number): string[] {
        if (this.appearance.style !== "contextual") return [];

        const heading = this.theme.fg(
            this.appearance.colors.active,
            `Arguments  /${commandDisplayName(this.invocation.command)}`,
        );
        const description = this.theme.fg(
            this.appearance.colors.metadata,
            this.invocation.command.description,
        );
        return [...wrapTextWithAnsi(heading, width), ...wrapTextWithAnsi(description, width)];
    }

    renderCompact(width: number): string[] {
        const items = this.collectItems();
        const tokenGroups = orderedInlineHelpItems(items, this.appearance).map((group) =>
            group.map((item) => this.renderToken(item)).join(this.appearance.format.itemSeparator),
        );
        const commandLine = `${this.helperIndent}${tokenGroups.join(this.appearance.format.groupSeparator)}`;
        const rendered = this.renderInvocationHeading(width);
        if (commandLine.trim().length > 0) {
            rendered.push(...wrapTextWithAnsi(commandLine, width));
        }

        const formOnlyCount = Object.values(this.invocation.command.args).filter(
            (definition) => definition.formOnly === true,
        ).length;
        if (formOnlyCount > 0) {
            let fieldSuffix = "s";
            if (formOnlyCount === 1) {
                fieldSuffix = "";
            }

            rendered.push(
                truncateToWidth(
                    `${this.helperIndent}${this.theme.fg(
                        this.appearance.colors.metadata,
                        `↳ form: ${formOnlyCount} additional field${fieldSuffix}`,
                    )}`,
                    width,
                    "…",
                ),
            );
        }

        const choiceContext = this.choiceContext();
        if (
            this.appearance.choiceDisplay === "contextual" &&
            this.appearance.metadata.enumValues &&
            choiceContext !== undefined
        ) {
            rendered.push(...this.renderContextualChoiceLines(choiceContext, width));
        }

        const issueLine = this.inlineIssueLine();
        if (issueLine !== undefined) {
            rendered.push(
                truncateToWidth(
                    `${this.helperIndent}${this.theme.fg(this.appearance.colors.issue, issueLine)}`,
                    width,
                    "",
                ),
            );
        }

        return rendered;
    }

    renderSubcommands(width: number, route: ReturnType<typeof resolveTypedCommandRoute>): string[] {
        const subcommands = this.invocation.command.subcommands;
        if (subcommands === undefined) {
            return [];
        }

        const tokens = Object.entries(subcommands).map(([name, subcommand]) => {
            let aliases = "";
            if (this.appearance.metadata.aliases) {
                let aliasMetadata: string[] = [];
                if ((subcommand.aliases?.length ?? 0) > 0) {
                    aliasMetadata = [`aliases ${subcommand.aliases?.join(",") ?? ""}`];
                }

                aliases = renderInlineMetadata(aliasMetadata);
            }

            return this.theme.fg(
                this.appearance.colors.required,
                `${this.appearance.format.tokenPrefix}${name}${aliases}${this.appearance.format.tokenSuffix}`,
            );
        });

        const lines = [
            ...this.renderInvocationHeading(width),
            truncateToWidth(
                `${this.helperIndent}${tokens.join(this.appearance.format.itemSeparator)}`,
                width,
                "…",
            ),
        ];
        if (route.status === "unknown") {
            lines.push(
                truncateToWidth(
                    `${this.helperIndent}${this.theme.fg(
                        this.appearance.colors.issue,
                        `✕ Unknown subcommand '${route.token ?? ""}'`,
                    )}`,
                    width,
                    "…",
                ),
            );
        }

        return lines;
    }
}

export function renderInlineHelper(
    invocation: EditorTypedCommandInvocation,
    width: number,
    theme: HelperTheme,
    state: HelperRenderState = {},
    appearance: ResolvedInlineHelpAppearance = DEFAULT_PI_TYPED_COMMANDS_APPEARANCE.inlineHelp,
): string[] {
    if (invocation.command.inlineHelp === "hidden") {
        return [];
    }

    const route = resolveTypedCommandRoute(invocation.command, invocation.rawArgs);
    if (route.status === "subcommand" && route.subcommand !== undefined) {
        const selected = invocation.command.subcommands?.[route.subcommand];
        if (selected !== undefined) {
            const subInvocation: EditorTypedCommandInvocation = {
                command: selected,
                rawArgs: route.rawArgs,
                trailingBody: invocation.trailingBody,
            };
            let nextState = state;
            if (state.submittedInvalidEditorText !== undefined) {
                let submittedInvalidEditorText: string | undefined;
                if (editorTextForInvocation(invocation) === state.submittedInvalidEditorText) {
                    submittedInvalidEditorText = editorTextForInvocation(subInvocation);
                }

                nextState = { ...state, submittedInvalidEditorText };
            }

            return renderInlineHelper(subInvocation, width, theme, nextState, appearance);
        }
    }

    const renderer = new InlineHelperRenderer(invocation, theme, state, appearance);
    if (
        invocation.command.subcommands !== undefined &&
        (route.status === "missing" ||
            route.status === "unknown" ||
            invocation.rawArgs.trim().length === 0)
    ) {
        return renderer.renderSubcommands(width, route);
    }

    switch (appearance.layout) {
        case "compact":
            return renderer.renderCompact(width);
        default:
            return casesHandled(appearance.layout);
    }
}

export function setCommandDescriptionWidget(
    ctx: ExtensionContext,
    command: Pick<SlashCommandInfo, "name" | "description">,
    placement: WidgetPlacement,
    appearance: ResolvedInlineHelpAppearance,
): void {
    const { name, description } = command;

    ctx.ui.setWidget(
        WIDGET_KEY,
        (_tui, theme) => ({
            render(width: number): string[] {
                const lines = wrapTextWithAnsi(
                    theme.fg(appearance.colors.active, `Command  /${name}`),
                    width,
                );
                if (description !== undefined && description.length > 0) {
                    lines.push(
                        ...wrapTextWithAnsi(
                            theme.fg(appearance.colors.metadata, description),
                            width,
                        ),
                    );
                }

                lines.push(
                    ...wrapTextWithAnsi(
                        theme.fg(appearance.colors.metadata, "Argument metadata unavailable"),
                        width,
                    ),
                );

                return lines;
            },
            invalidate(): void {},
        }),
        { placement },
    );
}

export function setHelperWidget(
    ctx: ExtensionContext,
    invocation: EditorTypedCommandInvocation | undefined,
    placement: WidgetPlacement,
    state: HelperRenderState = {},
    appearance: ResolvedInlineHelpAppearance = DEFAULT_PI_TYPED_COMMANDS_APPEARANCE.inlineHelp,
): void {
    if (invocation === undefined || invocation.command.inlineHelp === "hidden") {
        ctx.ui.setWidget(WIDGET_KEY, undefined, { placement });
        return;
    }

    ctx.ui.setWidget(
        WIDGET_KEY,
        (_tui, theme) => ({
            render(width: number): string[] {
                return renderInlineHelper(invocation, width, theme, state, appearance);
            },
            invalidate(): void {},
        }),
        { placement },
    );
}
