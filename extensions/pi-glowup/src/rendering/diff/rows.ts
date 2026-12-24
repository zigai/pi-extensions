import type { FileDiffMetadata } from "@pierre/diffs";
import { cleanDiffLine, flattenHighlightedLine } from "./highlight.ts";
import { pairReplacementLines, type NarrowDiffLayout } from "./layout.ts";
import { replacementFocusColumns } from "./intraline.ts";
import type { HighlightedDiffCode, SplitDiffCell, SplitDiffRow, UnifiedDiffRow } from "./types.ts";
import type { PierreTerminalPalette } from "./theme.ts";

type DiffRowBuildOptions = {
    readonly maxRows?: number;
    readonly narrowLayout?: NarrowDiffLayout;
    readonly includedRowIndices?: ReadonlySet<number>;
    readonly onRowBuilt?: () => void;
};

type UnifiedLineRow = Extract<UnifiedDiffRow, { readonly kind: "line" }>;

class BudgetedRowCollector<Row extends { readonly kind: string }> {
    private readonly rows: Row[] = [];
    private sourceRowIndex = 0;
    private readonly maxRows: number | undefined;
    private readonly includedRowIndices: ReadonlySet<number> | undefined;
    private readonly lastIncludedRow: number | undefined;
    private readonly onRowBuilt: (() => void) | undefined;

    constructor(options: DiffRowBuildOptions) {
        this.maxRows = options.maxRows;
        this.includedRowIndices = options.includedRowIndices;
        this.lastIncludedRow = maximumSetValue(options.includedRowIndices);
        this.onRowBuilt = options.onRowBuilt;
    }

    appendAndCheckLimit(row: Row): boolean {
        return this.appendLazyAndCheckLimit(() => row);
    }

    appendLazyAndCheckLimit(createRow: () => Row): boolean {
        const currentIndex = this.sourceRowIndex;
        this.sourceRowIndex += 1;
        let budgetReached = false;
        if (this.includedRowIndices === undefined || this.includedRowIndices.has(currentIndex)) {
            this.onRowBuilt?.();
            budgetReached = pushBudgetedRow(this.rows, createRow(), this.maxRows);
        }

        return (
            budgetReached ||
            (this.lastIncludedRow !== undefined && currentIndex >= this.lastIncludedRow)
        );
    }

    finish(): ReadonlyArray<Row> {
        return trimEdgeCollapsedRows(this.rows);
    }
}

