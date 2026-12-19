import assert from "node:assert/strict";
import {
    SelectList,
    SettingsList,
    stripTerminalSequences,
    visibleWidth,
    type Component,
    type SelectItem,
    type SettingItem,
    type TuiInputListener,
    type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { HoverTui } from "@zigai/pi-tui-mouse";
import { test } from "vitest";

import { installInteractiveMenuListsPatch } from "../src/interactive-menu-lists.ts";
import { captureDiagnostics } from "./capture-diagnostics.ts";

const WIDTH = 60;
const FOCUS_OUT = "\u001b[O";

function mouseEvent(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 3,
        y: 0,
        screenX: 3,
        screenY: 10,
        width: WIDTH,
        height: 10,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

function createFakeTui() {
    const listeners = new Set<TuiInputListener>();
    const state = { renderRequests: 0 };
    const tui: HoverTui = {
        addInputListener(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        requestRender() {
            state.renderRequests += 1;
        },
    };

    return {
        tui,
        state,
        emit(data: string): void {
            for (const listener of listeners) listener(data);
        },
    };
}

function install(
    interactiveMenuMouse = true,
    fake: ReturnType<typeof createFakeTui> = createFakeTui(),
) {
    const handle = installInteractiveMenuListsPatch(
        { interactiveMenuMouse },
        { getTui: () => fake.tui, getTheme: () => undefined },
    );

    return { handle, fake };
}

function createSelectList(count: number, maxVisible = 5): SelectList {
    const items: SelectItem[] = [];
    for (let index = 0; index < count; index += 1) {
        items.push({ value: `item-${index}`, label: `item-${index}` });
    }

    return new SelectList(items, maxVisible, {
        selectedPrefix: (text) => text,
        selectedText: (text) => text,
        description: (text) => text,
        scrollInfo: (text) => text,
        noMatch: (text) => text,
    });
}

function createSettingsList(
    items: SettingItem[],
    onChange: (id: string, value: string) => void = () => {},
    enableSearch = false,
): SettingsList {
    return new SettingsList(
        items,
        5,
        {
            label: (text) => text,
            value: (text) => text,
            description: (text) => text,
            cursor: "> ",
            hint: (text) => text,
        },
        onChange,
        () => {},
        { enableSearch },
    );
}

function toggleItems(): SettingItem[] {
    return [
        { id: "a", label: "Alpha", currentValue: "off", values: ["off", "on"] },
        { id: "b", label: "Beta", currentValue: "off", values: ["off", "on"] },
        { id: "c", label: "Gamma", currentValue: "off", values: ["off", "on"] },
    ];
}

function hasEscape(line: string | undefined): boolean {
    return line?.includes("\u001b[") === true;
}

function cursorRow(lines: readonly string[]): number {
    return lines.findIndex((line) => line.startsWith("> "));
}

function ownRenderAndMouse(prototype: SelectList | SettingsList) {
    return [
        Object.getOwnPropertyDescriptor(prototype, "render"),
        Object.getOwnPropertyDescriptor(prototype, "handleMouse"),
    ];
}

test("select list hover tints an unselected row without moving selection or changing width", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        const hovered = list.render(WIDTH);
        assert.equal(list.getSelectedItem()?.value, "item-0");
        assert.equal(hasEscape(hovered[1]), true);
        assert.equal(visibleWidth(hovered[1] ?? ""), WIDTH);
        assert.equal(stripTerminalSequences(hovered[1] ?? "").trimEnd(), plain[1]);
        assert.equal(hovered[0], plain[0]);
        assert.equal(hovered[2], plain[2]);
    } finally {
        handle.dispose();
    }
});

test("select list hover move reports a render only when the hovered row changes", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);

        const first = list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        const repeated = list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        const next = list.handleMouse(mouseEvent({ type: "move", y: 2 }));
        assert.deepEqual(first, { handled: true, render: true });
        assert.equal(repeated, undefined);
        assert.deepEqual(next, { handled: true, render: true });
    } finally {
        handle.dispose();
    }
});

