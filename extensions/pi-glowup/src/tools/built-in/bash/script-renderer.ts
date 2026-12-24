import {
    type GlowupRenderTheme,
    dim,
    type GlowupCallState,
    configuredRenderingAppearanceVersion,
    instructionPathText,
    renderShellPrompt,
    muted,
    red,
} from "../../../rendering/theme.ts";
import { formatCallDuration } from "./duration.ts";
import type { ScriptInvocation } from "./invocation.ts";
import { programKey } from "./embedded-syntax-identity.ts";
import { getPreparedScriptSyntax } from "./prepared-syntax.ts";
import {
    extractEmbeddedPrograms,
    sourceCharacterAt,
    type EmbeddedProgram,
    type SourceSpan,
} from "./embedded-programs.ts";
import type { EmbeddedProgramLookup } from "./embedded-service.ts";
import { graphemes, sgrSequenceEnd } from "../../../text-boundaries.ts";
import {
    highlightSyntaxCode,
    inheritReadySyntaxHighlights,
    observeSyntaxHighlightSource,
    retireSyntaxHighlightSource,
    type SyntaxHighlightOptions,
} from "../../../rendering/syntax/highlighter.ts";
import { collapseHome, isInstructionFilePath } from "../../../rendering/path.ts";
import { createSyntaxComponent } from "../../../rendering/syntax/component-owner.ts";
import {
    isPreviewMetaLine,
    trimEdgeBlankLines,
    collapsedPreviewLinesFromText,
} from "../../../rendering/output.ts";
import {
    renderSyntaxComponent,
    scheduleCodeOutputSyntaxLoad,
} from "../../../rendering/syntax/code-component.ts";
import {
    observeComponentFormat,
    type ComponentFormat,
} from "../../../diagnostics/highlight-requests.ts";
import {
    embeddedImportPrologueRows,
    importOmissionThreshold,
    omitLeadingImportPrologue,
} from "./prologue.ts";
import {
    wrapSinglePhysicalLineWithContinuation,
    makeComponent,
    fitToWidth,
} from "../../../rendering/component.ts";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { parse, type WordPart } from "unbash";
import { heredocBodyRows, shellWords } from "./shell-words.ts";
import type { ScriptFormatterProfile } from "../../../settings-input.ts";
import { recordRenderError } from "../../../diagnostics/render-events.ts";

type ScriptPreview = {
    readonly code: string;
    readonly omittedLines?: number;
    readonly omissionMarker?: string;
};

const sourceOwners = new WeakMap<() => void, object>();

type EmbeddedPreviewState = {
    readonly source: string;
    programs: readonly EmbeddedProgram[];
};

const embeddedPreviewStates = new WeakMap<Component, EmbeddedPreviewState>();

function retainedEmbeddedPrograms(
    previous: EmbeddedPreviewState,
    source: string,
): readonly EmbeddedProgram[] {
    if (source === previous.source) return previous.programs;
    if (!source.startsWith(previous.source)) return [];

    const safe = (program: EmbeddedProgram): boolean => {
        if (program.parent !== undefined) {
            if (!safe(program.parent)) return false;

            // A static inline parent's decoded source is already closed; shell
            // quoting around it is not part of its nested operand boundaries.
            if (program.parent.origin === "inline") return true;
        }

        if (program.origin === "inline") {
            // A closed quoted operand can still gain a concatenated expansion or
            // escape. Stable offsets alone do not preserve its static-word status.
            const boundary = source[program.end];
            return boundary === undefined || /[\t\n ;&|<>()]/u.test(boundary);
        }

        if (program.incomplete !== true) {
            if (program.quoted) return true;

            // An EOF terminator is not settled until its newline arrives: a
            // suffix can reopen an unquoted heredoc and introduce expansions.
            return (
                previous.source.includes("\n", program.end) ||
                source[previous.source.length] === "\n"
            );
        }

        if (!program.quoted) return false;

        let tail = program.code.slice(program.code.lastIndexOf("\n") + 1);
        if (program.stripTabs === true) tail = tail.replace(/^\t+/u, "");

        // A body row can become the heredoc terminator on the next chunk.
        return tail.length === 0 || program.delimiter?.startsWith(tail) !== true;
    };

    return previous.programs.filter(safe);
}

type ChildHighlightOwner = {
    readonly parentSignal: AbortSignal | undefined;
    readonly controller: AbortController;
    readonly signal: AbortSignal;
    readonly children: Map<string, SyntaxHighlightOptions>;
};

class ChildHighlightRegistry {
    private readonly owners = new WeakMap<() => void, ChildHighlightOwner>();

    optionsFor(
        invalidate: (() => void) | undefined,
        parentSignal: AbortSignal | undefined,
    ): (key: string, source: string) => SyntaxHighlightOptions {
        if (invalidate === undefined) {
            if (parentSignal === undefined) return () => ({});
            return () => ({ signal: parentSignal });
        }

        let owner = this.owners.get(invalidate);
        if (owner === undefined || owner.parentSignal !== parentSignal) {
            owner?.controller.abort();

            const controller = new AbortController();
            let signal = controller.signal;
            if (parentSignal !== undefined) signal = AbortSignal.any([signal, parentSignal]);
            owner = { parentSignal, controller, signal, children: new Map() };
            this.owners.set(invalidate, owner);
        }

        const current = owner;
        return (key, source) => {
            let child = current.children.get(key);
            if (child === undefined) {
                child = {
                    signal: current.signal,
                    invalidate: () => {
                        if (
                            this.owners.get(invalidate) === current &&
                            current.children.get(key) === child &&
                            !current.signal.aborted
                        )
                            invalidate();
                    },
                };
                current.children.set(key, child);
            }

            if (child.invalidate !== undefined)
                observeSyntaxHighlightSource(source, child.invalidate);
            return child;
        };
    }

    retain(invalidate: (() => void) | undefined, keys: ReadonlySet<string>): void {
        if (invalidate === undefined) return;

        const owner = this.owners.get(invalidate);
        if (owner === undefined) return;

        for (const [key, options] of owner.children) {
            if (keys.has(key)) continue;
            owner.children.delete(key);

            if (options.invalidate !== undefined) retireSyntaxHighlightSource(options.invalidate);
        }
    }

