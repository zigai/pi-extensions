export type ScreenRect = {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
};

export type HitRect<TId extends string = string> = ScreenRect & {
    readonly id: TId;
};

export type SgrMousePacket = {
    readonly button: number;
    readonly x: number;
    readonly y: number;
    readonly release: boolean;
    readonly isMove: boolean;
    readonly isDrag: boolean;
    readonly isWheel: boolean;
    readonly isPress: boolean;
};

const FOCUS_OUT_SEQUENCE = "\u001b[O";
const SGR_MOUSE_PREFIX = "\u001b[<";
const SGR_MOUSE_BODY_PATTERN = /^(\d+);(\d+);(\d+)([Mm])$/;

export function containsPoint(rect: ScreenRect, x: number, y: number): boolean {
    if (rect.width <= 0 || rect.height <= 0) return false;

    return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

export function hitTest<TId extends string>(
    zones: readonly HitRect<TId>[],
    x: number,
    y: number,
): HitRect<TId> | undefined {
    for (const zone of zones) {
        if (containsPoint(zone, x, y)) return zone;
    }

    return undefined;
}

export function isTerminalFocusOut(data: string): boolean {
    return data === FOCUS_OUT_SEQUENCE;
}

export function parseSgrMousePacket(data: string): SgrMousePacket | undefined {
    if (!data.startsWith(SGR_MOUSE_PREFIX)) return undefined;

    const match = SGR_MOUSE_BODY_PATTERN.exec(data.slice(SGR_MOUSE_PREFIX.length));
    if (match === null) return undefined;

    const button = Number.parseInt(match[1], 10);
    const x = Number.parseInt(match[2], 10) - 1;
    const y = Number.parseInt(match[3], 10) - 1;
    const release = match[4] === "m";
    const isWheel = (button & 64) !== 0;
    const isMotion = !isWheel && !release && (button & 32) !== 0;
    const lowBits = button & 3;
    const isMove = isMotion && lowBits === 3;
    const isDrag = isMotion && lowBits !== 3;
    const isPress = !isWheel && !release && !isMotion;
    return {
        button,
        x,
        y,
        release,
        isMove,
        isDrag,
        isWheel,
        isPress,
    };
}
