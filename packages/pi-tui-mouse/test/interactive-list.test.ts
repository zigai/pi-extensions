/* oxlint-disable typescript/unbound-method -- Tests compare prototype methods by identity without calling them. */
import assert from "node:assert/strict";
import {
    stripTerminalSequences,
    visibleWidth,
    type TuiInputListener,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { afterEach, describe, test } from "vitest";

import {
    applyRowHoverBackground,
    installInteractiveListMouse,
    type HoverTui,
    type InteractiveListAdapter,
    type InteractiveListMouseHandle,
    type InteractiveListMouseOptions,
    type PatchableListPrototype,
} from "../src/index.ts";

const ESC = "\u001b";
const HOVER_BG = `${ESC}[48;5;238m`;
const BG_RESET = `${ESC}[49m`;

function makeMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 10,
        width: 40,
        height: 6,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

function createFakeTui() {
    const listeners = new Set<TuiInputListener>();
    const tui: HoverTui = {
        addInputListener(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        requestRender() {},
    };

    return {
        tui,
        emitInput(data: string) {
            for (const listener of listeners) listener(data);
        },
        get listenerCount() {
            return listeners.size;
        },
    };
}

const ROW_OFFSET = 1;

class FakeList {
    selected = 0;
    itemCount = 4;
    active = true;
    confirmed: number[] = [];
    selectionChanges = 0;
    inputs: string[] = [];
    delegatedMouse: TuiMouseEvent[] = [];
    readonly lines: readonly string[];

    constructor() {
        this.lines = ["search", "item 0", "item 1", "item 2", "item 3"];
    }

    render(_width: number): readonly string[] {
        return this.lines;
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        this.delegatedMouse.push(event);

        return { handled: true, render: false };
    }

    handleInput(data: string): void {
        this.inputs.push(data);

        if (data === "\r") this.confirmed.push(this.selected);
    }
}

function createAdapter(): InteractiveListAdapter<FakeList> {
    return {
        getItemCount: (list) => list.itemCount,
        getSelectedIndex: (list) => list.selected,
        setSelectedIndex(list, index) {
            list.selected = index;
        },
        getVisibleRowSpans: (list) =>
            Array.from({ length: list.itemCount }, (_unused, itemIndex) => ({
                itemIndex,
                startRow: ROW_OFFSET + itemIndex,
                height: 1,
            })),
        onSelectionChanged(list) {
            list.selectionChanges += 1;
        },
        isActive: (list) => list.active,
    };
}

type Harness = {
    readonly handle: InteractiveListMouseHandle;
    readonly fakeTui: ReturnType<typeof createFakeTui>;
    readonly state: { enabled: boolean };
    readonly originalRender: FakeList["render"];
    readonly originalHandleMouse: FakeList["handleMouse"] | undefined;
};

const installed: InteractiveListMouseHandle[] = [];

afterEach(() => {
    for (const handle of installed.splice(0)) handle.dispose();
});

function installList(
    prototype: object & {
        render: FakeList["render"];
        handleMouse?: FakeList["handleMouse"];
        handleInput?: FakeList["handleInput"];
    },
    extra: {
        hoverOnly?: boolean;
        adapter?: InteractiveListAdapter<FakeList>;
        patchKey?: symbol;
    } = {},
): Harness {
    const fakeTui = createFakeTui();
    const state = { enabled: true };
    const baseOptions: InteractiveListMouseOptions = {
        isEnabled: () => state.enabled,
        getTui: () => fakeTui.tui,
        getTheme: () => undefined,
        patchKey: extra.patchKey ?? Symbol.for("test.interactive-list-mouse"),
    };
    let options = baseOptions;

    if (extra.hoverOnly !== undefined) options = { ...baseOptions, hoverOnly: extra.hoverOnly };

    const originalRender = prototype.render;
    const originalHandleMouse = prototype.handleMouse;
    const handle = installInteractiveListMouse(
        prototype,
        extra.adapter ?? createAdapter(),
        options,
    );
    installed.push(handle);

    return { handle, fakeTui, state, originalRender, originalHandleMouse };
}

function createPrototype() {
    class IsolatedList extends FakeList {}

    return IsolatedList.prototype;
}

function hoverRow(list: FakeList, row: number): TuiMouseEventResult | undefined {
    return list.handleMouse(makeMouseEvent({ type: "move", y: row }));
}

describe("applyRowHoverBackground", () => {
    test("preserves embedded foreground styles and pads to width", () => {
        const line = `${ESC}[32mgreen${ESC}[0m plain`;
        const result = applyRowHoverBackground(line, 30, undefined);
        assert.ok(result.startsWith(`${HOVER_BG}${ESC}[32mgreen`));
        assert.equal(visibleWidth(result), 30);
        assert.equal(stripTerminalSequences(result), `green plain${" ".repeat(19)}`);
        assert.ok(result.endsWith(BG_RESET));
    });

    test("re-injects the hover background after resets that clear it", () => {
        const line = `a${ESC}[0mb${ESC}[mc${ESC}[0;32md${ESC}[49me`;
        const result = applyRowHoverBackground(line, 5, undefined);

        assert.equal(
            result,
            `${HOVER_BG}a${ESC}[0m${HOVER_BG}b${ESC}[m${HOVER_BG}c${ESC}[0;32m${HOVER_BG}d${ESC}[49m${HOVER_BG}e${BG_RESET}`,
        );
    });

    test("does not treat extended color parameters as resets", () => {
        const line = `${ESC}[38;5;0mx${ESC}[48;2;0;0;49my${ESC}[1;31mz`;
        const result = applyRowHoverBackground(line, 3, undefined);
        assert.equal(result, `${HOVER_BG}${line}${BG_RESET}`);
    });

    test("never truncates a line wider than the requested width", () => {
        const result = applyRowHoverBackground("wide line", 4, undefined);
        assert.equal(stripTerminalSequences(result), "wide line");
    });

    test("uses the theme background when a color mode is unavailable", () => {
        const result = applyRowHoverBackground("row", 5, {
            bg: (_role, text) => `${ESC}[48;5;99m${text}${ESC}[49m`,
        });

        assert.ok(result.startsWith(`${ESC}[48;5;99mrow`));
        assert.equal(visibleWidth(result), 5);
    });

    test("tints only the columns before maxWidth and restores the style beyond them", () => {
        const line = `${ESC}[32mleft${ESC}[2m|right`;
        const result = applyRowHoverBackground(line, 10, undefined, 4);

        assert.equal(
            result,
            `${HOVER_BG}${ESC}[32mleft${BG_RESET}${ESC}[0m${ESC}[32m${ESC}[2m|right`,
        );
    });

    test("pads a line shorter than maxWidth only up to maxWidth", () => {
        const result = applyRowHoverBackground("ab", 10, undefined, 4);
        assert.equal(result, `${HOVER_BG}ab  ${BG_RESET}`);
    });

    test("leaves a wide character that straddles maxWidth in place and untinted", () => {
        const result = applyRowHoverBackground("ab世cd", 10, undefined, 3);
        assert.equal(result, `${HOVER_BG}ab${BG_RESET}${ESC}[0m世cd`);
    });

    test("does not count hyperlink sequences toward maxWidth", () => {
        const open = `${ESC}]8;;https://example.com${ESC}\\`;
        const close = `${ESC}]8;;\u0007`;
        const result = applyRowHoverBackground(`${open}link${close} rest`, 20, undefined, 4);
        assert.equal(result, `${HOVER_BG}${open}link${BG_RESET}${ESC}[0m${close} rest`);
    });
});

describe("installInteractiveListMouse hover rendering", () => {
    test("highlights only the hovered row and keeps array identity otherwise", () => {
        const prototype = createPrototype();
        const harness = installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        const untouched = list.render(40);
        assert.equal(untouched, list.lines);
        const result = hoverRow(list, ROW_OFFSET + 2);
        assert.deepEqual(result, { handled: true, render: true });
        const lines = list.render(40);
        assert.notEqual(lines, list.lines);
        assert.equal(lines[0], "search");
        assert.equal(lines[ROW_OFFSET + 1], "item 1");
        assert.ok(lines[ROW_OFFSET + 2]?.startsWith(HOVER_BG));
        assert.equal(visibleWidth(lines[ROW_OFFSET + 2] ?? ""), 40);
        assert.equal(lines[ROW_OFFSET + 3], "item 3");
        assert.equal(harness.fakeTui.listenerCount, 1);
    });

    test("does not double-highlight the selected item", () => {
        const prototype = createPrototype();
        installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);
        list.selected = 1;

        hoverRow(list, ROW_OFFSET + 1);
        assert.equal(list.render(40), list.lines);
    });

    test("honors shouldHighlightHover over the selected-index default", () => {
        const prototype = createPrototype();
        installList(prototype, {
            hoverOnly: true,
            adapter: { ...createAdapter(), shouldHighlightHover: (_list, index) => index !== 3 },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);
        list.selected = 1;

        hoverRow(list, ROW_OFFSET + 1);
        assert.ok(list.render(40)[ROW_OFFSET + 1]?.startsWith(HOVER_BG));
        hoverRow(list, ROW_OFFSET + 3);
        assert.equal(list.render(40), list.lines);
    });

    test("highlights every row of a multi-row item", () => {
        const prototype = createPrototype();
        installList(prototype, {
            hoverOnly: true,
            adapter: {
                ...createAdapter(),
                getVisibleRowSpans: () => [{ itemIndex: 2, startRow: 1, height: 2 }],
            },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, 2);
        const lines = list.render(40);
        assert.ok(lines[1]?.startsWith(HOVER_BG));
        assert.ok(lines[2]?.startsWith(HOVER_BG));
        assert.equal(lines[3], "item 2");
    });

    test("clears hover when the mouse leaves the list rows", () => {
        const prototype = createPrototype();
        installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, ROW_OFFSET + 2);
        assert.notEqual(list.render(40), list.lines);
        assert.deepEqual(hoverRow(list, 0), { handled: true, render: true });
        assert.equal(list.render(40), list.lines);
    });

    test("clears hover on terminal focus-out", () => {
        const prototype = createPrototype();
        const harness = installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, ROW_OFFSET + 2);
        harness.fakeTui.emitInput(`${ESC}[O`);
        assert.equal(list.render(40), list.lines);
    });

    test("skips highlighting while disabled or inactive", () => {
        const prototype = createPrototype();
        const harness = installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, ROW_OFFSET + 2);
        harness.state.enabled = false;
        assert.equal(list.render(40), list.lines);
        harness.state.enabled = true;
        list.active = false;
        assert.equal(list.render(40), list.lines);
        list.active = true;
        assert.notEqual(list.render(40), list.lines);
    });
});

