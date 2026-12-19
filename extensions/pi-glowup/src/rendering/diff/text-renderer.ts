import ansiStyles from "ansi-styles";
import {
    normalizedDiffLineNumber,
    type DiffLineCoordinates,
    parseDiffLine,
    type DiffSection,
} from "./text-diff.ts";
import {
    configuredDiffLineNumberStyle,
    configuredRenderingAppearanceVersion,
    type GlowupRenderTheme,
    muted,
    dim,
    configuredDiffBackgroundStyle,
    configuredDimUnchangedDiffText,
    configuredDiffContentBackgroundAnsi,
    configuredDiffBackgroundAnsi,
    green,
    red,
    pathText,
} from "../theme.ts";
import { changedTextRanges, applyBackgroundToTextRanges } from "./intraline.ts";
import { trimRangeWhitespace, type TextRange } from "./text-ranges.ts";
import {
    asciiStyledWidth,
    fitPrefixedSegment,
    wrapStyledSegments,
    makeComponent,
    wrapPrefixedLine,
    omittedLinesLabel,
    fitToWidth,
    type StyledSegment,
} from "../component.ts";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { expandTerminalTabs } from "../../text-boundaries.ts";
import { strongerDiffBackgroundAnsi } from "./ansi-colors.ts";
import { highlightCodeOutput } from "../syntax/code-component.ts";
import { observeSyntaxHighlightSource, syntaxHighlightingVersion } from "../syntax/highlighter.ts";
import { createSyntaxComponent } from "../syntax/component-owner.ts";
import {
    selectSemanticDiffIndices,
    type SemanticDiffRowKind,
    MUTATION_DIFF_PREVIEW_ROWS,
} from "./preview-selection.ts";
import { formatMutationStats } from "../tool-header.ts";
import { collapseHome } from "../path.ts";
import { RenderedLineCache } from "../rendered-line-cache.ts";

// A mapped sparse input retains holes; consumers treat those like unparsed rows.
type ParsedDiffLine = ReturnType<typeof parseDiffLine> | undefined;

const ANSI_SEQUENCE_PREFIX = ansiStyles.modifier.reset.open.slice(0, 2);
const ROW_BACKGROUND_SAFE_RESET = `${ansiStyles.modifier.bold.close}${ansiStyles.modifier.italic.close}${ansiStyles.modifier.underline.close}${ansiStyles.modifier.strikethrough.close}${ansiStyles.color.close}`;
const DIFF_MARGIN = "    ";
const WHOLE_FILE_MARGIN = " ";

function formatDiffLineNumber(lineNumber: string | number, width: number): string {
    const normalized = normalizedDiffLineNumber(String(lineNumber));
    if (normalized.length === 0) {
        return " ".repeat(Math.max(0, width));
    }

    return normalized.padStart(Math.max(normalized.length, width), " ");
}

function diffLineNumberWidth(
    lines: ReadonlyArray<ParsedDiffLine>,
    coordinates: ReadonlyArray<DiffLineCoordinates | undefined> | undefined,
): number {
    let width = 0;
    for (const [index, parsed] of lines.entries()) {
        if (!parsed || parsed.kind === "ellipsis" || parsed.kind === "omission") {
            continue;
        }

        width = Math.max(width, normalizedDiffLineNumber(parsed.lineNumber).length);

        const rowCoordinates = coordinates?.[index];

        width = Math.max(
            width,
            rowCoordinates?.oldLine === undefined ? 0 : String(rowCoordinates.oldLine).length,
            rowCoordinates?.newLine === undefined ? 0 : String(rowCoordinates.newLine).length,
        );
    }

    return width;
}

function diffLineNumberText(
    kind: "insert" | "delete" | "context",
    lineNumber: string,
    width: number,
    coordinates: DiffLineCoordinates | undefined,
    wholeFile: boolean,
): string {
    if (wholeFile || configuredDiffLineNumberStyle() === "single") {
        return `${formatDiffLineNumber(lineNumber, width)} `;
    }

    const oldLine = coordinates?.oldLine ?? (kind === "insert" ? "" : lineNumber);
    const newLine = coordinates?.newLine ?? (kind === "delete" ? "" : lineNumber);
    return `${formatDiffLineNumber(oldLine, width)} ${formatDiffLineNumber(newLine, width)} `;
}