test("select list hover does not double-highlight the selected row", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 0 }));
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("select list hover maps rows through the scrolled visible range", () => {
    const { handle } = install();
    try {
        const list = createSelectList(10);
        list.setSelectedIndex(7);
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 0 }));
        const hovered = list.render(WIDTH);
        assert.equal(hasEscape(hovered[0]), true);
        assert.equal(stripTerminalSequences(hovered[0] ?? "").trimEnd(), "  item-5");
        assert.equal(list.getSelectedItem()?.value, "item-7");
        assert.deepEqual(hovered.slice(1), plain.slice(1));
    } finally {
        handle.dispose();
    }
});

test("select list hover ignores the scroll indicator row", () => {
    const { handle } = install();
    try {
        const list = createSelectList(10);
        const plain = list.render(WIDTH);
        const result = list.handleMouse(mouseEvent({ type: "move", y: 5 }));
        assert.equal(result, undefined);
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("select list keeps native wheel and click behaviour", () => {
    const { handle } = install();
    try {
        const list = createSelectList(4);
        const selections: string[] = [];
        list.onSelect = (item) => {
            selections.push(item.value);
        };

        const wheel = list.handleMouse(
            mouseEvent({ type: "wheel", button: "none", wheelDelta: 1 }),
        );
        assert.deepEqual(wheel, { handled: true, render: true });
        assert.equal(list.getSelectedItem()?.value, "item-1");
        list.handleMouse(mouseEvent({ type: "move", y: 2 }));
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 2 }));
        assert.equal(list.getSelectedItem()?.value, "item-2");
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 2 }));
        assert.deepEqual(selections, ["item-2"]);
    } finally {
        handle.dispose();
    }
});

test("select list hover clears when the pointer leaves the rows", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 2 }));
        assert.equal(hasEscape(list.render(WIDTH)[2]), true);
        const result = list.handleMouse(mouseEvent({ type: "move", y: 7 }));
        assert.deepEqual(result, { handled: true, render: true });
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("select list hover clears on terminal focus out", () => {
    const { handle, fake } = install();
    try {
        const list = createSelectList(3);
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        assert.equal(hasEscape(list.render(WIDTH)[1]), true);
        fake.emit(FOCUS_OUT);
        assert.deepEqual(list.render(WIDTH), plain);
        assert.equal(fake.state.renderRequests > 0, true);
    } finally {
        handle.dispose();
    }
});

test("select list click clears hover", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);
        list.onSelect = () => {};
        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 1 }));
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 1 }));
        assert.equal(hasEscape(list.render(WIDTH)[0]), false);
        assert.equal(hasEscape(list.render(WIDTH)[1]), false);
        assert.equal(hasEscape(list.render(WIDTH)[2]), false);
    } finally {
        handle.dispose();
    }
});

test("select list update toggles hover without reinstalling", () => {
    const { handle } = install();
    try {
        const list = createSelectList(3);
        const plain = list.render(WIDTH);

        handle.update({ interactiveMenuMouse: false });
        assert.equal(list.handleMouse(mouseEvent({ type: "move", y: 1 })), undefined);
        assert.deepEqual(list.render(WIDTH), plain);
        handle.update({ interactiveMenuMouse: true });
        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        assert.equal(hasEscape(list.render(WIDTH)[1]), true);
    } finally {
        handle.dispose();
    }
});

test("disabled hover leaves select list wheel and click native", () => {
    const { handle } = install(false);
    try {
        const list = createSelectList(3);
        const selections: string[] = [];
        list.onSelect = (item) => {
            selections.push(item.value);
        };

        list.handleMouse(mouseEvent({ type: "wheel", wheelDelta: 1 }));
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 2 }));
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 2 }));
        assert.deepEqual(selections, ["item-2"]);
    } finally {
        handle.dispose();
    }
});