    inheritReady(
        predecessor: (() => void) | undefined,
        childInvalidate: (() => void) | undefined,
        key: string,
        source: string,
        parentSignal: AbortSignal | undefined,
    ): void {
        if (predecessor === undefined || childInvalidate === undefined) return;

        const previous = this.owners.get(predecessor);
        if (previous === undefined || previous.signal.aborted) return;

        const exact = previous.children.get(key);
        const prior = exact ?? previous.children.get("standalone");
        if (
            prior?.invalidate !== undefined &&
            (previous.parentSignal === parentSignal || exact === undefined)
        )
            inheritReadySyntaxHighlights(
                childInvalidate,
                prior.invalidate,
                exact === undefined ? source : undefined,
            );
    }

    retire(invalidate: () => void): void {
        const owner = this.owners.get(invalidate);
        if (owner === undefined) return;

        this.owners.delete(invalidate);
        owner.controller.abort();

        for (const child of owner.children.values())
            if (child.invalidate !== undefined) retireSyntaxHighlightSource(child.invalidate);
    }
}

const childHighlights = new ChildHighlightRegistry();

/** Retire the standalone namespace after a compound owner copied its ready values. */
export function retireScriptChildHighlights(invalidate: () => void): void {
    childHighlights.retire(invalidate);
}

function shellCommand(theme: GlowupRenderTheme, text: string): string {
    return theme.fg("syntaxFunction", text);
}

function shellText(theme: GlowupRenderTheme, text: string): string {
    if (text.length === 0) {
        return "";
    }

    return theme.fg("toolTitle", text);
}

function shellOperator(theme: GlowupRenderTheme, text: string): string {
    return theme.fg("syntaxOperator", text);
}

function shellFlag(theme: GlowupRenderTheme, text: string): string {
    return theme.fg("syntaxKeyword", text);
}

function shellKeyword(theme: GlowupRenderTheme, text: string): string {
    return theme.fg("syntaxKeyword", text);
}

function shellString(theme: GlowupRenderTheme, text: string): string {
    return theme.fg("syntaxString", text);
}

type ShellCommandKind = "generic" | "interpreter" | "script" | "subcommands";

type ShellHighlightState = {
    readonly expectsCommand: boolean;
    readonly expectsRedirectTarget: boolean;
    readonly expectingFlagValue: boolean;
    readonly commandKind: ShellCommandKind;
    readonly sawScriptOperand: boolean;
    readonly subcommandSeen: boolean;
    readonly wrapper?: string;
    readonly expectingTimeoutDuration?: boolean;
};

type ShellTokenStyleResult = {
    readonly styled: string;
    readonly state: ShellHighlightState;
};

const SUBCOMMAND_SHELL_COMMANDS = new Set([
    "apt",
    "brew",
    "cargo",
    "docker",
    "dnf",
    "gh",
    "git",
    "go",
    "just",
    "kubectl",
    "npm",
    "pnpm",
    "systemctl",
    "tmux",
    "uv",
    "yarn",
]);

const INTERPRETER_SHELL_COMMANDS = new Set([
    "bun",
    "deno",
    "node",
    "python",
    "python2",
    "python3",
    "ruby",
    "tsx",
]);

const WRAPPER_SHELL_COMMANDS = new Set([
    "command",
    "doas",
    "env",
    "exec",
    "nice",
    "nohup",
    "pace",
    "stdbuf",
    "sudo",
    "time",
    "timeout",
    "xvfb-run",
]);

const SHELL_RESERVED_WORDS = new Set([
    "case",
    "coproc",
    "do",
    "done",
    "elif",
    "else",
    "esac",
    "fi",
    "for",
    "function",
    "if",
    "in",
    "select",
    "then",
    "time",
    "until",
    "while",
]);

const SHELL_KEYWORDS_EXPECTING_COMMAND = new Set([
    "coproc",
    "do",
    "elif",
    "else",
    "function",
    "if",
    "then",
    "time",
    "until",
    "while",
]);

const BOOLEAN_LONG_FLAGS = new Set([
    "all",
    "dry-run",
    "force",
    "foreground",
    "help",
    "json",
    "preserve-status",
    "quiet",
    "verbose",
    "version",
    "yes",
]);

const VALUE_SHORT_FLAGS = new Set(["c", "C", "f", "I", "m", "n", "o", "p", "t", "u"]);

const VALUE_SINGLE_DASH_LONG_FLAGS = new Set([
    "depth",
    "exec",
    "group",
    "maxdepth",
    "mindepth",
    "mtime",
    "name",
    "path",
    "size",
    "type",
    "user",
]);

const initialShellHighlightState: ShellHighlightState = {
    expectsCommand: true,
    expectsRedirectTarget: false,
    expectingFlagValue: false,
    commandKind: "generic",
    sawScriptOperand: false,
    subcommandSeen: false,
};

const SHELL_LINE_COLORS: readonly ThemeColor[] = [
    "dim",
    "syntaxFunction",
    "syntaxKeyword",
    "syntaxOperator",
    "syntaxString",
    "syntaxVariable",
    "toolTitle",
];

const MAX_CACHED_SHELL_LINES = 4096;
const MAX_CACHED_SHELL_LINE_LENGTH = 2048;
const MAX_CACHED_HEREDOC_SOURCES = 256;
let shellLineCache: { readonly style: string; readonly lines: Map<string, string> } | undefined;
const heredocRowsCache = new Map<string, ReadonlySet<number>>();

function shellLineStyle(theme: GlowupRenderTheme): string {
    const colors = SHELL_LINE_COLORS.map((color) => theme.fg(color, "x"));
    colors.push(instructionPathText(theme, "x"), String(configuredRenderingAppearanceVersion()));
    return colors.join("\0");
}

// Shell lines repeat across widths, render passes, and calls; their colors depend only on
// the line and the theme colors, so cached lines are reused while those colors hold.
function shellLineHighlighter(theme: GlowupRenderTheme): (line: string) => string {
    const style = shellLineStyle(theme);
    if (shellLineCache?.style !== style) shellLineCache = { style, lines: new Map() };

    const lines = shellLineCache.lines;
    return (line) => {
        if (line.length > MAX_CACHED_SHELL_LINE_LENGTH) return highlightShellLine(theme, line);

        const cached = lines.get(line);
        if (cached !== undefined) {
            lines.delete(line);
            lines.set(line, cached);
            return cached;
        }

        if (lines.size >= MAX_CACHED_SHELL_LINES) {
            const oldest = lines.keys().next().value;
            if (oldest !== undefined) lines.delete(oldest);
        }

        const highlighted = highlightShellLine(theme, line);
        lines.set(line, highlighted);

        return highlighted;
    };
}