function changedRangesForDiffLines(
    lines: ReadonlyArray<ParsedDiffLine>,
    selected: ReadonlySet<number> | undefined,
): ReadonlyArray<readonly TextRange[] | undefined> {
    const ranges: Array<readonly TextRange[] | undefined> = Array.from(
        { length: lines.length },
        () => undefined,
    );
    let deletions: Array<{ readonly index: number; readonly content: string }> = [];
    let insertions: Array<{ readonly index: number; readonly content: string }> = [];

    const flush = (): void => {
        const pairCount = Math.max(deletions.length, insertions.length);
        for (let pairIndex = 0; pairIndex < pairCount; pairIndex += 1) {
            const deletion = deletions[pairIndex];
            const insertion = insertions[pairIndex];
            if (
                deletion !== undefined &&
                insertion !== undefined &&
                (selected === undefined ||
                    selected.has(deletion.index) ||
                    selected.has(insertion.index))
            ) {
                const changed = changedTextRanges(deletion.content, insertion.content);
                ranges[deletion.index] = changed.before;
                ranges[insertion.index] = changed.after;
            }
        }

        deletions = [];
        insertions = [];
    };

    for (const [index, parsed] of lines.entries()) {
        if (!parsed || parsed.kind === "ellipsis" || parsed.kind === "omission") {
            flush();
            continue;
        }

        if (parsed.kind === "delete") {
            deletions.push({ index, content: parsed.content });
            continue;
        }

        if (parsed.kind === "insert") {
            insertions.push({ index, content: parsed.content });
            continue;
        }

        flush();
    }

    flush();

    return ranges;
}

function isUnchangedReplacementSide(
    parsed: ParsedDiffLine,
    changedRanges: readonly TextRange[] | undefined,
): boolean {
    return (
        (parsed?.kind === "insert" || parsed?.kind === "delete") &&
        parsed.content.length > 0 &&
        changedRanges?.length === 0
    );
}

function wrapDiffText(
    text: string,
    width: number,
    maxWrappedRows: number | undefined,
): StyledSegment[] {
    if (maxWrappedRows === undefined) {
        return wrapStyledSegments(text, width);
    }

    const boundedText = fitToWidth(text, Math.max(1, width * maxWrappedRows), "…");
    return wrapStyledSegments(boundedText, width).slice(0, maxWrappedRows);
}

type DiffRowRenderOptions = {
    readonly path?: string;
    readonly lineNumberWidth?: number;
    readonly maxWrappedRows?: number;
    readonly highlightedContent?: string;
    readonly changedRanges?: readonly TextRange[];
    readonly lineCoordinates?: DiffLineCoordinates;
    readonly wholeFile?: boolean;
};

type DiffSpanBackground = { readonly open: string; readonly close: string };

type DiffRowBackgrounds = {
    readonly paintsRows: boolean;
    readonly dimsUnchangedText: boolean;
    readonly insertSpan: DiffSpanBackground | undefined;
    readonly deleteSpan: DiffSpanBackground | undefined;
    readonly insertRow: string | undefined;
    readonly deleteRow: string | undefined;
};

function diffRowBackgrounds(theme: GlowupRenderTheme): DiffRowBackgrounds {
    const style = configuredDiffBackgroundStyle();

    return {
        paintsRows: style === "full-row" || style === "two-tone",
        dimsUnchangedText: style === "changed-spans" && configuredDimUnchangedDiffText(),
        insertSpan: diffSpanBackground("insert", theme),
        deleteSpan: diffSpanBackground("delete", theme),
        insertRow: diffRowBackgroundAnsi("insert", theme),
        deleteRow: diffRowBackgroundAnsi("delete", theme),
    };
}

