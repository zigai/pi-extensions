import assert from "node:assert/strict";
import {
    getKeybindings,
    rgbColor,
    stripTerminalSequences,
    visibleWidth,
    type OverlayBounds,
    type OverlayHandle,
    type TuiInputListener,
    type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { test } from "vitest";

import {
    AnchoredPopoverComponent,
    containsPoint,
    createHoverController,
    hasChromeItemAction,
    hitTest,
    isShortcutId,
    isTerminalFocusOut,
    observeTerminalInput,
    parseSgrMousePacket,
    styleHoverSegment,
    type HitRect,
    type HoverTui,
    type PopoverItem,
    type PopoverTheme,
} from "../src/index.ts";

function makeMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 44,
        width: 100,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

function createFakeHoverTui() {
    const listeners = new Set<TuiInputListener>();
    let renderCount = 0;
    const tui: HoverTui = {
        addInputListener(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        requestRender() {
            renderCount += 1;
        },
    };

    const emitInput = (data: string) => {
        let consumed = false;
        for (const listener of listeners) {
            const result = listener(data);
            if (result?.consume === true) consumed = true;
        }

        return consumed;
    };

    return {
        tui,
        emitInput,
        get renderCount() {
            return renderCount;
        },
        get listenerCount() {
            return listeners.size;
        },
    };
}

function createFakeTheme(): PopoverTheme {
    return {
        fg(_role, text) {
            return text;
        },
        bg(_role, text) {
            return `\u001b[44m${text}\u001b[49m`;
        },
    };
}

function createFakeOverlayHandle(bounds: OverlayBounds): OverlayHandle {
    return {
        hide(): void {},
        setHidden(): void {},
        isHidden(): boolean {
            return false;
        },
        focus(): void {},
        unfocus(): void {},
        isFocused(): boolean {
            return true;
        },
        getBounds(): OverlayBounds {
            return bounds;
        },
    };
}

test("hitTest and containsPoint respect half-open bounds", () => {
    const zones: readonly HitRect<"a" | "b">[] = [
        { id: "a", x: 2, y: 0, width: 5, height: 1 },
        { id: "b", x: 10, y: 0, width: 4, height: 1 },
    ];

    assert.equal(containsPoint({ x: 2, y: 0, width: 0, height: 1 }, 2, 0), false);
    assert.equal(hitTest(zones, 1, 0), undefined);
    assert.equal(hitTest(zones, 2, 0)?.id, "a");
    assert.equal(hitTest(zones, 6, 0)?.id, "a");
    assert.equal(hitTest(zones, 7, 0), undefined);
    assert.equal(hitTest(zones, 10, 0)?.id, "b");
    assert.equal(hitTest(zones, 10, 1), undefined);
});

test("parseSgrMousePacket distinguishes move, wheel, press, drag, release, and focus-out", () => {
    assert.equal(isTerminalFocusOut("\u001b[O"), true);
    assert.equal(isTerminalFocusOut("\u001b[I"), false);
    const move = parseSgrMousePacket("\u001b[<35;12;5M");
    assert.deepEqual(move, {
        button: 35,
        x: 11,
        y: 4,
        release: false,
        isMove: true,
        isDrag: false,
        isWheel: false,
        isPress: false,
    });

    const wheel = parseSgrMousePacket("\u001b[<64;10;20M");
    assert.ok(wheel);
    assert.equal(wheel.isWheel, true);
    assert.equal(wheel.isMove, false);
    const press = parseSgrMousePacket("\u001b[<0;1;1M");
    assert.ok(press);
    assert.equal(press.isPress, true);
    assert.equal(press.x, 0);
    assert.equal(press.y, 0);
    const drag = parseSgrMousePacket("\u001b[<32;4;8M");
    assert.ok(drag);
    assert.equal(drag.isDrag, true);
    assert.equal(drag.isMove, false);
    const release = parseSgrMousePacket("\u001b[<0;1;1m");
    assert.ok(release);
    assert.equal(release.release, true);
    assert.equal(release.isPress, false);
    assert.equal(parseSgrMousePacket("hello"), undefined);
});

test("HoverController dirty-checks moves and clears hover on leave, focus-out, and wheel", () => {
    const fake = createFakeHoverTui();
    const transitions: Array<[string | undefined, string | undefined]> = [];

    const zones: readonly HitRect<"branch" | "model">[] = [
        { id: "branch", x: 1, y: 0, width: 8, height: 1 },
        { id: "model", x: 12, y: 0, width: 10, height: 1 },
    ];

    const controller = createHoverController<"branch" | "model">({
        tui: fake.tui,
        clearOnWheel: true,
        onChange(next, previous) {
            transitions.push([next, previous]);
        },
    });

    const enter = controller.handleMove(makeMouseEvent({ x: 3, screenX: 3, screenY: 44 }), zones);
    assert.deepEqual(enter, { handled: true, render: true });
    assert.equal(controller.hoveredId, "branch");
    const stay = controller.handleMove(makeMouseEvent({ x: 5, screenX: 5, screenY: 44 }), zones);
    assert.equal(stay, undefined);
    assert.equal(transitions.length, 1);
    assert.equal(fake.emitInput("\u001b[<35;5;20M"), false);
    assert.equal(controller.hoveredId, undefined);
    assert.equal(fake.renderCount, 1);
    controller.handleMove(makeMouseEvent({ x: 14, screenX: 14, screenY: 44 }), zones);
    assert.equal(controller.hoveredId, "model");
    fake.emitInput("\u001b[O");
    assert.equal(controller.hoveredId, undefined);
    assert.equal(fake.renderCount, 2);
    controller.handleMove(makeMouseEvent({ x: 14, screenX: 14, screenY: 44 }), zones);
    fake.emitInput("\u001b[<64;14;45M");
    assert.equal(controller.hoveredId, undefined);
    assert.equal(fake.renderCount, 3);
    controller.dispose();
    assert.equal(fake.listenerCount, 0);
});

test("HoverController keeps hover on wheel when clearOnWheel is false", () => {
    const fake = createFakeHoverTui();

    const zones: readonly HitRect<"thinking">[] = [
        { id: "thinking", x: 0, y: 0, width: 8, height: 1 },
    ];

    const controller = createHoverController<"thinking">({
        tui: fake.tui,
        clearOnWheel: false,
    });

    controller.handleMove(makeMouseEvent({ x: 2, screenX: 2, screenY: 44 }), zones);
    fake.emitInput("\u001b[<64;2;45M");
    assert.equal(controller.hoveredId, "thinking");
    assert.equal(fake.renderCount, 0);
    assert.equal(controller.clear(), true);
    assert.equal(controller.clear(), false);
    controller.dispose();
});

test("styleHoverSegment preserves visible width with blended theme colors", () => {
    const styled = styleHoverSegment("master", {
        colors: {
            background: rgbColor(20, 20, 24),
            selectedBg: rgbColor(60, 80, 120),
            text: rgbColor(235, 235, 245),
        },
        getColorMode: () => "truecolor",
    });

    assert.equal(visibleWidth(styled), 6);
    assert.equal(stripTerminalSequences(styled), "master");
    assert.equal(styled.includes("\u001b[48;2;"), true);
});

test("AnchoredPopoverComponent handles hover, click, wheel, keyboard filter, and outside click", () => {
    const fake = createFakeHoverTui();

    const items: readonly PopoverItem<string>[] = [
        { id: "off", value: "off", label: "off" },
        { id: "low", value: "low", label: "low" },
        { id: "medium", value: "medium", label: "medium", active: true },
        { id: "high", value: "high", label: "high" },
    ];

    let resolved: string | undefined = "UNSET";
    const popover = new AnchoredPopoverComponent(
        fake.tui,
        createFakeTheme(),
        getKeybindings(),
        {
            title: "Thinking",
            items,
            anchor: { col: 10, row: 44 },
            searchable: true,
            maxVisible: 2,
        },
        (value) => {
            resolved = value;
        },
    );
    popover.setOverlayHandle(createFakeOverlayHandle({ col: 10, row: 38, width: 24, height: 4 }));
    const lines = popover.render(24);
    assert.equal(lines.length, 4);
    assert.equal(stripTerminalSequences(lines[0] ?? "").includes("Thinking"), true);
    assert.equal(
        lines.some((line) => stripTerminalSequences(line).includes("/ filter")),
        false,
    );

    const firstMove = popover.handleMouse(
        makeMouseEvent({
            type: "move",
            x: 4,
            y: 1,
            screenX: 14,
            screenY: 39,
            width: 24,
            height: 4,
        }),
    );
    assert.deepEqual(firstMove, { handled: true, render: true });

    const sameRowMove = popover.handleMouse(
        makeMouseEvent({
            type: "move",
            x: 8,
            y: 1,
            screenX: 18,
            screenY: 39,
            width: 24,
            height: 4,
        }),
    );
    assert.deepEqual(sameRowMove, { handled: true, render: false });
    popover.handleInput("h");
    popover.handleInput("g");
    const filteredLines = popover.render(24);
    assert.equal(
        filteredLines.some((line) => stripTerminalSequences(line).includes("high")),
        true,
    );

    popover.handleMouse(
        makeMouseEvent({
            type: "press",
            button: "left",
            x: 4,
            y: 1,
            screenX: 14,
            screenY: 39,
            width: 24,
            height: 4,
        }),
    );
    popover.handleMouse(
        makeMouseEvent({
            type: "click",
            button: "left",
            x: 4,
            y: 1,
            screenX: 14,
            screenY: 39,
            width: 24,
            height: 4,
        }),
    );

    assert.equal(resolved, "high");
    assert.equal(fake.listenerCount, 0);
    let dismissed: string | undefined = "UNSET";
    const dismissPopover = new AnchoredPopoverComponent(
        fake.tui,
        createFakeTheme(),
        getKeybindings(),
        {
            title: "Thinking",
            items,
            anchor: { col: 10, row: 44 },
            searchable: false,
        },
        (value) => {
            dismissed = value;
        },
    );
    dismissPopover.setOverlayHandle(
        createFakeOverlayHandle({ col: 10, row: 38, width: 24, height: 6 }),
    );
    assert.equal(fake.emitInput("\u001b[<35;2;2M"), false);
    assert.equal(fake.emitInput("\u001b[<0;2;2M"), true);
    assert.equal(dismissed, undefined);
    assert.equal(fake.listenerCount, 0);
});

test("HoverController clears hover even when a built-in viewport listener consumes SGR mouse events", () => {
    const order: string[] = [];

    const inputListeners = new Set<TuiInputListener>([
        () => {
            order.push("viewport");
            return { consume: true };
        },
    ]);

    let renders = 0;
    const tui = {
        inputListeners,
        addInputListener(listener: TuiInputListener) {
            this.inputListeners.add(listener);

            return () => {
                this.inputListeners.delete(listener);
            };
        },
        requestRender() {
            renders += 1;
        },
    };
    const zones: readonly HitRect<"branch">[] = [{ id: "branch", x: 1, y: 0, width: 6, height: 1 }];
    const controller = createHoverController<"branch">({ tui, clearOnWheel: false });

    controller.handleMove(makeMouseEvent({ x: 2, screenX: 2, screenY: 44 }), zones);
    assert.equal(controller.hoveredId, "branch");

    for (const listener of tui.inputListeners) {
        const result = listener("\u001b[<35;20;10M");
        if (result?.consume === true) break;
    }

    assert.equal(controller.hoveredId, undefined);
    assert.equal(renders, 1);
    assert.deepEqual(order, ["viewport"]);
    controller.dispose();
    assert.equal(tui.inputListeners.size, 1);
});

test("AnchoredPopoverComponent renders headerLines above a divider and offsets item hit rows", () => {
    const fake = createFakeHoverTui();
    let picked: string | undefined;
    const popover = new AnchoredPopoverComponent(
        fake.tui,
        createFakeTheme(),
        getKeybindings(),
        {
            title: "Context",
            headerLines: ["523k used · 477k free", "↑1.2M ↓48k · 91% cache"],
            items: [
                { id: "compact", value: "compact", label: "Compact" },
                { id: "focus", value: "focus", label: "Compact with focus…" },
            ],
            anchor: { col: 80, row: 44 },
            searchable: false,
        },
        (value) => {
            picked = value;
        },
    );

    const lines = popover.render(30).map(stripTerminalSequences);

    // 1 top + 2 header + 1 divider + 2 items + 1 bottom = 7 rows
    assert.equal(lines.length, 7);
    assert.equal(lines[1]?.includes("523k used · 477k free"), true);
    assert.equal(lines[3]?.startsWith("├"), true);

    // Moving over header row (y=1) does not hover any item
    assert.deepEqual(
        popover.handleMouse(makeMouseEvent({ type: "move", x: 4, y: 1, width: 30, height: 7 })),
        { handled: true, render: false },
    );

    // Moving over first item row (y=4) hovers "Compact"
    assert.deepEqual(
        popover.handleMouse(makeMouseEvent({ type: "move", x: 4, y: 4, width: 30, height: 7 })),
        { handled: true, render: true },
    );

    // Clicking second item row (y=5) picks "focus"
    popover.handleMouse(
        makeMouseEvent({ type: "press", button: "left", x: 4, y: 5, width: 30, height: 7 }),
    );
    popover.handleMouse(
        makeMouseEvent({ type: "click", button: "left", x: 4, y: 5, width: 30, height: 7 }),
    );

    assert.equal(picked, "focus");
    popover.dispose();
});

test("isShortcutId and hasChromeItemAction validate shortcut chords and interactive definitions", () => {
    assert.equal(isShortcutId("alt+b"), true);
    assert.equal(isShortcutId("ctrl+shift+p"), true);
    assert.equal(isShortcutId("ctrl++"), true);
    assert.equal(isShortcutId("ctrl+ctrl+a"), false);
    assert.equal(isShortcutId("bogus+a"), false);
    assert.equal(isShortcutId(""), false);
    assert.equal(hasChromeItemAction(undefined), false);
    assert.equal(hasChromeItemAction({ description: "only desc" }), false);
    assert.equal(hasChromeItemAction({ onActivate() {} }), true);
    assert.equal(
        hasChromeItemAction({
            component: () => ({ render: () => ["hi"], invalidate() {} }),
        }),
        true,
    );
});

test("observeTerminalInput does not re-dispatch during live Set iteration", () => {
    const inputListeners = new Set<TuiInputListener>();
    const tui: HoverTui & { inputListeners: Set<TuiInputListener> } = {
        inputListeners,
        requestRender() {},
    };
    const calls: string[] = [];

    inputListeners.add((data) => {
        calls.push(`existing:${data}`);
        observeTerminalInput(tui, (innerData) => {
            calls.push(`added:${innerData}`);
            return undefined;
        });
        return undefined;
    });

    for (const listener of tui.inputListeners) {
        listener("pkt");
        if (calls.length > 5) break;
    }

    assert.deepEqual(calls, ["existing:pkt"]);
    assert.equal(tui.inputListeners.size, 2);
});