function cachedHeredocBodyRows(source: string): ReadonlySet<number> {
    const cached = heredocRowsCache.get(source);
    if (cached !== undefined) return cached;

    if (heredocRowsCache.size >= MAX_CACHED_HEREDOC_SOURCES) {
        const oldest = heredocRowsCache.keys().next().value;
        if (oldest !== undefined) heredocRowsCache.delete(oldest);
    }

    const rows = heredocBodyRows(source);
    heredocRowsCache.set(source, rows);

    return rows;
}

function highlightShellLine(theme: GlowupRenderTheme, line: string): string {
    const commentStart = shellCommentStart(line);
    const shellPart = commentStart === undefined ? line : line.slice(0, commentStart);
    const commentPart = commentStart === undefined ? "" : line.slice(commentStart);
    let state = initialShellHighlightState;
    const highlightedShell = tokenizeShellLine(shellPart)
        .map((token) => {
            const result = styleShellToken(theme, token, state);
            state = result.state;
            return result.styled;
        })
        .join("");

    return `${highlightedShell}${commentPart.length === 0 ? "" : dim(theme, commentPart)}`;
}

function projectLinearHighlight(
    source: string,
    code: string,
    highlighted: string,
    span: SourceSpan,
    start: number,
    end: number,
): string | undefined {
    let result = "";
    let pending = "";
    let cursor = start;
    let index = 0;
    let codeIndex = 0;
    while (index < highlighted.length) {
        const sgrEnd = sgrSequenceEnd(highlighted, index);
        if (sgrEnd !== undefined) {
            pending += highlighted.slice(index, sgrEnd);
            index = sgrEnd;
            continue;
        }

        let next = highlighted.indexOf("\u001b", index + 1);
        while (next >= 0 && sgrSequenceEnd(highlighted, next) === undefined)
            next = highlighted.indexOf("\u001b", next + 1);

        if (next < 0) next = highlighted.length;

        const text = highlighted.slice(index, next);
        if (!code.startsWith(text, codeIndex)) return undefined;

        const rawStart = span.start + codeIndex;
        if (rawStart >= source.length) return result + pending;

        const length = Math.min(text.length, source.length - rawStart);
        result +=
            source.slice(cursor, rawStart) + pending + source.slice(rawStart, rawStart + length);
        pending = "";
        cursor = rawStart + length;
        codeIndex += length;

        if (length < text.length) return result;

        index = next;
    }

    if (end <= source.length && codeIndex !== code.length && code.slice(codeIndex) !== "\n")
        return undefined;

    return result + pending + source.slice(cursor, end);
}

function projectHighlightedSource(
    source: string,
    program: EmbeddedProgram,
    highlighted: string,
    parent: EmbeddedProgram | undefined,
): string | undefined {
    let characters = program.characters;
    let start = program.start;
    let endPosition = program.end;
    if (parent !== undefined) {
        characters = program.localCharacters;
        start = program.localStart;
        endPosition = program.localEnd;
    }

    if (characters === undefined || (characters.at(-1)?.to ?? 0) !== program.code.length)
        return undefined;

    const span = characters[0];
    if (
        characters.length === 1 &&
        span?.from === 0 &&
        span.to === program.code.length &&
        span.end - span.start === program.code.length &&
        !program.code.includes("\r")
    )
        return projectLinearHighlight(source, program.code, highlighted, span, start, endPosition);

    let result = "";
    let pending = "";
    let cursor = start;
    let codeIndex = 0;
    for (let index = 0; index < highlighted.length; index++) {
        const end = sgrSequenceEnd(highlighted, index);
        if (end !== undefined) {
            pending += highlighted.slice(index, end);
            index = end - 1;
            continue;
        }

        let consumed = 1;
        if (highlighted[index] === "\n" && program.code[codeIndex] === "\r") {
            if (program.code[codeIndex + 1] === "\n") consumed = 2;
        } else if (highlighted[index] !== program.code[codeIndex]) return undefined;

        const character = sourceCharacterAt(characters, codeIndex);
        const last = sourceCharacterAt(characters, codeIndex + consumed - 1);

        codeIndex += consumed;

        if (character === undefined || last === undefined) return undefined;
        if (character.start >= source.length) return result + pending;

        if (last.end > cursor) {
            result +=
                source.slice(cursor, character.start) +
                pending +
                source.slice(Math.max(cursor, character.start), last.end);
            pending = "";
            cursor = last.end;
        }
    }

    if (
        endPosition <= source.length &&
        codeIndex !== program.code.length &&
        !["\n", "\r", "\r\n"].includes(program.code.slice(codeIndex))
    )
        return undefined;

    return result + pending + source.slice(cursor, endPosition);
}

type EmbeddedInlineHighlightRow = {
    readonly start: number;
    readonly end: number;
    readonly highlighted: string;
};