function renderDiffRow(
    line: string,
    parsed: ParsedDiffLine,
    width: number,
    leftPrefix: string,
    theme: GlowupRenderTheme,
    backgrounds: DiffRowBackgrounds,
    options?: DiffRowRenderOptions,
): string[] {
    const rowWidth = Math.max(1, width);
    const prefixWidth = visibleWidth(leftPrefix);
    const contentWidth = Math.max(1, rowWidth - prefixWidth);
    const leftPrefixColumns = asciiStyledWidth(leftPrefix);

    if (!parsed) {
        return wrapDiffText(muted(theme, line), contentWidth, options?.maxWrappedRows).map(
            (row) => fitPrefixedSegment(leftPrefix, leftPrefixColumns, row, rowWidth).text,
        );
    }

    if (parsed.kind === "ellipsis") {
        return [fitToWidth(`${leftPrefix}${muted(theme, "⋮")}`, rowWidth, "")];
    }

    if (parsed.kind === "omission") {
        return wrapDiffText(
            muted(theme, parsed.content),
            contentWidth,
            options?.maxWrappedRows,
        ).map((row) => fitPrefixedSegment(leftPrefix, leftPrefixColumns, row, rowWidth).text);
    }

    const wholeFile = options?.wholeFile === true;
    let sign = " ";
    if (wholeFile) {
        sign = "";
    } else if (parsed.kind === "insert") {
        sign = "+";
    }

    if (parsed.kind === "delete") {
        sign = "-";
    }

    const lineNumber = diffLineNumberText(
        parsed.kind,
        parsed.lineNumber,
        options?.lineNumberWidth ?? normalizedDiffLineNumber(parsed.lineNumber).length,
        options?.lineCoordinates,
        wholeFile,
    );
    const rowPrefix = `${lineNumber}${sign}`;
    const wrapPrefix = " ".repeat(visibleWidth(rowPrefix));
    const availableWidth = Math.max(1, contentWidth - visibleWidth(rowPrefix));
    const baseContent = styleDiffContent(
        parsed.kind,
        options?.highlightedContent ?? highlightDiffContent(parsed.content, options?.path),
        theme,
    );
    let background: DiffSpanBackground | undefined;
    if (parsed.kind === "insert") background = backgrounds.insertSpan;
    else if (parsed.kind === "delete") background = backgrounds.deleteSpan;

    let styledContent = baseContent;

    if (options?.changedRanges !== undefined) {
        const changedRanges = trimRangeWhitespace(parsed.content, options.changedRanges);
        if (background !== undefined) {
            styledContent = applyBackgroundToTextRanges(baseContent, changedRanges, background);
        }

        if (backgrounds.dimsUnchangedText && changedRanges.length > 0) {
            styledContent = dimUnchangedTextRanges(
                styledContent,
                unchangedTextRanges(parsed.content.length, changedRanges),
                baseContent,
            );
        }
    }

    if (parsed.content.length === 0) {
        const styledGutter = styleDiffGutter(parsed.kind, lineNumber, sign, theme);
        const row = fitToWidth(`${leftPrefix}${styledGutter}`, rowWidth, "");
        return [paintDiffRowBackground(parsed.kind, row, undefined, rowWidth, backgrounds)];
    }

    // Tab expansion also measures the whole line, which only matters when it has tabs.
    let expandedContent = styledContent;
    if (styledContent.includes("\t"))
        expandedContent = expandTerminalTabs(styledContent, 4, 0).text;

    const wrappedContent = wrapDiffText(expandedContent, availableWidth, options?.maxWrappedRows);

    return wrappedContent.map((chunk, index) => {
        const styledGutter =
            index === 0
                ? styleDiffGutter(parsed.kind, lineNumber, sign, theme)
                : dim(theme, wrapPrefix);
        const gutterPrefix = `${leftPrefix}${styledGutter}`;
        const bounded = fitPrefixedSegment(
            gutterPrefix,
            asciiStyledWidth(gutterPrefix),
            chunk,
            rowWidth,
        );
        return paintDiffRowBackground(
            parsed.kind,
            bounded.text,
            bounded.asciiColumns,
            rowWidth,
            backgrounds,
        );
    });
}

function unchangedTextRanges(length: number, changed: readonly TextRange[]): TextRange[] {
    const unchanged: TextRange[] = [];
    let start = 0;
    for (const range of changed) {
        if (range.start > start) unchanged.push({ start, end: range.start });
        start = range.end;
    }

    if (start < length) unchanged.push({ start, end: length });

    return unchanged;
}

const DIM_REGION_OPEN = "\uE000";
const DIM_REGION_CLOSE = "\uE001";