export function buildUnifiedDiffRows(
    metadata: FileDiffMetadata,
    highlighted: HighlightedDiffCode,
    palette: PierreTerminalPalette,
    options: DiffRowBuildOptions = {},
): ReadonlyArray<UnifiedDiffRow> {
    const collector = new BudgetedRowCollector<UnifiedDiffRow>(options);

    for (const hunk of metadata.hunks) {
        if (hunk.collapsedBefore > 0) {
            if (
                collector.appendAndCheckLimit({
                    kind: "collapsed",
                    text: "...",
                    fg: palette.metadataFg,
                    bg: palette.metadataBg,
                })
            ) {
                return collector.finish();
            }
        }

        let deletionLineIndex = hunk.deletionLineIndex;
        let additionLineIndex = hunk.additionLineIndex;
        let deletionLineNumber = hunk.deletionStart;
        let additionLineNumber = hunk.additionStart;

        for (const content of hunk.hunkContent) {
            if (content.type === "context") {
                for (let offset = 0; offset < content.lines; offset += 1) {
                    if (
                        collector.appendLazyAndCheckLimit(() =>
                            makeUnifiedLine({
                                lineType: "context",
                                oldLineNumber: deletionLineNumber + offset,
                                newLineNumber: additionLineNumber + offset,
                                spans: flattenHighlightedLine(
                                    highlighted.additionLines[additionLineIndex + offset],
                                    palette.contextRowBg,
                                    () =>
                                        cleanDiffLine(
                                            metadata.additionLines[additionLineIndex + offset],
                                        ),
                                    metadata.lang,
                                ),
                                palette,
                            }),
                        )
                    ) {
                        return collector.finish();
                    }
                }

                deletionLineIndex += content.lines;
                additionLineIndex += content.lines;
                deletionLineNumber += content.lines;
                additionLineNumber += content.lines;
                continue;
            }

            const makeDeletionRow = (offset: number): UnifiedLineRow =>
                makeUnifiedLine({
                    lineType: "deletion",
                    oldLineNumber: deletionLineNumber + offset,
                    spans: flattenHighlightedLine(
                        highlighted.deletionLines[deletionLineIndex + offset],
                        palette.deletionSpanBg,
                        () => cleanDiffLine(metadata.deletionLines[deletionLineIndex + offset]),
                        metadata.lang,
                        {
                            boldEmphasized: palette.deletionRowBg.length === 0,
                            dimUnchanged: palette.dimUnchangedText,
                        },
                    ),
                    palette,
                });

            const makeAdditionRow = (offset: number): UnifiedLineRow =>
                makeUnifiedLine({
                    lineType: "addition",
                    newLineNumber: additionLineNumber + offset,
                    spans: flattenHighlightedLine(
                        highlighted.additionLines[additionLineIndex + offset],
                        palette.additionSpanBg,
                        () => cleanDiffLine(metadata.additionLines[additionLineIndex + offset]),
                        metadata.lang,
                        {
                            boldEmphasized: palette.additionRowBg.length === 0,
                            dimUnchanged: palette.dimUnchangedText,
                        },
                    ),
                    palette,
                });

            const narrowLayout = options.narrowLayout ?? "traditional";
            if (
                narrowLayout === "traditional" ||
                content.deletions === 0 ||
                content.additions === 0 ||
                content.deletions * content.additions > 256
            ) {
                for (let offset = 0; offset < content.deletions; offset += 1) {
                    if (collector.appendLazyAndCheckLimit(() => makeDeletionRow(offset))) {
                        return collector.finish();
                    }
                }

                for (let offset = 0; offset < content.additions; offset += 1) {
                    if (collector.appendLazyAndCheckLimit(() => makeAdditionRow(offset))) {
                        return collector.finish();
                    }
                }

                deletionLineIndex += content.deletions;
                additionLineIndex += content.additions;
                deletionLineNumber += content.deletions;
                additionLineNumber += content.additions;
                continue;
            }

            const deletionRows = Array.from({ length: content.deletions }, (_value, offset) =>
                makeDeletionRow(offset),
            );
            const additionRows = Array.from({ length: content.additions }, (_value, offset) =>
                makeAdditionRow(offset),
            );
            const replacementRows = orderUnifiedReplacementRows(
                deletionRows,
                additionRows,
                narrowLayout,
            );
            for (const row of replacementRows) {
                if (collector.appendAndCheckLimit(row)) {
                    return collector.finish();
                }
            }

            deletionLineIndex += content.deletions;
            additionLineIndex += content.additions;
            deletionLineNumber += content.deletions;
            additionLineNumber += content.additions;
        }

        if (hunk.noEOFCRDeletions || hunk.noEOFCRAdditions) {
            if (
                collector.appendAndCheckLimit({
                    kind: "metadata",
                    text: "\\ No newline at end of file",
                    fg: palette.metadataFg,
                    bg: palette.metadataBg,
                })
            ) {
                return collector.finish();
            }
        }
    }

    if (hasTrailingCollapsedLines(metadata)) {
        collector.appendAndCheckLimit({
            kind: "collapsed",
            text: "...",
            fg: palette.metadataFg,
            bg: palette.metadataBg,
        });
    }

    return collector.finish();
}