function embeddedInlineHighlightRows(
    lines: ReadonlyArray<string>,
    theme: GlowupRenderTheme,
    programs: readonly EmbeddedProgram[],
    parent: EmbeddedProgram | undefined,
    childOptions: (key: string, source: string) => SyntaxHighlightOptions,
): ReadonlyMap<number, ReadonlyArray<EmbeddedInlineHighlightRow>> {
    const source = lines.join("\n");
    const scripts = programs.filter((program) => program.parent === parent && !program.expandable);
    if (scripts.length === 0) return new Map();

    const lineStarts: number[] = [0];
    for (let index = 0; index < source.length; index += 1) {
        if (source[index] === "\n") lineStarts.push(index + 1);
    }

    const rows = new Map<number, EmbeddedInlineHighlightRow[]>();
    for (const script of scripts) {
        let start = script.start;
        let end = script.end;
        if (parent !== undefined) {
            start = script.localStart;
            end = script.localEnd;
        }

        if (start >= source.length) continue;

        let decoded: string[];
        if (script.language === "bash") {
            let code = script.code;
            let characters = script.characters;
            if (parent !== undefined) characters = script.localCharacters;

            if (end > source.length && characters !== undefined) {
                let low = 0;
                let high = code.length;
                while (low < high) {
                    const middle = Math.floor((low + high) / 2);
                    const character = sourceCharacterAt(characters, middle);
                    if (character === undefined || character.start >= source.length) high = middle;
                    else low = middle + 1;
                }

                code = code.slice(0, low);
            }

            decoded = highlightBashScriptPreviewLines(
                code.split("\n"),
                theme,
                programs,
                script,
                childOptions,
            );
        } else
            decoded = highlightSyntaxCode(
                script.code,
                script.language,
                childOptions(programKey(script, programs), script.code),
            );

        let projected: string | undefined;
        const raw = source.slice(start, end);
        if (script.language === "bash" && raw === script.code) projected = decoded.join("\n");
        else if (
            script.language === "bash" &&
            raw.length >= 2 &&
            raw.slice(1, -1) === script.code &&
            (raw.startsWith("'") || raw.startsWith('"'))
        )
            projected = raw[0] + decoded.join("\n") + raw.at(-1);
        else projected = projectHighlightedSource(source, script, decoded.join("\n"), parent);

        if (projected === undefined) continue;

        const highlightedLines = wrapTextWithAnsi(projected, Number.POSITIVE_INFINITY);
        let absoluteStart = start;
        let lineIndex = 0;

        for (const highlighted of highlightedLines) {
            if (absoluteStart >= end) break;

            while (
                lineIndex + 1 < lineStarts.length &&
                (lineStarts[lineIndex + 1] ?? Number.POSITIVE_INFINITY) <= absoluteStart
            ) {
                lineIndex += 1;
            }

            const lineStart = lineStarts[lineIndex];
            if (lineStart === undefined) break;

            const newline = source.indexOf("\n", absoluteStart);
            const absoluteEnd = newline < 0 || newline > end ? end : newline;
            const lineRows = rows.get(lineIndex) ?? [];
            lineRows.push({
                start: absoluteStart - lineStart,
                end: absoluteEnd - lineStart,
                highlighted,
            });
            rows.set(lineIndex, lineRows);
            absoluteStart = absoluteEnd + 1;
        }
    }

    return rows;
}

function highlightShellLineWithEmbeddedCode(
    highlightLine: (line: string) => string,
    line: string,
    rows: ReadonlyArray<EmbeddedInlineHighlightRow> | undefined,
    literal: boolean,
): string {
    const highlight = (text: string): string => {
        if (literal) return text;
        return highlightLine(text);
    };
    if (rows === undefined || rows.length === 0) return highlight(line);

    const highlighted: string[] = [];
    let cursor = 0;
    for (const row of rows) {
        highlighted.push(highlight(line.slice(cursor, row.start)));
        highlighted.push(row.highlighted);
        cursor = row.end;
    }

    highlighted.push(highlight(line.slice(cursor)));

    return highlighted.join("");
}

function highlightBashScriptPreviewLines(
    lines: ReadonlyArray<string>,
    theme: GlowupRenderTheme,
    programs: readonly EmbeddedProgram[],
    parent: EmbeddedProgram | undefined,
    childOptions: (key: string, source: string) => SyntaxHighlightOptions,
): string[] {
    const embeddedRows = embeddedInlineHighlightRows(lines, theme, programs, parent, childOptions);
    const literalRows = cachedHeredocBodyRows(lines.join("\n"));
    const highlightLine = shellLineHighlighter(theme);

    return lines.map((line, lineIndex) => {
        if (isPreviewMetaLine(line)) return line;
        return highlightShellLineWithEmbeddedCode(
            highlightLine,
            line,
            embeddedRows.get(lineIndex),
            literalRows.has(lineIndex),
        );
    });
}

function scheduleScriptPreviewSyntaxLoad(
    invocation: ScriptInvocation,
    invalidate: (() => void) | undefined,
): void {
    if (invocation.language === "bash") return;

    scheduleCodeOutputSyntaxLoad({ language: invocation.language }, invalidate, invocation.code);
}

function visibleBashPrefix(
    source: string,
    width: number,
    rows: number,
    hiddenLines: ReadonlySet<number>,
): string {
    let end = 0;
    let row = 0;
    let line = 0;
    let column = 0;
    const contentWidth = Math.max(1, width - 6);

    for (const character of graphemes(source)) {
        if (character === "\n" || character === "\r\n" || character === "\r") {
            if (!hiddenLines.has(line)) row++;
            line++;
            column = 0;
        } else if (hiddenLines.has(line)) {
            column = 0;
        } else {
            const cells = visibleWidth(character);
            if (column > 0 && column + cells > contentWidth) {
                row++;
                column = 0;
            }

            column += cells;
        }

        if (row > rows) break;

        end += character.length;
    }

    return source.slice(0, end);
}

function collapsedScriptPreview(
    invocation: ScriptInvocation,
    maxCodePreviewLines: number,
    showPrologueOmission: boolean,
    profile?: ScriptFormatterProfile,
): ScriptPreview {
    if (
        invocation.language === "bash" ||
        profile?.kind === "bash" ||
        profile?.kind === "awk" ||
        profile?.kind === "jq"
    )
        return { code: invocation.code };

    const threshold = importOmissionThreshold(profile, maxCodePreviewLines);
    if (threshold === undefined) return { code: invocation.code };

    if (trimEdgeBlankLines(invocation.code.split("\n")).length <= threshold) {
        return { code: invocation.code };
    }

    const omission = omitLeadingImportPrologue(invocation.code, invocation.language, threshold);
    if (omission === undefined) return { code: invocation.code };

    return {
        code: omission.code,
        omittedLines: omission.omittedLines,
        ...(showPrologueOmission && {
            omissionMarker: `… ${omission.omittedLines} import/setup lines omitted`,
        }),
    };
}

function scriptPreviewForRender(
    invocation: ScriptInvocation,
    expanded: boolean,
    maxCodePreviewLines: number,
    showPrologueOmission: boolean,
    profile?: ScriptFormatterProfile,
): ScriptPreview {
    if (expanded) {
        return { code: invocation.code };
    }

    return collapsedScriptPreview(invocation, maxCodePreviewLines, showPrologueOmission, profile);
}

function promptDuration(
    theme: GlowupRenderTheme,
    state: GlowupCallState,
    durationMs: number | undefined,
): string | undefined {
    if (state === "running") return undefined;

    const duration = formatCallDuration(durationMs);
    if (duration === undefined) return undefined;
    if (state === "error") return red(theme, duration);

    return muted(theme, duration);
}