// Syntax tokens reset with the bold-close code, which also ends dim, so dim is re-opened after each.
function dimUnchangedTextRanges(
    styledContent: string,
    ranges: readonly TextRange[],
    sourceContent: string,
): string {
    if (sourceContent.includes(DIM_REGION_OPEN) || sourceContent.includes(DIM_REGION_CLOSE)) {
        return styledContent;
    }

    const marked = applyBackgroundToTextRanges(styledContent, ranges, {
        open: DIM_REGION_OPEN,
        close: DIM_REGION_CLOSE,
    });
    const redim = `${ansiStyles.modifier.dim.close}${ansiStyles.modifier.dim.open}`;
    let output = "";
    let dimmed = false;

    for (const part of marked.split(/([\uE000\uE001])/u)) {
        if (part === DIM_REGION_OPEN) {
            dimmed = true;
            output += ansiStyles.modifier.dim.open;
        } else if (part === DIM_REGION_CLOSE) {
            dimmed = false;
            output += ansiStyles.modifier.dim.close;
        } else if (dimmed) {
            output += part.replaceAll(ansiStyles.modifier.bold.close, redim);
        } else {
            output += part;
        }
    }

    return output;
}

function diffSpanBackground(
    kind: "insert" | "delete",
    theme: GlowupRenderTheme,
): DiffSpanBackground | undefined {
    const style = configuredDiffBackgroundStyle();
    if (style === "full-row") {
        return undefined;
    }

    const rowBackground = diffRowBackgroundAnsi(kind, theme);
    const configuredBackground =
        style === "two-tone" ? configuredDiffContentBackgroundAnsi(kind) : rowBackground;
    if (configuredBackground !== undefined) {
        return {
            open: configuredBackground,
            close:
                style === "two-tone" && rowBackground !== undefined
                    ? rowBackground
                    : ansiStyles.bgColor.close,
        };
    }

    if (style === "two-tone" && rowBackground !== undefined) {
        const semanticForeground = diffSemanticForegroundAnsi(kind, theme);
        const stronger =
            semanticForeground === undefined
                ? undefined
                : strongerDiffBackgroundAnsi(rowBackground, semanticForeground);
        if (stronger !== undefined) {
            return { open: stronger, close: rowBackground };
        }
    }

    return rowBackground === undefined
        ? undefined
        : { open: rowBackground, close: ansiStyles.bgColor.close };
}

function paintDiffRowBackground(
    kind: "insert" | "delete" | "context",
    row: string,
    rowColumns: number | undefined,
    rowWidth: number,
    backgrounds: DiffRowBackgrounds,
): string {
    if (kind === "context" || !backgrounds.paintsRows) {
        return row;
    }

    let background = backgrounds.deleteRow;
    if (kind === "insert") background = backgrounds.insertRow;

    if (background === undefined) {
        return row;
    }

    const padding = " ".repeat(Math.max(0, rowWidth - (rowColumns ?? visibleWidth(row))));
    return `${background}${row}${padding}${ansiStyles.bgColor.close}`;
}

function diffRowBackgroundAnsi(
    kind: "insert" | "delete",
    theme: GlowupRenderTheme,
): string | undefined {
    const configured = configuredDiffBackgroundAnsi(kind);
    if (configured !== undefined) {
        return configured;
    }

    const token = kind === "insert" ? "toolSuccessBg" : "toolErrorBg";
    return theme.getBgAnsi?.(token) ?? extractStyledAnsi(theme.bg, token);
}

function diffSemanticForegroundAnsi(
    kind: "insert" | "delete",
    theme: GlowupRenderTheme,
): string | undefined {
    const token = kind === "insert" ? "toolDiffAdded" : "toolDiffRemoved";
    return theme.getFgAnsi?.(token) ?? extractStyledAnsi(theme.fg, token);
}

function extractStyledAnsi<TToken extends string>(
    style: ((token: TToken, text: string) => string) | undefined,
    token: TToken,
): string | undefined {
    if (style === undefined) {
        return undefined;
    }

    const sentinel = "__PI_GLOWUP_STYLE__";
    const wrapped = style(token, sentinel);
    const sentinelIndex = wrapped.indexOf(sentinel);
    if (sentinelIndex <= 0) {
        return undefined;
    }

    return wrapped.slice(0, sentinelIndex);
}

function styleDiffContent(
    kind: "insert" | "delete" | "context",
    content: string,
    theme: GlowupRenderTheme,
): string {
    if (hasAnsi(content)) {
        return content;
    }

    if (kind === "insert") {
        return theme.fg("toolOutput", content);
    }

    if (kind === "delete") {
        return muted(theme, content);
    }

    return dim(theme, content);
}