export function buildSplitDiffRows(
    metadata: FileDiffMetadata,
    highlighted: HighlightedDiffCode,
    palette: PierreTerminalPalette,
    options: DiffRowBuildOptions = {},
): ReadonlyArray<SplitDiffRow> {
    const collector = new BudgetedRowCollector<SplitDiffRow>(options);

    for (const hunk of metadata.hunks) {
        if (hunk.collapsedBefore > 0) {
            if (
                collector.appendAndCheckLimit({
                    kind: "collapsed",
                    text: "...",
                    fg: palette.metadataFg,
                    bg: palette.metadataBg,
                })
            ) {
                return collector.finish();
            }
        }

        let deletionLineIndex = hunk.deletionLineIndex;
        let additionLineIndex = hunk.additionLineIndex;
        let deletionLineNumber = hunk.deletionStart;
        let additionLineNumber = hunk.additionStart;

        for (const content of hunk.hunkContent) {
            if (content.type === "context") {
                for (let offset = 0; offset < content.lines; offset += 1) {
                    if (
                        collector.appendLazyAndCheckLimit(() => {
                            const spans = flattenHighlightedLine(
                                highlighted.additionLines[additionLineIndex + offset],
                                palette.contextRowBg,
                                () =>
                                    cleanDiffLine(
                                        metadata.additionLines[additionLineIndex + offset],
                                    ),
                                metadata.lang,
                            );

                            return {
                                kind: "line",
                                deletion: makeSplitCell({
                                    lineType: "context",
                                    lineNumber: deletionLineNumber + offset,
                                    spans,
                                    palette,
                                }),
                                addition: makeSplitCell({
                                    lineType: "context",
                                    lineNumber: additionLineNumber + offset,
                                    spans,
                                    palette,
                                }),
                            };
                        })
                    ) {
                        return collector.finish();
                    }
                }

                deletionLineIndex += content.lines;
                additionLineIndex += content.lines;
                deletionLineNumber += content.lines;
                additionLineNumber += content.lines;
                continue;
            }

            const rowCount = Math.max(content.deletions, content.additions);
            for (let offset = 0; offset < rowCount; offset += 1) {
                if (
                    collector.appendLazyAndCheckLimit(() => ({
                        kind: "line",
                        deletion:
                            offset < content.deletions
                                ? makeSplitCell({
                                      lineType: "deletion",
                                      lineNumber: deletionLineNumber + offset,
                                      spans: flattenHighlightedLine(
                                          highlighted.deletionLines[deletionLineIndex + offset],
                                          palette.deletionSpanBg,
                                          () =>
                                              cleanDiffLine(
                                                  metadata.deletionLines[
                                                      deletionLineIndex + offset
                                                  ],
                                              ),
                                          metadata.lang,
                                          {
                                              boldEmphasized: palette.deletionRowBg.length === 0,
                                              dimUnchanged: palette.dimUnchangedText,
                                          },
                                      ),
                                      palette,
                                  })
                                : makeEmptySplitCell(palette),
                        addition:
                            offset < content.additions
                                ? makeSplitCell({
                                      lineType: "addition",
                                      lineNumber: additionLineNumber + offset,
                                      spans: flattenHighlightedLine(
                                          highlighted.additionLines[additionLineIndex + offset],
                                          palette.additionSpanBg,
                                          () =>
                                              cleanDiffLine(
                                                  metadata.additionLines[
                                                      additionLineIndex + offset
                                                  ],
                                              ),
                                          metadata.lang,
                                          {
                                              boldEmphasized: palette.additionRowBg.length === 0,
                                              dimUnchanged: palette.dimUnchangedText,
                                          },
                                      ),
                                      palette,
                                  })
                                : makeEmptySplitCell(palette),
                    }))
                ) {
                    return collector.finish();
                }
            }

            deletionLineIndex += content.deletions;
            additionLineIndex += content.additions;
            deletionLineNumber += content.deletions;
            additionLineNumber += content.additions;
        }

        if (hunk.noEOFCRDeletions || hunk.noEOFCRAdditions) {
            if (
                collector.appendAndCheckLimit({
                    kind: "metadata",
                    text: "\\ No newline at end of file",
                    fg: palette.metadataFg,
                    bg: palette.metadataBg,
                })
            ) {
                return collector.finish();
            }
        }
    }

    if (hasTrailingCollapsedLines(metadata)) {
        collector.appendAndCheckLimit({
            kind: "collapsed",
            text: "...",
            fg: palette.metadataFg,
            bg: palette.metadataBg,
        });
    }

    return collector.finish();
}

function orderUnifiedReplacementRows(
    deletions: readonly UnifiedLineRow[],
    additions: readonly UnifiedLineRow[],
    layout: NarrowDiffLayout,
): readonly UnifiedLineRow[] {
    if (layout === "traditional") {
        return [...deletions, ...additions];
    }

    const pairs = pairReplacementLines(
        deletions.map(unifiedRowText),
        additions.map(unifiedRowText),
    );
    if (pairs === undefined) {
        const deletion = deletions[0];
        const addition = additions[0];
        if (
            deletions.length === 1 &&
            additions.length === 1 &&
            deletion !== undefined &&
            addition !== undefined
        ) {
            return focusedReplacementRows(deletion, addition);
        }

        return [...deletions, ...additions];
    }

    const rows: UnifiedLineRow[] = [];
    let deletionIndex = 0;
    let additionIndex = 0;
    for (const pair of pairs) {
        rows.push(...deletions.slice(deletionIndex, pair.deletionIndex));
        rows.push(...additions.slice(additionIndex, pair.additionIndex));

        const deletion = deletions[pair.deletionIndex];
        const addition = additions[pair.additionIndex];
        if (deletion !== undefined && addition !== undefined) {
            rows.push(...focusedReplacementRows(deletion, addition));
        } else {
            if (deletion !== undefined) rows.push(deletion);
            if (addition !== undefined) rows.push(addition);
        }

        deletionIndex = pair.deletionIndex + 1;
        additionIndex = pair.additionIndex + 1;
    }

    rows.push(...deletions.slice(deletionIndex));
    rows.push(...additions.slice(additionIndex));

    return rows;
}

