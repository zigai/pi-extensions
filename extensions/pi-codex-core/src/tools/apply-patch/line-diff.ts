export type PatchLineEdit = {
    readonly kind: "context" | "addition" | "deletion";
    readonly text: string;
};

type CommonEnds = {
    readonly prefix: number;
    readonly oldEnd: number;
    readonly newEnd: number;
};

function findCommonEnds(oldLines: readonly string[], newLines: readonly string[]): CommonEnds {
    const shorterLength = Math.min(oldLines.length, newLines.length);
    let prefix = 0;
    while (prefix < shorterLength && oldLines[prefix] === newLines[prefix]) prefix += 1;

    let oldEnd = oldLines.length;
    let newEnd = newLines.length;
    while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
        oldEnd -= 1;
        newEnd -= 1;
    }

    return { prefix, oldEnd, newEnd };
}

function makeLcsTable(
    oldLines: readonly string[],
    newLines: readonly string[],
    { prefix, oldEnd, newEnd }: CommonEnds,
): Int32Array {
    const width = newEnd - prefix + 1;
    const table = new Int32Array((oldEnd - prefix + 1) * width);
    for (let oldIndex = oldEnd - 1; oldIndex >= prefix; oldIndex -= 1) {
        const row = (oldIndex - prefix) * width;
        const nextRow = row + width;
        const oldLine = oldLines[oldIndex];
        for (let newIndex = newEnd - 1; newIndex >= prefix; newIndex -= 1) {
            const column = newIndex - prefix;
            if (oldLine === newLines[newIndex]) {
                table[row + column] = (table[nextRow + column + 1] ?? 0) + 1;
            } else {
                table[row + column] = Math.max(
                    table[nextRow + column] ?? 0,
                    table[row + column + 1] ?? 0,
                );
            }
        }
    }

    return table;
}

export function diffPatchLines(
    oldLines: readonly string[],
    newLines: readonly string[],
): readonly PatchLineEdit[] {
    const ends = findCommonEnds(oldLines, newLines);
    const { prefix, oldEnd, newEnd } = ends;
    const table = makeLcsTable(oldLines, newLines, ends);
    const width = newEnd - prefix + 1;
    const lines: PatchLineEdit[] = [];
    let oldIndex = 0;
    let newIndex = 0;

    while (oldIndex < prefix) {
        lines.push({ kind: "context", text: oldLines[oldIndex] ?? "" });
        oldIndex += 1;
        newIndex += 1;
    }

    while (oldIndex < oldEnd && newIndex < newEnd) {
        const oldLine = oldLines[oldIndex] ?? "";
        const newLine = newLines[newIndex] ?? "";
        const cell = (oldIndex - prefix) * width + newIndex - prefix;
        if (oldLine === newLine) {
            lines.push({ kind: "context", text: oldLine });
            oldIndex += 1;
            newIndex += 1;
        } else if ((table[cell + width] ?? 0) >= (table[cell + 1] ?? 0)) {
            lines.push({ kind: "deletion", text: oldLine });
            oldIndex += 1;
        } else {
            lines.push({ kind: "addition", text: newLine });
            newIndex += 1;
        }
    }

    // Matches the untrimmed LCS walk: once one side's middle is consumed, the remaining
    // common suffix is always fully matched, so equal lines pair greedily and the
    // other side's leftovers come out where the full table would have placed them.
    const preferAddition = oldIndex === oldEnd;
    while (oldIndex < oldLines.length && newIndex < newLines.length) {
        const oldLine = oldLines[oldIndex] ?? "";
        const newLine = newLines[newIndex] ?? "";
        if (oldLine === newLine) {
            lines.push({ kind: "context", text: oldLine });
            oldIndex += 1;
            newIndex += 1;
        } else if (preferAddition) {
            lines.push({ kind: "addition", text: newLine });
            newIndex += 1;
        } else {
            lines.push({ kind: "deletion", text: oldLine });
            oldIndex += 1;
        }
    }

    while (oldIndex < oldLines.length) {
        lines.push({ kind: "deletion", text: oldLines[oldIndex] ?? "" });
        oldIndex += 1;
    }

    while (newIndex < newLines.length) {
        lines.push({ kind: "addition", text: newLines[newIndex] ?? "" });
        newIndex += 1;
    }

    return lines;
}

export function longestCommonSubsequenceLength(
    oldLines: readonly string[],
    newLines: readonly string[],
): number {
    const { prefix, oldEnd, newEnd } = findCommonEnds(oldLines, newLines);
    const width = newEnd - prefix + 1;
    let previousRow = new Int32Array(width);
    let currentRow = new Int32Array(width);
    for (let oldIndex = prefix; oldIndex < oldEnd; oldIndex += 1) {
        const oldLine = oldLines[oldIndex];
        currentRow[0] = 0;

        for (let newIndex = prefix; newIndex < newEnd; newIndex += 1) {
            const column = newIndex - prefix;
            if (oldLine === newLines[newIndex]) {
                currentRow[column + 1] = (previousRow[column] ?? 0) + 1;
            } else {
                currentRow[column + 1] = Math.max(
                    previousRow[column + 1] ?? 0,
                    currentRow[column] ?? 0,
                );
            }
        }

        const completedRow = currentRow;
        currentRow = previousRow;
        previousRow = completedRow;
    }

    return prefix + (oldLines.length - oldEnd) + (previousRow[width - 1] ?? 0);
}
