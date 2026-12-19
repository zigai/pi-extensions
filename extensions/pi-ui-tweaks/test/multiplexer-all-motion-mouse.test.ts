import assert from "node:assert/strict";
import {
    TuiAltScreen,
    TuiMainScreen,
    type Component,
    type TUI,
    type Terminal,
} from "@earendil-works/pi-tui";
import { test } from "vitest";

import {
    ENABLE_ALL_MOTION_MOUSE,
    ENABLE_ANY_EVENT_MOUSE,
    ENABLE_BUTTON_MOTION_MOUSE,
    REVERT_TO_BUTTON_MOTION_MOUSE,
    installMultiplexerAllMotionMousePatch,
    isMultiplexerEnvironment,
    type MultiplexerAllMotionMouseContext,
} from "../src/multiplexer-all-motion-mouse.ts";
import { captureDiagnostics } from "./capture-diagnostics.ts";

class RecordingTerminal implements Terminal {
    columns = 80;
    rows = 24;
    readonly writes: string[] = [];

    get kittyProtocolActive(): boolean {
        return false;
    }

    start(): void {}

    stop(): void {}

    async drainInput(): Promise<void> {}

    write(data: string): void {
        this.writes.push(data);
    }

    moveBy(): void {}

    hideCursor(): void {}

    showCursor(): void {}

    clearLine(): void {}

    clearFromCursor(): void {}

    clearScreen(): void {}

    setTitle(): void {}

    setProgress(): void {}

    setProgramStatus(): void {}
}

function createFakeAltScreenPrototype() {
    const terminal = new RecordingTerminal();
    const proto = {
        beforeTerminalStart(this: { terminal?: { write(data: string): void } }): void {
            this.terminal?.write(
                `\u001b[?1049h\u001b[?7l${ENABLE_BUTTON_MOTION_MOUSE}\u001b[2J\u001b[H\u001b[?25l`,
            );
        },
    };

    return { proto, terminal };
}

function createContext(liveTui?: TUI): MultiplexerAllMotionMouseContext {
    return {
        hasUI: liveTui !== undefined,
        ui: {
            setWidget(_key: string, content: ((tui: TUI) => Component) | undefined): void {
                if (content !== undefined && liveTui !== undefined) {
                    content(liveTui);
                }
            },
        },
    };
}

test("detects tmux, zellij, screen, and direct terminal environments", () => {
    assert.equal(isMultiplexerEnvironment({ TERM: "xterm-256color" }), false);
    assert.equal(isMultiplexerEnvironment({ TMUX: "/tmp/tmux-1000/default,1,0" }), true);
    assert.equal(isMultiplexerEnvironment({ ZELLIJ: "0" }), true);
    assert.equal(isMultiplexerEnvironment({ STY: "1234.pts-0.host" }), true);
    assert.equal(isMultiplexerEnvironment({ TERM: "tmux-256color" }), true);
    assert.equal(isMultiplexerEnvironment({ TERM: "SCREEN-256color" }), true);
});

test("upgrades button-motion mouse sequence to all-motion on beforeTerminalStart", () => {
    const { proto, terminal } = createFakeAltScreenPrototype();
    const handle = installMultiplexerAllMotionMousePatch(
        createContext(),
        { fullscreenMultiplexerAllMotionMouse: true },
        proto,
        { TMUX: "/tmp/tmux" },
    );

    try {
        proto.beforeTerminalStart.call({ terminal });
        assert.equal(terminal.writes.length, 1);
        assert.equal(terminal.writes[0]?.includes(ENABLE_ALL_MOTION_MOUSE), true);
        assert.equal(terminal.writes[0]?.includes(ENABLE_BUTTON_MOTION_MOUSE), false);
        handle.update({ fullscreenMultiplexerAllMotionMouse: false });
        proto.beforeTerminalStart.call({ terminal });
        assert.equal(terminal.writes.length, 2);
        assert.equal(terminal.writes[1]?.includes(ENABLE_BUTTON_MOTION_MOUSE), true);
        assert.equal(terminal.writes[1]?.includes(ENABLE_ANY_EVENT_MOUSE), false);
    } finally {
        handle.dispose();
    }

    proto.beforeTerminalStart.call({ terminal });
    assert.equal(terminal.writes.length, 3);
    assert.equal(terminal.writes[2]?.includes(ENABLE_BUTTON_MOTION_MOUSE), true);
});

test("does not inject ?1003h when mouse tracking is disabled or already all-motion", () => {
    const terminal = new RecordingTerminal();
    let emit = "\u001b[?1049h\u001b[?7l\u001b[2J\u001b[H\u001b[?25l";
    const proto = {
        beforeTerminalStart(this: { terminal?: { write(data: string): void } }): void {
            this.terminal?.write(emit);
        },
    };
    const handle = installMultiplexerAllMotionMousePatch(
        createContext(),
        { fullscreenMultiplexerAllMotionMouse: true },
        proto,
        { TMUX: "/tmp/tmux" },
    );

    try {
        proto.beforeTerminalStart.call({ terminal });
        assert.equal(terminal.writes[0], emit);
        emit = `\u001b[?1049h\u001b[?7l${ENABLE_ALL_MOTION_MOUSE}\u001b[2J\u001b[H\u001b[?25l`;
        proto.beforeTerminalStart.call({ terminal });
        assert.equal(terminal.writes[1], emit);
    } finally {
        handle.dispose();
    }
});