function highlightDiffContents(
    lines: ReadonlyArray<ParsedDiffLine>,
    filePath: string | undefined,
    invalidate: () => void,
    persist: boolean | undefined,
): ReadonlyArray<string | undefined> {
    if (filePath === undefined) {
        return [];
    }

    const syntaxPath = filePath;
    const highlightedByLine = new Map<number, string>();
    let run: Array<{ readonly index: number; readonly content: string }> = [];

    function flushRun(): void {
        if (run.length === 0) {
            return;
        }

        const content = run.map((row) => row.content).join("\n");
        const highlightedLines = highlightCodeOutput(content, {
            path: syntaxPath,
            persist,
            invalidate,
        });
        if (highlightedLines.length === run.length) {
            for (const [rowIndex, row] of run.entries()) {
                const highlighted = highlightedLines[rowIndex];
                if (highlighted !== undefined) {
                    highlightedByLine.set(row.index, preserveRowBackground(highlighted));
                }
            }
        }

        run = [];
    }

    for (const [index, parsed] of lines.entries()) {
        if (!parsed) {
            continue;
        }

        if (parsed.kind === "ellipsis" || parsed.kind === "omission") {
            flushRun();
            continue;
        }

        run.push({ index, content: parsed.content });
    }

    flushRun();

    return lines.map((_line, index) => highlightedByLine.get(index));
}

function highlightDiffContent(content: string, filePath: string | undefined): string {
    if (filePath === undefined) {
        return content;
    }

    const [highlighted] = highlightCodeOutput(content, { path: filePath });
    return highlighted === undefined ? content : preserveRowBackground(highlighted);
}

function preserveRowBackground(text: string): string {
    return text
        .replaceAll(ansiStyles.modifier.reset.open, ROW_BACKGROUND_SAFE_RESET)
        .replaceAll(ansiStyles.bgColor.close, "");
}

function hasAnsi(text: string): boolean {
    return text.includes(ANSI_SEQUENCE_PREFIX);
}

function styleDiffGutter(
    kind: "insert" | "delete" | "context",
    lineNumber: string,
    sign: string,
    theme: GlowupRenderTheme,
): string {
    const marker =
        kind === "insert"
            ? green(theme, sign)
            : kind === "delete"
              ? red(theme, sign)
              : dim(theme, sign);
    return `${dim(theme, lineNumber)}${marker}`;
}

function collapsedDiffLineIndices(
    sections: ReadonlyArray<ReadonlyArray<ParsedDiffLine>>,
    lineBudget: number,
): readonly number[] {
    return selectSemanticDiffIndices(
        sections.flatMap((lines) =>
            Array.from(lines, (parsed): SemanticDiffRowKind => {
                return !parsed || parsed.kind === "ellipsis" || parsed.kind === "omission"
                    ? "meta"
                    : parsed.kind;
            }),
        ),
        lineBudget,
    );
}

export type GlowupDiffRenderOptions = {
    readonly collapsedLineBudget?: number;
    readonly maxWrappedRows?: number;
    readonly lastComponent?: Component | undefined;
    readonly invalidate?: (() => void) | undefined;
    readonly syntaxPersist?: boolean | undefined;
};

export function renderGlowupDiff(
    theme: GlowupRenderTheme,
    sections: ReadonlyArray<DiffSection>,
    expanded: boolean,
    options: GlowupDiffRenderOptions = {},
): Component {
    const { lastComponent, invalidate, ...renderOptions } = options;

    return createSyntaxComponent(lastComponent, invalidate, (invalidateSyntax) =>
        createDiffComponent(theme, sections, expanded, renderOptions, invalidateSyntax),
    );
}

type DiffSectionSnapshot = {
    readonly path: string | undefined;
    readonly added: number;
    readonly removed: number;
    readonly wholeFile: boolean | undefined;
    readonly lines: readonly string[];
    readonly coordinates: ReadonlyArray<number | undefined> | undefined;
};

// Copies every rendered input so in-place producer mutations are detected.
type DiffRenderSnapshot = {
    readonly sections: readonly DiffSectionSnapshot[];
    readonly appearance: ReadonlyArray<string | number | undefined>;
};

const DIFF_STYLE_PROBE = "__PI_GLOWUP_STYLE__";