function appendRightAligned(rows: string[], text: string | undefined, width: number): string[] {
    const first = rows[0];
    if (text === undefined || first === undefined) return rows;

    const padding = width - visibleWidth(first) - visibleWidth(text) - 1;
    if (padding < 1) return rows;

    return [`${first}${" ".repeat(padding)}${text} `, ...rows.slice(1)];
}

export type ScriptCallRenderOptions = {
    readonly state: GlowupCallState;
    readonly expanded: boolean;
    readonly maxCodePreviewLines?: number;
    readonly showPrologueOmission?: boolean;
    readonly invalidate?: () => void;
    readonly lastComponent?: Component | undefined;
    readonly onContentWidth?: (contentWidth: number, renderWidth: number) => void;
    readonly profile?: ScriptFormatterProfile;
    readonly profileFor?: (language: string) => ScriptFormatterProfile | undefined;
    readonly embeddedPrograms?: EmbeddedProgramLookup;
    readonly logicalSource?: string;
    readonly syntaxPredecessor?: () => void;
    readonly formatObservation?: () => ComponentFormat | undefined;
    readonly signal?: AbortSignal;
    readonly durationMs?: number | undefined;
    readonly background?: boolean | undefined;
    readonly label?: string | undefined;
};

/** Renders a Bash call as a `$` prompt: the launcher (or first code line) beside `$`, code below. */
export function renderScriptCall(
    theme: GlowupRenderTheme,
    invocation: ScriptInvocation,
    options: ScriptCallRenderOptions,
): Component {
    const { lastComponent, ...renderOptions } = options;

    return createSyntaxComponent(
        lastComponent,
        renderOptions.invalidate,
        (invalidate, previous) => {
            let retained: EmbeddedPreviewState | undefined;
            if (previous !== undefined) retained = embeddedPreviewStates.get(previous);

            const embedded: EmbeddedPreviewState = { source: invocation.code, programs: [] };

            // Retain only spans whose shell interpretation cannot change at the
            // append boundary while the worker analyzes the new suffix.
            if (invocation.language === "bash" && retained !== undefined)
                embedded.programs = retainedEmbeddedPrograms(retained, invocation.code);

            const component = createScriptCallComponent(
                theme,
                invocation,
                {
                    ...renderOptions,
                    invalidate,
                },
                embedded,
            );
            const observed: Component = {
                render(width) {
                    const lines = component.render(width);
                    const observation = renderOptions.formatObservation?.();
                    if (observation !== undefined) observeComponentFormat(invalidate, observation);
                    return lines;
                },
                invalidate() {
                    component.invalidate();
                },
            };

            const script: Component = {
                render(width) {
                    return renderSyntaxComponent(observed, invalidate, width);
                },
                invalidate() {
                    observed.invalidate();
                },
            };

            embeddedPreviewStates.set(script, embedded);

            return script;
        },
        renderOptions.logicalSource ?? invocation.code,
    );
}

const MINIMUM_PROMPT_CODE_WIDTH = 12;