test("dispose restores both prototypes and drops hover", () => {
    const selectBefore = ownRenderAndMouse(SelectList.prototype);
    const settingsBefore = ownRenderAndMouse(SettingsList.prototype);
    const { handle } = install();
    const list = createSelectList(3);
    list.handleMouse(mouseEvent({ type: "move", y: 1 }));
    assert.notDeepEqual(ownRenderAndMouse(SelectList.prototype), selectBefore);
    handle.dispose();
    handle.dispose();
    assert.deepEqual(ownRenderAndMouse(SelectList.prototype), selectBefore);
    assert.deepEqual(ownRenderAndMouse(SettingsList.prototype), settingsBefore);
    assert.equal(hasEscape(list.render(WIDTH)[1]), false);
});

test("explicit null prototypes warn and leave Pi untouched", async () => {
    const selectBefore = ownRenderAndMouse(SelectList.prototype);
    const settingsBefore = ownRenderAndMouse(SettingsList.prototype);
    const diagnostics = await captureDiagnostics(() => {
        const handle = installInteractiveMenuListsPatch(
            { interactiveMenuMouse: true },
            {
                getTui: () => undefined,
                getTheme: () => undefined,
                selectListPrototype: null,
                settingsListPrototype: null,
            },
        );
        assert.deepEqual(ownRenderAndMouse(SelectList.prototype), selectBefore);
        assert.deepEqual(ownRenderAndMouse(SettingsList.prototype), settingsBefore);
        handle.update({ interactiveMenuMouse: false });
        handle.dispose();
    });

    assert.deepEqual(
        diagnostics.map((entry) => entry.message),
        [
            "[pi-ui-tweaks] interactive select list mouse unavailable; Pi internals may have changed",
            "[pi-ui-tweaks] interactive settings list mouse unavailable; Pi internals may have changed",
        ],
    );
});

test("settings list hover tints an unselected row without moving selection", () => {
    const { handle } = install();
    try {
        const list = createSettingsList(toggleItems());
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        const hovered = list.render(WIDTH);
        assert.equal(hasEscape(hovered[1]), true);
        assert.equal(visibleWidth(hovered[1] ?? ""), WIDTH);
        assert.equal(stripTerminalSequences(hovered[1] ?? "").trimEnd(), plain[1]?.trimEnd());
        assert.equal(hovered[0], plain[0]);
        assert.equal(hovered[2], plain[2]);
        assert.equal(cursorRow(hovered), 0);
    } finally {
        handle.dispose();
    }
});

test("settings list hover does not double-highlight the selected row", () => {
    const { handle } = install();
    try {
        const list = createSettingsList(toggleItems());
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 0 }));
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("settings list hover ignores description and hint rows", () => {
    const { handle } = install();
    try {
        const list = createSettingsList(toggleItems());
        const plain = list.render(WIDTH);
        const result = list.handleMouse(mouseEvent({ type: "move", y: plain.length - 1 }));
        assert.equal(result, undefined);
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("searchable settings list hover skips the two search rows", () => {
    const { handle } = install();
    try {
        const list = createSettingsList(toggleItems(), () => {}, true);
        const plain = list.render(WIDTH);
        assert.equal(list.handleMouse(mouseEvent({ type: "move", y: 1 })), undefined);
        assert.deepEqual(list.render(WIDTH), plain);
        list.handleMouse(mouseEvent({ type: "move", y: 3 }));
        const hovered = list.render(WIDTH);
        assert.equal(hasEscape(hovered[3]), true);
        assert.equal(stripTerminalSequences(hovered[3] ?? "").trimEnd(), plain[3]?.trimEnd());
        assert.equal(hasEscape(hovered[2]), false);
        assert.equal(hasEscape(hovered[4]), false);
        assert.equal(cursorRow(hovered.slice(2)), 0);
    } finally {
        handle.dispose();
    }
});

test("searchable settings list click uses the offset row and still activates items", () => {
    const { handle } = install();
    try {
        const changes: string[] = [];
        const list = createSettingsList(
            toggleItems(),
            (id, value) => {
                changes.push(`${id}=${value}`);
            },
            true,
        );

        list.handleMouse(mouseEvent({ type: "move", y: 4 }));
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 4 }));
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 4 }));
        assert.deepEqual(changes, ["c=on"]);
        assert.equal(
            list.render(WIDTH).some((line) => hasEscape(line)),
            false,
        );
    } finally {
        handle.dispose();
    }
});