describe("installInteractiveListMouse hoverOnly mode", () => {
    test("delegates wheel and press to the native handler", () => {
        const prototype = createPrototype();
        installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        const wheel = makeMouseEvent({ type: "wheel", y: 2, wheelDelta: 1 });
        const press = makeMouseEvent({ type: "press", button: "left", y: 2 });
        list.handleMouse(wheel);
        list.handleMouse(press);
        assert.deepEqual(list.delegatedMouse, [wheel, press]);
        assert.equal(list.selected, 0);
    });

    test("clears hover on click and delegates the click", () => {
        const prototype = createPrototype();
        installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, ROW_OFFSET + 2);
        const click = makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 2 });
        const result = list.handleMouse(click);
        assert.deepEqual(result, { handled: true, render: false });
        assert.deepEqual(list.delegatedMouse, [click]);
        assert.equal(list.render(40), list.lines);
        assert.equal(list.confirmed.length, 0);
    });

    test("refreshes hover against rescrolled rows after a wheel event", () => {
        const prototype = createPrototype();
        let firstVisible = 0;
        installList(prototype, {
            hoverOnly: true,
            adapter: {
                ...createAdapter(),
                getVisibleRowSpans: () => [
                    { itemIndex: firstVisible, startRow: 1, height: 1 },
                    { itemIndex: firstVisible + 1, startRow: 2, height: 1 },
                ],
            },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        hoverRow(list, 1);
        firstVisible = 1;
        const result = list.handleMouse(makeMouseEvent({ type: "wheel", y: 1, wheelDelta: 1 }));
        assert.equal(result?.render, true);
        assert.equal(list.render(40)[1]?.startsWith(HOVER_BG), true);
    });
});