function createScriptCallComponent(
    theme: GlowupRenderTheme,
    invocation: ScriptInvocation,
    options: Omit<ScriptCallRenderOptions, "lastComponent">,
    embedded: EmbeddedPreviewState,
): Component {
    const expanded = options.expanded;
    const state = options.state;
    const maxCodePreviewLines = options.maxCodePreviewLines ?? 8;
    const showPrologueOmission = options.showPrologueOmission ?? false;
    const retained = invocation;
    const prepared = getPreparedScriptSyntax(retained);
    const ownerOptions = childHighlights.optionsFor(options.invalidate, options.signal);
    const childOptions = (key: string, source: string): SyntaxHighlightOptions => {
        const child = ownerOptions(key, source);
        const ready = prepared?.children.get(key);
        if (ready?.source === source && child.invalidate !== undefined)
            ready.syntax.adopt(child.invalidate);

        childHighlights.inheritReady(
            options.syntaxPredecessor,
            child.invalidate,
            key,
            source,
            options.signal,
        );

        return child;
    };

    let syntaxOptions: SyntaxHighlightOptions = {
        invalidate: options.invalidate,
        ...(options.signal !== undefined && { signal: options.signal }),
    };
    if (retained.language !== "bash") {
        syntaxOptions = childOptions("standalone", retained.code);
        if (syntaxOptions.invalidate !== undefined)
            prepared?.standalone?.adopt(syntaxOptions.invalidate);
    }

    const sourceOwner = {};
    if (options.invalidate !== undefined) sourceOwners.set(options.invalidate, sourceOwner);

    const schedulePrograms = (current: readonly EmbeddedProgram[]): void => {
        if (current.length === 0) return;

        let index = 0;
        const next = (): void => {
            if (options.signal?.aborted === true) return;
            if (
                options.invalidate !== undefined &&
                sourceOwners.get(options.invalidate) !== sourceOwner
            )
                return;
            if (
                options.embeddedPrograms?.isCurrent !== undefined &&
                !options.embeddedPrograms.isCurrent(retained.code, current)
            )
                return;

            const program = current[index++];
            if (program === undefined) return;

            if (!program.expandable)
                highlightSyntaxCode(
                    program.code,
                    program.language,
                    childOptions(programKey(program, current), program.code),
                );

            if (index < current.length) setImmediate(next);
        };

        setImmediate(next);
    };

    let programs = prepared?.programs ?? embedded.programs;
    if (retained.language === "bash") {
        if (options.embeddedPrograms === undefined)
            programs = extractEmbeddedPrograms(retained.code);
        else programs = options.embeddedPrograms(retained.code, options.invalidate) ?? programs;
    }

    embedded.programs = programs;

    const retainProgramOwners = (): void => {
        const keys = new Set(
            programs
                .filter((program) => !program.expandable)
                .map((program) => programKey(program, programs)),
        );
        if (retained.language !== "bash") keys.add("standalone");
        childHighlights.retain(options.invalidate, keys);
    };

    retainProgramOwners();

    scheduleScriptPreviewSyntaxLoad(retained, syntaxOptions.invalidate);
    schedulePrograms(programs);

    return makeComponent((width) => {
        if (retained.language === "bash" && options.embeddedPrograms !== undefined) {
            const available = options.embeddedPrograms(retained.code, options.invalidate);
            if (available !== undefined && available !== programs) {
                programs = available;
                embedded.programs = programs;
                retainProgramOwners();
                scheduleScriptPreviewSyntaxLoad(retained, syntaxOptions.invalidate);
                schedulePrograms(programs);
            }
        }

        let promptPrefix = `${renderShellPrompt(theme, state)} `;
        if (options.label !== undefined)
            promptPrefix = `${theme.bold(options.label)} ${promptPrefix}`;

        const linePrefix = "  ";
        const continuationPrefix = "    ";
        const background = options.background === true;

        // A background call returns as soon as its job starts, so its duration says nothing.
        let annotation: string | undefined;
        if (!background) annotation = promptDuration(theme, state, options.durationMs);

        // nf-cod-debug_continue_small (U+EBE0), used for Continue in Background.
        const marker = muted(theme, "\uEBE0");
        if (background) {
            if (annotation === undefined) annotation = marker;
            else annotation = `${marker} ${annotation}`;
        }

        let annotationReserve = 0;
        if (annotation !== undefined) annotationReserve = visibleWidth(annotation) + 2;

        if (width - annotationReserve < MINIMUM_PROMPT_CODE_WIDTH) {
            annotation = undefined;
            annotationReserve = 0;

            // Keep the execution-mode marker when duration and code cannot coexist.
            // Below eight cells, leave the prompt/continuation prefixes room to render.
            if (background && width >= 8) {
                annotation = marker;
                annotationReserve = visibleWidth(marker) + 2;
            }
        }

        const rendered: string[] = [];
        if (retained.launcher !== undefined) {
            rendered.push(
                ...wrapSinglePhysicalLineWithContinuation(
                    shellLineHighlighter(theme)(retained.launcher),
                    width - annotationReserve,
                    promptPrefix,
                    continuationPrefix,
                ),
            );
        }

        const codeStartsOnPromptRow = retained.launcher === undefined;
        const preview = scriptPreviewForRender(
            retained,
            expanded,
            maxCodePreviewLines,
            showPrologueOmission,
            options.profile,
        );

        if (preview.code.length === 0) {
            if (codeStartsOnPromptRow) rendered.push(promptPrefix.trimEnd());

            return appendRightAligned(rendered, annotation, width);
        }

        let visibleCode = preview.code;
        let hiddenLines: ReadonlySet<number> = new Set();
        if (!expanded && retained.language === "bash") {
            hiddenLines = embeddedImportPrologueRows(
                preview.code,
                programs,
                maxCodePreviewLines,
                options.profileFor,
            );
            visibleCode = visibleBashPrefix(preview.code, width, maxCodePreviewLines, hiddenLines);
        }

        let viewClipped = visibleCode.length < preview.code.length;
        let fullLines = visibleCode.split("\n");
        let fullHighlighted: string[];
        if (retained.language === "bash") {
            fullHighlighted = highlightBashScriptPreviewLines(
                fullLines,
                theme,
                programs,
                undefined,
                childOptions,
            );
            if (hiddenLines.size > 0) {
                const shownLines: string[] = [];
                const shownHighlighted: string[] = [];
                for (const [index, line] of fullLines.entries()) {
                    if (hiddenLines.has(index)) {
                        if (!showPrologueOmission || hiddenLines.has(index - 1)) continue;

                        let count = 1;
                        while (hiddenLines.has(index + count)) count++;
                        const marker = `… ${count} import/setup lines omitted`;
                        shownLines.push(marker);
                        shownHighlighted.push(marker);
                        continue;
                    }

                    shownLines.push(line);
                    shownHighlighted.push(fullHighlighted[index] ?? line);
                }

                fullLines = shownLines;
                fullHighlighted = shownHighlighted;
            }
        } else {
            fullHighlighted = highlightSyntaxCode(
                retained.code,
                retained.language,
                syntaxOptions,
            ).slice(preview.omittedLines ?? 0);
        }

        if (preview.omissionMarker !== undefined) {
            fullLines = [preview.omissionMarker, ...fullLines];
            fullHighlighted = [preview.omissionMarker, ...fullHighlighted];
        }

        if (!expanded || options.profile === undefined) {
            let start = 0;
            let end = fullLines.length;
            while (start < end && (fullLines[start] ?? "").trim().length === 0) start++;
            while (end > start && (fullLines[end - 1] ?? "").trim().length === 0) end--;
            fullHighlighted = fullHighlighted.slice(start, end);
        }

        if (!expanded) {
            const columns = Math.max(1, width - 6) * (maxCodePreviewLines + 1);

            if (fullHighlighted.length > maxCodePreviewLines + 1) viewClipped = true;

            fullHighlighted = fullHighlighted.slice(0, maxCodePreviewLines + 1).map((line) => {
                const clipped = fitToWidth(line, columns, "");
                if (clipped.length < line.length) viewClipped = true;
                return clipped;
            });
        }

        const collapsedPreview = expanded
            ? undefined
            : collapsedPreviewLinesFromText(
                  fullHighlighted.join("\n"),
                  maxCodePreviewLines,
                  "head",
              );
        const highlighted =
            collapsedPreview?.empty === true
                ? [""]
                : collapsedPreview === undefined
                  ? fullHighlighted
                  : collapsedPreview.lines;

        options.onContentWidth?.(Math.max(1, width - visibleWidth(continuationPrefix)), width);

        const wrappedLines = highlighted.map((line, index) => {
            const meta = isPreviewMetaLine(line);
            const styled = meta ? muted(theme, line) : line;
            const onPromptRow = codeStartsOnPromptRow && index === 0;
            return {
                meta,
                wrapped: wrapSinglePhysicalLineWithContinuation(
                    styled,
                    onPromptRow ? width - annotationReserve : width,
                    onPromptRow ? promptPrefix : linePrefix,
                    continuationPrefix,
                ),
            };
        });
        const hasTailOmission = highlighted.some(
            (line) => isPreviewMetaLine(line) && !line.includes("import/setup lines omitted"),
        );
        const totalContentRows = wrappedLines
            .filter((line) => !line.meta)
            .reduce((rows, line) => rows + line.wrapped.length, 0);
        if (
            expanded ||
            (!viewClipped && !hasTailOmission && totalContentRows <= maxCodePreviewLines + 1)
        ) {
            return appendRightAligned(
                [...rendered, ...wrappedLines.flatMap((line) => line.wrapped)],
                annotation,
                width,
            );
        }

        let contentRows = 0;
        let shownLines = 0;
        let softWrapTruncated = false;
        for (const { meta, wrapped } of wrappedLines) {
            if (meta) {
                rendered.push(...wrapped);
                continue;
            }

            const remainingRows = Math.max(0, maxCodePreviewLines - contentRows);
            if (wrapped.length <= remainingRows) {
                rendered.push(...wrapped);
                contentRows += wrapped.length;
                shownLines++;
                continue;
            }

            rendered.push(...wrapped.slice(0, remainingRows));
            softWrapTruncated = remainingRows > 0;
            break;
        }

        if (softWrapTruncated || (viewClipped && !hasTailOmission)) {
            let marker = "… preview truncated";
            if (!softWrapTruncated) {
                const content = preview.code.trim();
                let lines = 1;
                for (let at = content.indexOf("\n"); at >= 0; at = content.indexOf("\n", at + 1))
                    lines++;

                const omitted = Math.max(0, lines - hiddenLines.size - shownLines);
                if (omitted > 0) marker = `… +${omitted} lines`;
            }

            rendered.push(
                ...wrapSinglePhysicalLineWithContinuation(
                    muted(theme, marker),
                    width,
                    linePrefix,
                    continuationPrefix,
                ),
            );
        }

        return appendRightAligned(rendered, annotation, width);
    });
}