function focusedReplacementRows(
    deletion: UnifiedLineRow,
    addition: UnifiedLineRow,
): readonly [UnifiedLineRow, UnifiedLineRow] {
    const focus = replacementFocusColumns(unifiedRowText(deletion), unifiedRowText(addition));

    return [
        focus.before === undefined ? deletion : { ...deletion, focusColumn: focus.before },
        focus.after === undefined ? addition : { ...addition, focusColumn: focus.after },
    ];
}

function unifiedRowText(row: UnifiedLineRow): string {
    return row.spans.map((span) => span.text).join("");
}

function pushBudgetedRow<Row>(rows: Row[], row: Row, maxRows: number | undefined): boolean {
    if (maxRows !== undefined && rows.length >= Math.max(1, Math.floor(maxRows))) {
        return true;
    }

    rows.push(row);

    return maxRows !== undefined && rows.length >= Math.max(1, Math.floor(maxRows));
}

function maximumSetValue(values: ReadonlySet<number> | undefined): number | undefined {
    let maximum: number | undefined;
    if (values === undefined) return maximum;

    for (const value of values) {
        maximum = maximum === undefined ? value : Math.max(maximum, value);
    }

    return maximum;
}

function trimEdgeCollapsedRows<Row extends { readonly kind: string }>(
    rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
    let start = 0;
    let end = rows.length;

    while (rows[start]?.kind === "collapsed") {
        start += 1;
    }

    while (end > start && rows[end - 1]?.kind === "collapsed") {
        end -= 1;
    }

    return rows.slice(start, end);
}

function makeUnifiedLine(options: {
    readonly lineType: "context" | "addition" | "deletion";
    readonly oldLineNumber?: number;
    readonly newLineNumber?: number;

    readonly spans: ReadonlyArray<{
        readonly text: string;
        readonly fg?: string;
        readonly bg?: string;
    }>;

    readonly palette: PierreTerminalPalette;
}): UnifiedLineRow {
    const colors = colorsForLineType(options.lineType, options.palette);
    const lineType = { kind: "line" as const, lineType: options.lineType };
    const withOldLineNumber =
        options.oldLineNumber === undefined
            ? lineType
            : { ...lineType, oldLineNumber: options.oldLineNumber };
    const withNewLineNumber =
        options.newLineNumber === undefined
            ? withOldLineNumber
            : { ...withOldLineNumber, newLineNumber: options.newLineNumber };
    return {
        ...withNewLineNumber,
        spans: options.spans,
        rowFg: colors.fg,
        rowBg: colors.bg,
        lineNumberFg: options.palette.lineNumberFg,
    };
}

function makeSplitCell(options: {
    readonly lineType: "context" | "addition" | "deletion";
    readonly lineNumber: number;

    readonly spans: ReadonlyArray<{
        readonly text: string;
        readonly fg?: string;
        readonly bg?: string;
    }>;

    readonly palette: PierreTerminalPalette;
}): SplitDiffCell {
    const colors = colorsForLineType(options.lineType, options.palette);

    return {
        lineType: options.lineType,
        lineNumber: options.lineNumber,
        spans: options.spans,
        rowFg: colors.fg,
        rowBg: colors.bg,
        lineNumberFg: options.palette.lineNumberFg,
    };
}

function makeEmptySplitCell(palette: PierreTerminalPalette): SplitDiffCell {
    return {
        lineType: "empty",
        spans: [],
        rowFg: palette.emptyFg,
        rowBg: palette.emptyRowBg,
        lineNumberFg: palette.lineNumberFg,
    };
}

type DiffLineColors = {
    readonly fg: string;
    readonly bg: string;
};

function colorsForLineType(
    lineType: "context" | "addition" | "deletion",
    palette: PierreTerminalPalette,
): DiffLineColors {
    if (lineType === "addition") {
        return { fg: palette.additionFg, bg: palette.additionRowBg };
    }

    if (lineType === "deletion") {
        return { fg: palette.deletionFg, bg: palette.deletionRowBg };
    }

    return { fg: palette.contextFg, bg: palette.contextRowBg };
}

export function hasTrailingCollapsedLines(metadata: FileDiffMetadata): boolean {
    const lastHunk = metadata.hunks.at(-1);
    if (!lastHunk || metadata.isPartial) {
        return false;
    }

    const additionRemaining =
        metadata.additionLines.length - (lastHunk.additionLineIndex + lastHunk.additionCount);
    const deletionRemaining =
        metadata.deletionLines.length - (lastHunk.deletionLineIndex + lastHunk.deletionCount);
    return additionRemaining === deletionRemaining && Math.max(additionRemaining, 0) > 0;
}