describe("installInteractiveListMouse full mode", () => {
    function createFullList() {
        const prototype = createPrototype();
        const harness = installList(prototype);
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        return { list, harness, prototype };
    }

    test("wheel moves the selection and clamps at both ends", () => {
        const { list } = createFullList();
        const wheelDown = makeMouseEvent({ type: "wheel", y: 2, wheelDelta: 3 });
        const wheelUp = makeMouseEvent({ type: "wheel", y: 2, wheelDelta: -3 });
        assert.deepEqual(list.handleMouse(wheelDown), { handled: true, render: true });
        assert.equal(list.selected, 1);
        assert.equal(list.selectionChanges, 1);
        list.handleMouse(wheelDown);
        list.handleMouse(wheelDown);
        assert.deepEqual(list.handleMouse(wheelDown), { handled: true, render: false });
        assert.equal(list.selected, 3);
        list.selected = 0;
        assert.deepEqual(list.handleMouse(wheelUp), { handled: true, render: false });
        assert.equal(list.selected, 0);
        assert.equal(list.delegatedMouse.length, 0);
    });

    test("wheel on an empty list is handled without changes", () => {
        const { list } = createFullList();
        list.itemCount = 0;
        const result = list.handleMouse(makeMouseEvent({ type: "wheel", wheelDelta: 1 }));
        assert.deepEqual(result, { handled: true, render: false });
        assert.equal(list.selectionChanges, 0);
    });

    test("press records the item without moving the selection", () => {
        const { list } = createFullList();

        const result = list.handleMouse(
            makeMouseEvent({ type: "press", button: "left", y: ROW_OFFSET + 2 }),
        );

        assert.deepEqual(result, { handled: true, focus: true, render: false });
        assert.equal(list.selected, 0);
        assert.equal(list.selectionChanges, 0);
    });

    test("click confirms the pressed item even if the release row differs", () => {
        const { list } = createFullList();

        list.handleMouse(makeMouseEvent({ type: "press", button: "left", y: ROW_OFFSET + 2 }));
        const result = list.handleMouse(
            makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 3 }),
        );

        assert.deepEqual(result, { handled: true, render: true });
        assert.equal(list.selected, 2);
        assert.deepEqual(list.inputs, ["\r"]);
        assert.deepEqual(list.confirmed, [2]);
    });

    test("click without a recorded press uses the row under the pointer", () => {
        const { list } = createFullList();

        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 3 }));
        assert.deepEqual(list.confirmed, [3]);
    });

    test("a consumed press does not leak into the next click", () => {
        const { list } = createFullList();

        list.handleMouse(makeMouseEvent({ type: "press", button: "left", y: ROW_OFFSET + 1 }));
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 1 }));
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 3 }));
        assert.deepEqual(list.confirmed, [1, 3]);
    });

    test("uses adapter.onConfirm instead of handleInput when provided", () => {
        const prototype = createPrototype();
        const confirmedViaAdapter: number[] = [];
        installList(prototype, {
            adapter: {
                ...createAdapter(),
                onConfirm(list) {
                    confirmedViaAdapter.push(list.selected);
                },
            },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 2 }));
        assert.deepEqual(confirmedViaAdapter, [2]);
        assert.deepEqual(list.inputs, []);
    });

    test("press and click outside item rows reach the predecessor handler", () => {
        const { list } = createFullList();
        const press = makeMouseEvent({ type: "press", button: "left", y: 0 });
        const click = makeMouseEvent({ type: "click", button: "left", y: 0 });
        assert.deepEqual(list.handleMouse(press), { handled: true, render: false });
        list.handleMouse(click);
        assert.deepEqual(list.delegatedMouse, [press, click]);
        assert.equal(list.selected, 0);
        assert.deepEqual(list.confirmed, []);
    });

    test("right clicks and releases are delegated", () => {
        const { list } = createFullList();
        const rightClick = makeMouseEvent({ type: "click", button: "right", y: ROW_OFFSET });
        const release = makeMouseEvent({ type: "release", button: "left", y: ROW_OFFSET });

        list.handleMouse(rightClick);
        list.handleMouse(release);
        assert.deepEqual(list.delegatedMouse, [rightClick, release]);
        assert.deepEqual(list.confirmed, []);
    });

    test("moves over item rows are consumed and moves elsewhere are delegated", () => {
        const { list } = createFullList();
        assert.deepEqual(hoverRow(list, ROW_OFFSET + 1), { handled: true, render: true });
        assert.deepEqual(hoverRow(list, ROW_OFFSET + 1), { handled: true, render: false });
        assert.equal(list.delegatedMouse.length, 0);
        hoverRow(list, 0);
        hoverRow(list, 0);
        assert.equal(list.delegatedMouse.length, 1);
    });

    test("click clears the hover highlight", () => {
        const { list } = createFullList();

        hoverRow(list, ROW_OFFSET + 2);
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 2 }));
        assert.equal(list.render(40), list.lines);
    });

    test("columns past a row's maxWidth neither hover nor click it, but still scroll", () => {
        const prototype = createPrototype();
        const adapter = createAdapter();
        installList(prototype, {
            adapter: {
                ...adapter,
                getVisibleRowSpans: (list) =>
                    adapter.getVisibleRowSpans(list).map((span) => ({ ...span, maxWidth: 10 })),
            },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);
        const outside = { x: 10, y: ROW_OFFSET + 2 };

        list.handleMouse(makeMouseEvent({ type: "move", x: 9, y: ROW_OFFSET + 2 }));
        assert.notEqual(list.render(40), list.lines);
        list.handleMouse(makeMouseEvent({ type: "move", ...outside }));
        assert.equal(list.render(40), list.lines);
        list.handleMouse(makeMouseEvent({ type: "press", button: "left", ...outside }));
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", ...outside }));
        assert.equal(list.selected, 0);
        assert.deepEqual(list.confirmed, []);
        list.handleMouse(makeMouseEvent({ type: "wheel", wheelDelta: 1, ...outside }));
        assert.equal(list.selected, 1);
    });

    test("inactive instances delegate every event", () => {
        const { list } = createFullList();
        list.active = false;
        const click = makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 2 });

        list.handleMouse(click);
        assert.deepEqual(list.delegatedMouse, [click]);
        assert.deepEqual(list.confirmed, []);
    });
});