test("immediately upgrades a started TuiAltScreen in tmux and reverts on update(false)", () => {
    const previousTmux = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-1000/default,1,0";
    const terminal = new RecordingTerminal();
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });

    try {
        tui.start();
        const writesBeforePatch = terminal.writes.length;
        const handle = installMultiplexerAllMotionMousePatch(
            createContext(tui),
            { fullscreenMultiplexerAllMotionMouse: true },
            undefined,
            { TMUX: "/tmp/tmux-1000/default,1,0" },
        );

        try {
            assert.deepEqual(terminal.writes.slice(writesBeforePatch), [ENABLE_ANY_EVENT_MOUSE]);
            handle.update({ fullscreenMultiplexerAllMotionMouse: true });
            assert.deepEqual(terminal.writes.slice(writesBeforePatch), [ENABLE_ANY_EVENT_MOUSE]);
            handle.update({ fullscreenMultiplexerAllMotionMouse: false });
            assert.deepEqual(terminal.writes.slice(writesBeforePatch), [
                ENABLE_ANY_EVENT_MOUSE,
                REVERT_TO_BUTTON_MOTION_MOUSE,
            ]);

            handle.update({ fullscreenMultiplexerAllMotionMouse: true });
            assert.deepEqual(terminal.writes.slice(writesBeforePatch), [
                ENABLE_ANY_EVENT_MOUSE,
                REVERT_TO_BUTTON_MOTION_MOUSE,
                ENABLE_ANY_EVENT_MOUSE,
            ]);
        } finally {
            // Dispose must not write mouse-enable sequences during shutdown.
            handle.dispose();
            handle.dispose();
        }

        assert.equal(terminal.writes.length, writesBeforePatch + 3);
    } finally {
        tui.stop();

        if (previousTmux === undefined) {
            delete process.env.TMUX;
        } else {
            process.env.TMUX = previousTmux;
        }
    }
});

test("skips live terminal upgrade outside multiplexers or when fullscreen mouse is inactive", () => {
    const directTerminal = new RecordingTerminal();
    const directTui = new TuiAltScreen(directTerminal, false, undefined, { mouse: true });

    try {
        directTui.start();
        const writesBeforePatch = directTerminal.writes.length;
        const directHandle = installMultiplexerAllMotionMousePatch(
            createContext(directTui),
            { fullscreenMultiplexerAllMotionMouse: true },
            undefined,
            { TERM: "xterm-ghostty" },
        );
        directHandle.dispose();
        assert.deepEqual(directTerminal.writes.slice(writesBeforePatch), []);
    } finally {
        directTui.stop();
    }

    const regularTerminal = new RecordingTerminal();
    const regularTui = new TuiMainScreen(regularTerminal);

    try {
        regularTui.start();
        const writesBeforePatch = regularTerminal.writes.length;
        const handle = installMultiplexerAllMotionMousePatch(
            createContext(regularTui),
            { fullscreenMultiplexerAllMotionMouse: true },
            undefined,
            { TMUX: "/tmp/tmux" },
        );
        handle.dispose();
        assert.deepEqual(regularTerminal.writes.slice(writesBeforePatch), []);
    } finally {
        regularTui.stop();
    }

    const mouseDisabledTerminal = new RecordingTerminal();
    const mouseDisabledTui = new TuiAltScreen(mouseDisabledTerminal, false, undefined, {
        mouse: false,
    });

    try {
        mouseDisabledTui.start();
        const writesBeforePatch = mouseDisabledTerminal.writes.length;
        const handle = installMultiplexerAllMotionMousePatch(
            createContext(mouseDisabledTui),
            { fullscreenMultiplexerAllMotionMouse: true },
            undefined,
            { TMUX: "/tmp/tmux" },
        );
        handle.dispose();
        assert.deepEqual(mouseDisabledTerminal.writes.slice(writesBeforePatch), []);
    } finally {
        mouseDisabledTui.stop();
    }

    const stoppedTerminal = new RecordingTerminal();
    const stoppedTui = new TuiAltScreen(stoppedTerminal, false, undefined, { mouse: true });
    stoppedTui.start();
    stoppedTui.stop();
    const writesAfterStop = stoppedTerminal.writes.length;
    const stoppedHandle = installMultiplexerAllMotionMousePatch(
        createContext(stoppedTui),
        { fullscreenMultiplexerAllMotionMouse: true },
        undefined,
        { TMUX: "/tmp/tmux" },
    );
    stoppedHandle.dispose();
    assert.deepEqual(stoppedTerminal.writes.slice(writesAfterStop), []);
});

test("warns and returns a no-op handle when TuiAltScreen prototype is unavailable", async () => {
    const diagnostics = await captureDiagnostics(() => {
        const handle = installMultiplexerAllMotionMousePatch(
            createContext(),
            { fullscreenMultiplexerAllMotionMouse: true },
            null,
            { TMUX: "/tmp/tmux" },
        );
        handle.update({ fullscreenMultiplexerAllMotionMouse: false });
        handle.dispose();
    });

    assert.equal(
        diagnostics.some((entry) => entry.message.includes("multiplexer all-motion mouse")),
        true,
    );
});
