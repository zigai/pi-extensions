import assert from "node:assert/strict";
import {
    Loader,
    TuiMainScreen,
    rgbColor,
    stripTerminalSequences,
    visibleWidth,
    type Component,
    type Terminal,
    type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { PopoverAnchor } from "@zigai/pi-tui-mouse";
import { afterEach, test } from "vitest";

import { registerStatusBarSegment } from "../src/api.ts";
import { registerStatusBarSegmentShortcuts } from "../src/index.ts";
import { installLoaderPatch, setStatusBarActiveSegmentInteraction } from "../src/loader-patch.ts";
import { renderRightMessage } from "../src/right-message.ts";
import { resetStatusBarStateForTests } from "../src/status-bar-api.ts";
import {
    WorkedForWidgetController,
    type WorkedForWidgetContext,
} from "../src/worked-for-widget.ts";

class NullTerminal implements Terminal {
    columns = 120;
    rows = 30;

    get kittyProtocolActive(): boolean {
        return false;
    }

    start(): void {}

    stop(): void {}

    async drainInput(): Promise<void> {}

    write(): void {}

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

function makeMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 26,
        width: 120,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

afterEach(() => {
    setStatusBarActiveSegmentInteraction(false, undefined);
    resetStatusBarStateForTests();
});

test("idle status bar widget highlights interactive segments on hover and dispatches clicks", () => {
    const segment = registerStatusBarSegment({
        id: "demo.jobs",
        text: "2 shells running",
        description: "Open background jobs",
        component: () => ({ render: () => ["Jobs"], invalidate() {} }),
    });
    const passiveSegment = registerStatusBarSegment({
        id: "demo.info",
        text: "readonly",
    });

    const tui = new TuiMainScreen(new NullTerminal());
    const theme = {
        colors: {
            background: rgbColor(20, 20, 24),
            selectedBg: rgbColor(60, 80, 120),
            text: rgbColor(240, 240, 250),
        },
        getColorMode: () => "truecolor" as const,
        fg(_role: "dim" | "text" | "muted" | "accent" | "borderMuted", text: string) {
            return text;
        },
        bg(_role: "selectedBg" | "userMessageBg", text: string) {
            return `\u001b[44m${text}\u001b[49m`;
        },
    };
    let widgetComponent: (Component & { dispose?(): void }) | undefined;
    const ctx: WorkedForWidgetContext = {
        hasUI: true,
        ui: {
            setWidget(_key, factory) {
                widgetComponent?.dispose?.();
                widgetComponent = undefined;
                if (factory !== undefined) {
                    widgetComponent = factory(tui, theme);
                }
            },
        },
    };
    const clicks: Array<{ id: string; anchor: PopoverAnchor }> = [];
    const widgetController = new WorkedForWidgetController();

    try {
        widgetController.set(ctx, "4s", undefined, {
            interactiveMouse: true,
            onSegmentClick(id, anchor) {
                clicks.push({ id, anchor });
            },
        });

        assert.ok(widgetComponent);
        const baseline = widgetComponent.render(120)[0] ?? "";
        const plain = stripTerminalSequences(baseline);
        const baselineWidth = visibleWidth(baseline);
        const jobsCol = plain.indexOf("2 shells running");
        const passiveCol = plain.indexOf("readonly");
        assert.equal(jobsCol > 0, true);
        assert.equal(passiveCol > 0, true);

        // Passive segment does not react to hover
        assert.equal(
            widgetComponent.handleMouse?.(
                makeMouseEvent({ x: passiveCol + 1, screenX: passiveCol + 1 }),
            ),
            undefined,
        );

        // Interactive segment highlights on hover without changing width
        const hover = widgetComponent.handleMouse?.(
            makeMouseEvent({ x: jobsCol + 2, screenX: jobsCol + 2 }),
        );
        assert.deepEqual(hover, { handled: true, render: true });
        const hoveredLine = widgetComponent.render(120)[0] ?? "";
        assert.equal(visibleWidth(hoveredLine), baselineWidth);
        assert.equal(hoveredLine.includes("\u001b[48;2;"), true);

        // Anchor lookup returns exact rendered column for keyboard shortcuts
        const anchor = widgetController.getSegmentAnchor(ctx, "demo.jobs");
        assert.ok(anchor);
        assert.equal(anchor.col, jobsCol);
        assert.equal(anchor.width, "2 shells running".length);

        // Click dispatches segment id and anchor
        const click = widgetComponent.handleMouse?.(
            makeMouseEvent({
                type: "click",
                button: "left",
                x: jobsCol + 2,
                screenX: jobsCol + 2,
                screenY: 26,
            }),
        );
        assert.deepEqual(click, { handled: true, render: true });
        assert.equal(clicks.length, 1);
        assert.equal(clicks[0]?.id, "demo.jobs");
        assert.equal(clicks[0]?.anchor.col, jobsCol);
    } finally {
        widgetComponent?.dispose?.();
        segment.dispose();
        passiveSegment.dispose();
    }
});

test("active status bar loader supports hover and click on multiple interactive right segments", () => {
    const deactivate = installLoaderPatch();
    const first = registerStatusBarSegment({
        id: "demo.active.a",
        states: ["active"],
        priority: 10,
        text: "2 shells running",
        onActivate() {},
    });
    const second = registerStatusBarSegment({
        id: "demo.active.b",
        states: ["active"],
        priority: 20,
        text: "3 monitors",
        onActivate() {},
    });
    const clicks: Array<{ id: string; anchor: PopoverAnchor }> = [];
    setStatusBarActiveSegmentInteraction(true, (id, anchor) => {
        clicks.push({ id, anchor });
    });

    const tui = new TuiMainScreen(new NullTerminal());
    const loader = new Loader(
        tui,
        (text) => text,
        (text) => text,
        "Working...",
    );

    try {
        loader.start();
        const lines = loader.render(100);
        const lastRow = lines.length - 1;
        const plain = stripTerminalSequences(lines[lastRow] ?? "");
        const firstCol = plain.indexOf("2 shells running");
        const secondCol = plain.indexOf("3 monitors");
        assert.equal(firstCol > 0, true);
        assert.equal(secondCol > firstCol, true);
        const mouseable: Component = loader;
        const hover = mouseable.handleMouse?.(
            makeMouseEvent({
                x: secondCol + 1,
                y: lastRow,
                screenX: secondCol + 1,
                screenY: 25,
                width: 100,
                height: lines.length,
            }),
        );
        assert.deepEqual(hover, { handled: true, render: true });

        const clickFirst = mouseable.handleMouse?.(
            makeMouseEvent({
                type: "click",
                button: "left",
                x: firstCol + 1,
                y: lastRow,
                screenX: firstCol + 1,
                screenY: 25,
                width: 100,
                height: lines.length,
            }),
        );
        assert.deepEqual(clickFirst, { handled: true, render: true });

        const clickSecond = mouseable.handleMouse?.(
            makeMouseEvent({
                type: "click",
                button: "left",
                x: secondCol + 1,
                y: lastRow,
                screenX: secondCol + 1,
                screenY: 25,
                width: 100,
                height: lines.length,
            }),
        );
        assert.deepEqual(clickSecond, { handled: true, render: true });
        assert.equal(clicks.length, 2);
        assert.equal(clicks[0]?.id, "demo.active.a");
        assert.equal(clicks[0]?.anchor.col, firstCol);
        assert.equal(clicks[1]?.id, "demo.active.b");
        assert.equal(clicks[1]?.anchor.col, secondCol);
    } finally {
        loader.stop();
        first.dispose();
        second.dispose();
        deactivate();
    }
});

test("registerStatusBarSegmentShortcuts registers configured segment shortcuts", () => {
    const segment = registerStatusBarSegment({
        id: "demo.jobs",
        text: "2 shells running",
        description: "Open background jobs",
        onActivate() {},
    });
    const registered: Array<{ shortcut: string; description?: string }> = [];

    try {
        registerStatusBarSegmentShortcuts(
            {
                registerShortcut(shortcut, options) {
                    registered.push({ shortcut, description: options.description });
                },
            },
            {
                "demo.jobs": "alt+j",
                "demo.other": null,
            },
            () => {},
        );

        assert.deepEqual(registered, [{ shortcut: "alt+j", description: "Open background jobs" }]);
    } finally {
        segment.dispose();
    }
});

test("renderRightMessage omits trailing separator when a later active segment has zero visible width", () => {
    const first = registerStatusBarSegment({
        id: "demo.active.first",
        text: "first",
        states: ["active"],
        priority: 1,
    });
    const zero = registerStatusBarSegment({
        id: "demo.active.zero",
        text: "\x1b[2m\x1b[22m",
        states: ["active"],
        priority: 2,
    });

    try {
        const rendered = renderRightMessage(0, 80, (text) => text);
        assert.ok(rendered !== undefined);
        assert.equal(rendered.text.endsWith(" · "), false);
    } finally {
        first.dispose();
        zero.dispose();
    }
});