describe("installInteractiveListMouse lifecycle", () => {
    test("dispose restores prototype methods and disposes hover listeners", () => {
        class Base {
            render(_width: number): readonly string[] {
                return ["row"];
            }
        }

        const prototype: PatchableListPrototype<Base> = Base.prototype;
        const originalRender = prototype.render;
        const list = new Base();
        const fakeTui = createFakeTui();
        const handle = installInteractiveListMouse(
            prototype,
            {
                getItemCount: () => 1,
                getSelectedIndex: () => 0,
                setSelectedIndex: () => {},
                getVisibleRowSpans: () => [{ itemIndex: 0, startRow: 0, height: 1 }],
            },
            {
                isEnabled: () => true,
                getTui: () => fakeTui.tui,
                getTheme: () => undefined,
                patchKey: Symbol.for("test.interactive-list-mouse.dispose"),
            },
        );
        assert.notEqual(prototype.render, originalRender);
        assert.equal(Object.hasOwn(prototype, "handleMouse"), true);
        prototype.handleMouse?.call(list, makeMouseEvent({ y: 0 }));
        assert.equal(fakeTui.listenerCount, 1);
        handle.dispose();
        handle.dispose();
        assert.equal(prototype.render, originalRender);
        assert.equal(Object.hasOwn(prototype, "handleMouse"), false);
        assert.equal(fakeTui.listenerCount, 0);
    });

    test("dispose restores a predecessor handleMouse own property", () => {
        const prototype = createPrototype();
        const harness = installList(prototype);
        assert.notEqual(prototype.handleMouse, harness.originalHandleMouse);
        harness.handle.dispose();
        assert.equal(prototype.handleMouse, harness.originalHandleMouse);
        assert.equal(prototype.render, harness.originalRender);
    });

    test("reinstalling with the same key updates policy without stacking layers", () => {
        const prototype = createPrototype();
        const first = installList(prototype);
        const patchedRender = prototype.render;
        const patchedHandleMouse = prototype.handleMouse;
        const second = installList(prototype);
        assert.equal(second.handle, first.handle);
        assert.equal(prototype.render, patchedRender);
        assert.equal(prototype.handleMouse, patchedHandleMouse);
    });

    test("a disposed patch is inert if another layer replaced the method", () => {
        const prototype = createPrototype();
        const harness = installList(prototype, { hoverOnly: true });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);
        hoverRow(list, ROW_OFFSET + 1);

        const successor = prototype.render;
        prototype.render = function wrapped(this: FakeList, width: number) {
            return successor.call(this, width);
        };
        harness.handle.dispose();
        assert.equal(list.render(40), list.lines);
    });

    test("ignores out-of-bounds or stale pressedItemIndex after list shrink or disable", () => {
        const prototype = createPrototype();
        let itemCount = 4;
        const harness = installList(prototype, {
            adapter: { ...createAdapter(), getItemCount: () => itemCount },
        });
        const list = new FakeList();
        Object.setPrototypeOf(list, prototype);

        list.handleMouse(makeMouseEvent({ type: "press", button: "left", y: ROW_OFFSET + 3 }));
        itemCount = 2;
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 1 }));
        assert.deepEqual(list.confirmed, []);

        itemCount = 4;
        list.handleMouse(makeMouseEvent({ type: "press", button: "left", y: ROW_OFFSET + 2 }));
        harness.state.enabled = false;
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: ROW_OFFSET + 1 }));
        harness.state.enabled = true;
        list.handleMouse(makeMouseEvent({ type: "click", button: "left", y: 0 }));
        assert.deepEqual(list.confirmed, []);
    });
});
