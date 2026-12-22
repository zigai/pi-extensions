import {
    backgroundAnsi,
    mixColors,
    styleText,
    visibleWidth,
    type Color,
    type TerminalColorMode,
    type TextStyle,
} from "@earendil-works/pi-tui";

export type HoverStyleTheme = {
    readonly colors?: {
        readonly background?: Color;
        readonly selectedBg?: Color;
        readonly userMessageBg?: Color;
        readonly text?: Color;
    };

    getColorMode?(): TerminalColorMode;
    fg?(role: "text" | "muted" | "dim" | "accent" | "borderMuted", text: string): string;
    bg?(role: "selectedBg" | "userMessageBg", text: string): string;
};

const HOVER_BG_BLEND = 0.55;

export function styleHoverSegment(text: string, theme: HoverStyleTheme | undefined): string {
    if (text.length === 0) return text;

    if (theme !== undefined) {
        const colors = theme.colors;
        const mode = theme.getColorMode?.();
        if (colors !== undefined && mode !== undefined) {
            const baseBg = colors.background;
            const highlightBg = colors.selectedBg ?? colors.userMessageBg;
            if (baseBg !== undefined && highlightBg !== undefined) {
                const blendedBg = mixColors(baseBg, highlightBg, HOVER_BG_BLEND, "oklch");
                const styleOptions: TextStyle = { bg: blendedBg };
                if (colors.text !== undefined) {
                    styleOptions.fg = colors.text;
                }

                return styleText(text, styleOptions, mode);
            }
        }

        if (theme.bg !== undefined) {
            let foreground = text;
            if (theme.fg !== undefined) {
                foreground = theme.fg("text", text);
            }

            return theme.bg("selectedBg", foreground);
        }
    }

    return `\u001b[7m${text}\u001b[27m`;
}

const ESCAPE_CODE = 0x1b;
const OPEN_BRACKET_CODE = 0x5b;
const FALLBACK_HOVER_BG = "\u001b[48;5;238m";
const BACKGROUND_RESET = "\u001b[49m";
const SGR_RESET = "\u001b[0m";
const BG_PROBE = "\u0000";
const graphemeSegmenter = new Intl.Segmenter();

type LineSplit = {
    readonly head: string;
    readonly headWidth: number;
    readonly tail: string;
    readonly tailStyle: string;
};

function resolveHoverBackgroundAnsi(theme: HoverStyleTheme | undefined): string {
    if (theme === undefined) return FALLBACK_HOVER_BG;

    const colors = theme.colors;
    const mode = theme.getColorMode?.();
    if (colors !== undefined && mode !== undefined) {
        const baseBg = colors.background;
        const highlightBg = colors.selectedBg ?? colors.userMessageBg;
        if (baseBg !== undefined && highlightBg !== undefined) {
            return backgroundAnsi(mixColors(baseBg, highlightBg, HOVER_BG_BLEND, "oklch"), mode);
        }
    }

    if (theme.bg !== undefined) {
        const probed = theme.bg("selectedBg", BG_PROBE);
        const probeIndex = probed.indexOf(BG_PROBE);
        if (probeIndex > 0) return probed.slice(0, probeIndex);
    }

    return FALLBACK_HOVER_BG;
}

function isSgrFinalByte(code: number): boolean {
    return code >= 0x40 && code <= 0x7e;
}

function sgrClearsBackground(params: string): boolean {
    if (params === "") return true;

    const tokens = params.split(";");
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        if (token === "" || token === "0" || token === "49") return true;

        if (token === "38" || token === "48") {
            const mode = tokens[index + 1];
            if (mode === "5") {
                index += 3;
            } else if (mode === "2") {
                index += 5;
            } else {
                index += 1;
            }
            continue;
        }

        index += 1;
    }

    return false;
}

function escapeSequenceLength(line: string, start: number): number {
    const introducer = line[start + 1];
    if (introducer === "[") {
        let end = start + 2;
        while (end < line.length && !isSgrFinalByte(line.charCodeAt(end))) end += 1;

        if (end >= line.length) return 0;

        return end + 1 - start;
    }

    if (introducer !== "]" && introducer !== "_") return 0;

    for (let end = start + 2; end < line.length; end += 1) {
        if (line[end] === "\u0007") return end + 1 - start;
        if (line.startsWith("\u001b\\", end)) return end + 2 - start;
    }

    return 0;
}

function appendSgrState(state: string, sequence: string): string {
    if (!sequence.startsWith("\u001b[") || !sequence.endsWith("m")) return state;
    if (sequence === SGR_RESET || sequence === "\u001b[m") return "";

    return state + sequence;
}

function graphemeAt(line: string, start: number): string {
    let end = line.indexOf("\u001b", start + 1);
    if (end === -1) end = line.length;

    return graphemeSegmenter.segment(line.slice(start, end)).containing(0)?.segment ?? line[start];
}

// A wide character straddling the column goes to the tail, so no visible cell moves.
function splitAtColumn(line: string, column: number): LineSplit {
    let cursor = 0;
    let headWidth = 0;
    let tailStyle = "";
    while (cursor < line.length && headWidth < column) {
        if (line.charCodeAt(cursor) === ESCAPE_CODE) {
            const length = escapeSequenceLength(line, cursor);
            if (length > 0) {
                tailStyle = appendSgrState(tailStyle, line.slice(cursor, cursor + length));
                cursor += length;
                continue;
            }
        }

        const grapheme = graphemeAt(line, cursor);
        const graphemeWidth = visibleWidth(grapheme);
        if (headWidth + graphemeWidth > column) break;

        headWidth += graphemeWidth;
        cursor += grapheme.length;
    }

    return { head: line.slice(0, cursor), headWidth, tail: line.slice(cursor), tailStyle };
}

function tintLine(line: string, width: number, hoverBg: string): string {
    let result = hoverBg;
    let cursor = 0;
    while (cursor < line.length) {
        if (
            line.charCodeAt(cursor) !== ESCAPE_CODE ||
            line.charCodeAt(cursor + 1) !== OPEN_BRACKET_CODE
        ) {
            result += line[cursor];
            cursor += 1;
            continue;
        }

        let end = cursor + 2;
        while (end < line.length && !isSgrFinalByte(line.charCodeAt(end))) end += 1;

        if (end >= line.length) {
            result += line.slice(cursor);
            cursor = line.length;
            break;
        }

        const sequence = line.slice(cursor, end + 1);
        result += sequence;
        if (line[end] === "m" && sgrClearsBackground(line.slice(cursor + 2, end))) {
            result += hoverBg;
        }

        cursor = end + 1;
    }

    const padding = width - visibleWidth(line);
    if (padding > 0) result += " ".repeat(padding);

    return result + BACKGROUND_RESET;
}

export function applyRowHoverBackground(
    line: string,
    width: number,
    theme: HoverStyleTheme | undefined,
    maxWidth?: number,
): string {
    const hoverBg = resolveHoverBackgroundAnsi(theme);
    if (maxWidth === undefined || maxWidth >= width) return tintLine(line, width, hoverBg);

    const { head, headWidth, tail, tailStyle } = splitAtColumn(line, maxWidth);
    if (tail === "") return tintLine(head, maxWidth, hoverBg);

    return `${tintLine(head, headWidth, hoverBg)}${SGR_RESET}${tailStyle}${tail}`;
}