test("settings list keeps native wheel and click behaviour", () => {
    const { handle } = install();
    try {
        const changes: string[] = [];
        const list = createSettingsList(toggleItems(), (id, value) => {
            changes.push(`${id}=${value}`);
        });

        const wheel = list.handleMouse(mouseEvent({ type: "wheel", wheelDelta: 1 }));
        assert.deepEqual(wheel, { handled: true, render: true });
        assert.equal(cursorRow(list.render(WIDTH)), 1);
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 2 }));
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 2 }));
        assert.deepEqual(changes, ["c=on"]);
    } finally {
        handle.dispose();
    }
});

test("settings list hover clears on terminal focus out", () => {
    const { handle, fake } = install();
    try {
        const list = createSettingsList(toggleItems());
        const plain = list.render(WIDTH);
        list.handleMouse(mouseEvent({ type: "move", y: 2 }));
        assert.equal(hasEscape(list.render(WIDTH)[2]), true);
        fake.emit(FOCUS_OUT);
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("settings list submenu owns mouse events and bypasses list hover", () => {
    const { handle } = install();
    try {
        const submenuEvents: string[] = [];
        const submenu: Component = {
            render: () => ["submenu row 0", "submenu row 1"],
            invalidate: () => {},
            handleMouse(event) {
                submenuEvents.push(event.type);

                return { handled: true };
            },
        };

        const items: SettingItem[] = [
            { id: "plain", label: "Plain", currentValue: "x", values: ["x", "y"] },
            { id: "nested", label: "Nested", currentValue: "x", submenu: () => submenu },
        ];

        const list = createSettingsList(items);

        list.handleMouse(mouseEvent({ type: "move", y: 1 }));
        assert.equal(hasEscape(list.render(WIDTH)[1]), true);
        list.handleMouse(mouseEvent({ type: "press", button: "left", y: 1 }));
        list.handleMouse(mouseEvent({ type: "click", button: "left", y: 1 }));
        assert.deepEqual(list.render(WIDTH), ["submenu row 0", "submenu row 1"]);
        const result = list.handleMouse(mouseEvent({ type: "move", y: 0 }));
        assert.deepEqual(result, { handled: true, focus: true });
        assert.deepEqual(submenuEvents, ["move"]);
        assert.deepEqual(list.render(WIDTH), ["submenu row 0", "submenu row 1"]);
    } finally {
        handle.dispose();
    }
});

test("settings list disabled hover leaves rendering and mouse native", () => {
    const { handle } = install(false);
    try {
        const list = createSettingsList(toggleItems());
        const plain = list.render(WIDTH);
        assert.equal(list.handleMouse(mouseEvent({ type: "move", y: 1 })), undefined);
        assert.deepEqual(list.render(WIDTH), plain);
    } finally {
        handle.dispose();
    }
});

test("settings list dispose stops hover", () => {
    const { handle } = install();
    const list = createSettingsList(toggleItems());
    list.handleMouse(mouseEvent({ type: "move", y: 1 }));
    assert.equal(hasEscape(list.render(WIDTH)[1]), true);
    handle.dispose();

    assert.equal(
        list.render(WIDTH).some((line) => hasEscape(line)),
        false,
    );
    assert.equal(list.handleMouse(mouseEvent({ type: "move", y: 2 })), undefined);
});