function diffRenderSnapshot(
    sections: ReadonlyArray<DiffSection>,
    theme: GlowupRenderTheme,
): DiffRenderSnapshot {
    return {
        sections: sections.map((section) => ({
            path: section.path,
            added: section.added,
            removed: section.removed,
            wholeFile: section.wholeFile,
            lines: [...section.lines],
            coordinates: section.lineCoordinates?.flatMap((coordinate) => [
                coordinate?.oldLine,
                coordinate?.newLine,
            ]),
        })),
        appearance: [
            configuredRenderingAppearanceVersion(),
            process.env.HOME,
            process.env.USERPROFILE,
            theme.fg("dim", DIFF_STYLE_PROBE),
            theme.fg("muted", DIFF_STYLE_PROBE),
            theme.fg("accent", DIFF_STYLE_PROBE),
            theme.fg("toolOutput", DIFF_STYLE_PROBE),
            theme.fg("toolDiffAdded", DIFF_STYLE_PROBE),
            theme.fg("toolDiffRemoved", DIFF_STYLE_PROBE),
            theme.getFgAnsi?.("toolDiffAdded"),
            theme.getFgAnsi?.("toolDiffRemoved"),
            theme.getBgAnsi?.("toolSuccessBg"),
            theme.getBgAnsi?.("toolErrorBg"),
            theme.bg?.("toolSuccessBg", DIFF_STYLE_PROBE),
            theme.bg?.("toolErrorBg", DIFF_STYLE_PROBE),
        ],
    };
}

function sameValues<Value>(
    left: readonly Value[] | undefined,
    right: readonly Value[] | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    if (left.length !== right.length) return false;

    for (let index = 0; index < left.length; index += 1) {
        if (!Object.is(left[index], right[index])) return false;
    }

    return true;
}

function sameDiffRenderSnapshot(left: DiffRenderSnapshot, right: DiffRenderSnapshot): boolean {
    if (!sameValues(left.appearance, right.appearance)) return false;
    if (left.sections.length !== right.sections.length) return false;

    for (const [index, section] of left.sections.entries()) {
        const other = right.sections[index];
        if (
            other === undefined ||
            section.path !== other.path ||
            !Object.is(section.added, other.added) ||
            !Object.is(section.removed, other.removed) ||
            section.wholeFile !== other.wholeFile ||
            !sameValues(section.lines, other.lines) ||
            !sameValues(section.coordinates, other.coordinates)
        )
            return false;
    }

    return true;
}