function tokenizeShellLine(line: string): string[] {
    if (line.length === 0) {
        return [];
    }

    const gapTokens = (text: string): string[] =>
        text.match(
            /(?:\d+)?(?:<<-|<<<|<<|>>|<>|<&|>&|>\||[<>])|&>>|&>|&&|\|\||\[\[|\]\]|[|;&{}!]|\s+|[^\s|;&<>{}!]+/gu,
        ) ?? [];

    const tokens: string[] = [];
    let cursor = 0;
    for (const word of shellWords(line)) {
        if (word.pos < cursor) continue;
        tokens.push(...gapTokens(line.slice(cursor, word.pos)), word.text);
        cursor = word.end;
    }

    tokens.push(...gapTokens(line.slice(cursor)));

    return tokens;
}

function shellCommentStart(line: string): number | undefined {
    let quote: '"' | "'" | undefined;
    let escaped = false;
    for (let index = 0; index < line.length; index += 1) {
        const char = line[index];

        if (escaped) {
            escaped = false;
            continue;
        }

        if (char === "\\" && quote !== "'") {
            escaped = true;
            continue;
        }

        if (quote !== undefined) {
            if (char === quote) {
                quote = undefined;
            }
            continue;
        }

        if (char === '"' || char === "'") {
            quote = char;
            continue;
        }

        if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
            return index;
        }
    }

    return undefined;
}

function shellCommandName(token: string): string {
    const normalized = token.replace(/^.*\//u, "");
    return normalized.toLowerCase();
}

function shellCommandKind(token: string): ShellCommandKind {
    const commandName = shellCommandName(token);
    if (INTERPRETER_SHELL_COMMANDS.has(commandName)) {
        return "interpreter";
    }

    if (SUBCOMMAND_SHELL_COMMANDS.has(commandName)) {
        return "subcommands";
    }

    if (isScriptLikeShellWord(token)) {
        return "script";
    }

    return "generic";
}

function isShellWrapperCommand(token: string): boolean {
    return WRAPPER_SHELL_COMMANDS.has(shellCommandName(token));
}

function isQuotedShellString(token: string): boolean {
    return (
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"))
    );
}

function isScriptLikeShellWord(token: string): boolean {
    return /\.(?:cjs|cts|js|jsx|mjs|mts|py|rb|sh|ts|tsx)$/iu.test(token);
}

function isPathLikeShellWord(token: string): boolean {
    if (/^[a-z][a-z\d+.-]*:\/\//iu.test(token) || /[\r\n]/u.test(token)) return false;

    return (
        token === "." ||
        token === ".." ||
        token.startsWith("/") ||
        token.startsWith("./") ||
        token.startsWith("../") ||
        token.startsWith("~/") ||
        token.includes("/") ||
        /^[^\s:]+:.+\//u.test(token) ||
        /\.(?:cjs|conf|cts|env|js|json|jsx|lock|log|md|mjs|mts|py|rb|sh|toml|ts|tsx|txt|yaml|yml)$/iu.test(
            token,
        )
    );
}

function isShellFlagToken(token: string): boolean {
    return /^--[A-Za-z0-9][\w-]*(?:=.*)?$/u.test(token) || /^-[A-Za-z0-9][\w-]*$/u.test(token);
}

function styleShellFlagToken(theme: GlowupRenderTheme, token: string): string {
    const equalsIndex = token.indexOf("=");
    if (token.startsWith("--") && equalsIndex > 2) {
        const value = token.slice(equalsIndex + 1);
        return `${shellFlag(theme, token.slice(0, equalsIndex))}${shellOperator(theme, "=")}${shellValue(theme, value)}`;
    }

    return shellFlag(theme, token);
}

function shellPart(theme: GlowupRenderTheme, part: WordPart, quoted: boolean): string {
    switch (part.type) {
        case "SingleQuoted":
        case "AnsiCQuoted":
            return shellString(theme, part.text);
        case "DoubleQuoted":
        case "LocaleString": {
            let openingLength = 1;
            if (part.type === "LocaleString") openingLength = 2;

            const childrenLength = part.parts.reduce(
                (length, child) => length + child.text.length,
                0,
            );

            return `${shellString(theme, part.text.slice(0, openingLength))}${part.parts.map((child) => shellPart(theme, child, true)).join("")}${shellString(theme, part.text.slice(openingLength + childrenLength))}`;
        }
        case "SimpleExpansion":
        case "ParameterExpansion":
        case "CommandExpansion":
        case "ArithmeticExpansion":
            return theme.fg("syntaxVariable", part.text);
        case "BraceExpansion":
        case "ExtendedGlob":
        case "Literal":
        case "ProcessSubstitution":
            break;
    }

    if (quoted) return shellString(theme, part.text);
    return shellText(theme, part.text);
}

// Bash expands a leading `~` only in an unquoted word, so only those words may show it.
function shellPathText(theme: GlowupRenderTheme, token: string): string {
    if (isInstructionFilePath(token)) return instructionPathText(theme, collapseHome(token));
    return shellText(theme, collapseHome(token));
}

function tildeExpandingShellValue(theme: GlowupRenderTheme, token: string): string {
    if (!/["'`$\\]/u.test(token) && isPathLikeShellWord(token)) return shellPathText(theme, token);
    return shellValue(theme, token);
}

function shellValue(theme: GlowupRenderTheme, token: string): string {
    try {
        const command = parse(`: ${token}`).commands[0]?.command;
        if (command?.type === "Command") {
            const parts = command.suffix[0]?.parts;
            if (parts !== undefined)
                return parts.map((part) => shellPart(theme, part, false)).join("");
        }
    } catch (cause: unknown) {
        recordRenderError("bash.highlight-shell-word", cause);
        return shellText(theme, token);
    }

    return shellText(theme, token);
}

function shellFlagConsumesValue(token: string): boolean {
    if (token.includes("=")) {
        return false;
    }

    const longFlag = /^--(?<name>[A-Za-z0-9][\w-]*)$/u.exec(token)?.groups?.name;
    if (longFlag !== undefined) {
        return !BOOLEAN_LONG_FLAGS.has(longFlag);
    }

    const singleDashLongFlag = /^-(?<name>[A-Za-z][\w-]{1,})$/u.exec(token)?.groups?.name;
    if (singleDashLongFlag !== undefined) {
        return VALUE_SINGLE_DASH_LONG_FLAGS.has(singleDashLongFlag);
    }

    const shortFlag = /^-(?<name>[A-Za-z])$/u.exec(token)?.groups?.name;
    return shortFlag !== undefined && VALUE_SHORT_FLAGS.has(shortFlag);
}

function shellStateAfterOperand(state: ShellHighlightState): ShellHighlightState {
    return {
        ...state,
        expectsCommand: false,
        expectingFlagValue: false,
        sawScriptOperand: state.sawScriptOperand || state.commandKind === "interpreter",
    };
}

function shellFlagValueConsumed(state: ShellHighlightState, token: string): boolean {
    if (state.wrapper === "timeout" && /^-[ks]$/u.test(token)) return true;
    return shellFlagConsumesValue(token);
}

function shouldStyleShellSubcommand(state: ShellHighlightState, token: string): boolean {
    if (state.subcommandSeen || isPathLikeShellWord(token) || isQuotedShellString(token)) {
        return false;
    }

    if (state.commandKind === "interpreter") {
        return state.sawScriptOperand;
    }

    return state.commandKind === "script" || state.commandKind === "subcommands";
}

function styleShellToken(
    theme: GlowupRenderTheme,
    token: string,
    state: ShellHighlightState,
): ShellTokenStyleResult {
    if (/^\s+$/.test(token)) {
        return { styled: token, state };
    }

    if (/^(?:\d+)?(?:<<-|<<<|<<|>>|<>|<&|>&|>\||[<>])$|^&>>?$/u.test(token)) {
        return {
            styled: shellOperator(theme, token),
            state: { ...state, expectsRedirectTarget: true },
        };
    }

    if (state.expectsRedirectTarget) {
        return {
            styled: tildeExpandingShellValue(theme, token),
            state: { ...state, expectsRedirectTarget: false },
        };
    }

    if (["|", "||", "&&", "&", ";", "{", "}", "!", "[[", "]]"].includes(token)) {
        return { styled: shellOperator(theme, token), state: initialShellHighlightState };
    }

    if (SHELL_RESERVED_WORDS.has(token)) {
        return {
            styled: shellKeyword(theme, token),
            state: SHELL_KEYWORDS_EXPECTING_COMMAND.has(token)
                ? initialShellHighlightState
                : { ...initialShellHighlightState, expectsCommand: false },
        };
    }

    if (isShellFlagToken(token)) {
        return {
            styled: styleShellFlagToken(theme, token),
            state: {
                ...state,
                expectingFlagValue: shellFlagValueConsumed(state, token),
            },
        };
    }

    if (state.expectingFlagValue && state.wrapper !== undefined && state.expectsCommand) {
        return {
            styled: tildeExpandingShellValue(theme, token),
            state: { ...state, expectingFlagValue: false },
        };
    }

    if (state.expectingTimeoutDuration === true && state.expectsCommand) {
        return {
            styled: shellValue(theme, token),
            state: { ...state, expectingTimeoutDuration: false },
        };
    }

    if (state.expectingFlagValue) {
        return {
            styled: tildeExpandingShellValue(theme, token),
            state: shellStateAfterOperand(state),
        };
    }

    const assignment = /^(?<name>[A-Za-z_][A-Za-z0-9_]*)(?<operator>\+?=)/u.exec(token);
    if (assignment?.groups !== undefined) {
        return {
            styled: `${theme.fg("syntaxVariable", assignment.groups.name ?? "")}${shellOperator(theme, assignment.groups.operator ?? "")}${tildeExpandingShellValue(theme, token.slice(assignment[0].length))}`,
            state,
        };
    }

    if (isQuotedShellString(token) || token.includes("$")) {
        return { styled: shellValue(theme, token), state: shellStateAfterOperand(state) };
    }

    if (state.expectsCommand) {
        if (isShellWrapperCommand(token)) {
            const wrapper = shellCommandName(token);
            return {
                styled: shellCommand(theme, token),
                state: {
                    ...initialShellHighlightState,
                    wrapper,
                    expectingTimeoutDuration: wrapper === "timeout",
                },
            };
        }

        let styled = shellCommand(theme, token);
        if (isPathLikeShellWord(token)) styled = shellPathText(theme, token);

        return {
            styled,
            state: {
                expectsCommand: false,
                expectsRedirectTarget: false,
                expectingFlagValue: false,
                commandKind: shellCommandKind(token),
                sawScriptOperand: false,
                subcommandSeen: false,
            },
        };
    }

    if (shouldStyleShellSubcommand(state, token)) {
        return {
            styled: shellCommand(theme, token),
            state: { ...state, expectingFlagValue: false, subcommandSeen: true },
        };
    }

    if (isPathLikeShellWord(token))
        return { styled: shellPathText(theme, token), state: shellStateAfterOperand(state) };

    return { styled: shellText(theme, token), state: shellStateAfterOperand(state) };
}