function createDiffComponent(
    theme: GlowupRenderTheme,
    sections: ReadonlyArray<DiffSection>,
    expanded: boolean,
    options: Omit<GlowupDiffRenderOptions, "lastComponent" | "invalidate">,
    invalidate: () => void,
): Component {
    let syntaxVersion: number | undefined;
    let renderSnapshot: DiffRenderSnapshot | undefined;
    const sharedCache = new RenderedLineCache();

    const component = makeComponent((width) => {
        const backgrounds = diffRowBackgrounds(theme);
        const allDiffLineCount = sections.reduce(
            (count, section) => count + section.lines.length,
            0,
        );
        const collapsedLineBudget = Math.max(
            1,
            Math.floor(options.collapsedLineBudget ?? MUTATION_DIFF_PREVIEW_ROWS),
        );
        const shouldCollapse = !expanded && allDiffLineCount > collapsedLineBudget + 1;

        // Share pure parse results between passes, without retaining them across renders.
        const parsedSections = sections.map((section) => section.lines.map(parseDiffLine));
        const collapsedIndices = shouldCollapse
            ? collapsedDiffLineIndices(parsedSections, collapsedLineBudget)
            : [];
        const collapsedLineIndexSet = new Set(collapsedIndices);
        const rendered: string[] = [];
        let sectionOffset = 0;
        let renderedSection = false;
        let omissionMargin = DIFF_MARGIN;
        if (sections.every((section) => section.wholeFile === true))
            omissionMargin = WHOLE_FILE_MARGIN;

        const renderOmission = (): void => {
            const omitted = allDiffLineCount - collapsedIndices.length;
            rendered.push(
                fitToWidth(
                    `${dim(theme, omissionMargin)} ${muted(theme, omittedLinesLabel(omitted))}`,
                    width,
                    "…",
                ),
            );
        };

        for (const [sectionIndex, section] of sections.entries()) {
            const parsedLines = parsedSections[sectionIndex] ?? [];
            const visibleLines: Array<{ readonly line: string; readonly index: number }> = [];
            for (const [lineIndex, line] of section.lines.entries()) {
                const globalLineIndex = sectionOffset + lineIndex;
                if (!shouldCollapse || collapsedLineIndexSet.has(globalLineIndex)) {
                    visibleLines.push({ line, index: lineIndex });
                }
            }

            sectionOffset += section.lines.length;

            if (visibleLines.length === 0) {
                continue;
            }

            if (renderedSection) {
                rendered.push("");
            }

            if (sections.length > 1) {
                const stats = formatMutationStats(
                    theme,
                    {
                        label: "",
                        path: "",
                        added: section.added,
                        removed: section.removed,
                    },
                    undefined,
                );
                const header = `${dim(theme, "  └ ")}${pathText(theme, collapseHome(section.path ?? "file"))}${stats.length === 0 ? "" : ` ${stats}`}`;
                rendered.push(...wrapPrefixedLine(header, width, "", "    "));
            }

            renderedSection = true;

            const sectionLineNumberWidth = diffLineNumberWidth(
                parsedLines,
                section.lineCoordinates,
            );
            const highlightedContents = highlightDiffContents(
                parsedLines,
                section.path,
                invalidate,
                options.syntaxPersist,
            );
            let selected: ReadonlySet<number> | undefined;
            if (shouldCollapse) selected = new Set(visibleLines.map((line) => line.index));

            const changedRanges = changedRangesForDiffLines(parsedLines, selected);
            let rowMargin = DIFF_MARGIN;
            if (section.wholeFile === true) rowMargin = WHOLE_FILE_MARGIN;

            const renderLines = (
                lines: ReadonlyArray<{ readonly line: string; readonly index: number }>,
            ): void => {
                const maxWrappedRows = options.maxWrappedRows ?? (expanded ? undefined : 4);
                for (const { line, index } of lines) {
                    const parsed = parsedLines[index] ?? null;
                    if (isUnchangedReplacementSide(parsed, changedRanges[index])) {
                        continue;
                    }

                    let rowOptions: DiffRowRenderOptions = {};
                    if (section.path !== undefined) {
                        rowOptions = { ...rowOptions, path: section.path };
                    }
                    rowOptions = { ...rowOptions, lineNumberWidth: sectionLineNumberWidth };
                    if (section.wholeFile === true) rowOptions = { ...rowOptions, wholeFile: true };

                    const lineCoordinates = section.lineCoordinates?.[index];
                    if (lineCoordinates !== undefined) {
                        rowOptions = { ...rowOptions, lineCoordinates };
                    }

                    const highlightedContent = highlightedContents[index];
                    if (highlightedContent !== undefined) {
                        rowOptions = { ...rowOptions, highlightedContent };
                    }

                    const lineChangedRanges = changedRanges[index];
                    if (lineChangedRanges !== undefined) {
                        rowOptions = { ...rowOptions, changedRanges: lineChangedRanges };
                    }

                    if (maxWrappedRows !== undefined) {
                        rowOptions = { ...rowOptions, maxWrappedRows };
                    }

                    rendered.push(
                        ...renderDiffRow(
                            line,
                            parsed,
                            width,
                            rowMargin,
                            theme,
                            backgrounds,
                            rowOptions,
                        ),
                    );
                }
            };

            renderLines(visibleLines);
        }

        if (shouldCollapse) {
            renderOmission();
        }

        return rendered;
    }, sharedCache);

    return {
        render(width) {
            let currentSnapshot: DiffRenderSnapshot | undefined;
            if (sharedCache.has(Math.max(1, Math.floor(width)))) {
                currentSnapshot = diffRenderSnapshot(sections, theme);
                if (
                    renderSnapshot === undefined ||
                    !sameDiffRenderSnapshot(renderSnapshot, currentSnapshot)
                )
                    component.invalidate();
            }

            const version = syntaxHighlightingVersion();
            if (syntaxVersion !== version) {
                syntaxVersion = version;
                observeSyntaxHighlightSource(sections, invalidate);
                component.invalidate();
            }

            const lines = component.render(width);

            if (sharedCache.has(Math.max(1, Math.floor(width))))
                renderSnapshot = currentSnapshot ?? diffRenderSnapshot(sections, theme);
            else renderSnapshot = undefined;

            return lines;
        },
        invalidate() {
            component.invalidate();
            renderSnapshot = undefined;
        },
    };
}
