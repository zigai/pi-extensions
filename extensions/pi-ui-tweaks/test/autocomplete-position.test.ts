import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { test, vi } from "vitest";

type SelectedItemForTest = object;

type AutocompletePositionPatchTarget = {
    render(width: number): string[];
    autocompleteState?: unknown;
    autocompleteList?: { getSelectedItem?(): SelectedItemForTest; render(width: number): string[] };
    autocompletePrefix?: string;
    autocompleteProvider?: unknown;
    handleInput?(data: string): void;
    handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
    paddingX?: number;
    tui?: { requestRender(force?: boolean): void };
};
type AutocompletePositionModule = {
    installAutocompletePositionPatch(prototype?: AutocompletePositionPatchTarget): void;
    updateAutocompleteAboveInput(enabled: boolean): void;
    updateRestoreContentAfterAutocompleteClose(enabled: boolean): void;
    disposeAutocompletePositionPatch(): void;
};

async function importAutocompletePositionModule(): Promise<AutocompletePositionModule> {
    vi.resetModules();
    const module = await import("../src/autocomplete-position.ts");

    let autocompleteAboveInput = true;
    let restoreContentAfterAutocompleteClose = true;
    let prototype: AutocompletePositionPatchTarget | undefined;
    let handle: { dispose(): void } | undefined;
    const apply = (): void => {
        handle = module.installAutocompletePositionPatch(
            { autocompleteAboveInput, restoreContentAfterAutocompleteClose },
            prototype,
        );
    };

    return {
        installAutocompletePositionPatch(nextPrototype): void {
            prototype = nextPrototype;
            apply();
        },
        updateAutocompleteAboveInput(enabled): void {
            autocompleteAboveInput = enabled;

            if (prototype !== undefined) apply();
        },
        updateRestoreContentAfterAutocompleteClose(enabled): void {
            restoreContentAfterAutocompleteClose = enabled;

            if (prototype !== undefined) apply();
        },
        disposeAutocompletePositionPatch(): void {
            handle?.dispose();
        },
    };
}

function autocompleteTarget(
    prototype: AutocompletePositionPatchTarget,
): AutocompletePositionPatchTarget {
    return {
        ...prototype,
        autocompleteState: {},
        autocompleteList: {
            render() {
                return ["suggestion"];
            },
        },
        paddingX: 0,
    };
}

test("autocomplete position patch reads config state updated by a reloaded module", async () => {
    const firstModule = await importAutocompletePositionModule();
    const secondModule = await importAutocompletePositionModule();
    const prototype: AutocompletePositionPatchTarget = {
        render() {
            return ["input", "suggestion"];
        },
    };

    try {
        firstModule.updateAutocompleteAboveInput(true);
        firstModule.installAutocompletePositionPatch(prototype);
        assert.deepEqual(prototype.render.call(autocompleteTarget(prototype), 20), [
            "\u001b[0m \u001b[0m                   ",
            "suggestion",
            "input",
        ]);

        secondModule.updateAutocompleteAboveInput(false);
        secondModule.installAutocompletePositionPatch(prototype);

        assert.deepEqual(prototype.render.call(autocompleteTarget(prototype), 20), [
            "input",
            "suggestion",
        ]);
    } finally {
        secondModule.updateAutocompleteAboveInput(true);
        secondModule.updateRestoreContentAfterAutocompleteClose(true);
    }
});

test("autocomplete position patch defers forced redraw after above-input autocomplete closes", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const requestedForces: Array<boolean | undefined> = [];
    const prototype: AutocompletePositionPatchTarget = {
        render(this: AutocompletePositionPatchTarget) {
            if (this.autocompleteState === null) {
                return ["input"];
            }

            return ["input", "suggestion"];
        },
    };
    const target: AutocompletePositionPatchTarget = {
        ...prototype,
        autocompleteState: {},
        autocompleteList: {
            render() {
                return ["suggestion"];
            },
        },
        paddingX: 0,
        tui: {
            requestRender(force?: boolean): void {
                requestedForces.push(force);
            },
        },
    };

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);

        prototype.render.call(target, 20);
        target.autocompleteState = null;
        target.autocompleteList = undefined;
        prototype.render.call(target, 20);
        assert.deepEqual(requestedForces, []);
        await setImmediate();
        assert.deepEqual(requestedForces, [true]);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
    }
});

test("autocomplete position patch does not force redraw after Tab completion", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const requestedForces: Array<boolean | undefined> = [];
    const prototype: AutocompletePositionPatchTarget = {
        render(this: AutocompletePositionPatchTarget) {
            if (this.autocompleteState === null) return ["input"];

            return ["input", "suggestion"];
        },
        handleInput(this: AutocompletePositionPatchTarget): void {
            this.autocompleteState = null;
            this.autocompleteList = undefined;
        },
    };
    const target: AutocompletePositionPatchTarget = {
        ...prototype,
        autocompleteState: {},
        autocompleteList: {
            getSelectedItem() {
                return { value: "model" };
            },
            render() {
                return ["suggestion"];
            },
        },
        autocompletePrefix: "/mod",
        autocompleteProvider: {},
        paddingX: 0,
        tui: {
            requestRender(force?: boolean): void {
                requestedForces.push(force);
            },
        },
    };

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);

        prototype.render.call(target, 20);
        prototype.handleInput?.call(target, "\t");
        prototype.render.call(target, 20);
        await setImmediate();
        assert.deepEqual(requestedForces, []);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
    }
});

test("autocomplete position patch redraws when above-input rendering is disabled", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const requestedForces: Array<boolean | undefined> = [];
    const prototype: AutocompletePositionPatchTarget = {
        render() {
            return ["input", "suggestion"];
        },
    };
    const target = autocompleteTarget(prototype);
    target.tui = {
        requestRender(force?: boolean): void {
            requestedForces.push(force);
        },
    };

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);

        prototype.render.call(target, 20);
        autocompletePosition.updateAutocompleteAboveInput(false);
        prototype.render.call(target, 20);
        await setImmediate();
        assert.deepEqual(requestedForces, [true]);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
    }
});

test("autocomplete position patch redraws after a failed slash confirmation", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const requestedForces: Array<boolean | undefined> = [];
    const prototype: AutocompletePositionPatchTarget = {
        render(this: AutocompletePositionPatchTarget) {
            if (this.autocompleteState === null) return ["input"];

            return ["input", "suggestion"];
        },
        handleInput(this: AutocompletePositionPatchTarget): void {
            this.autocompleteState = null;
            this.autocompleteList = undefined;
            throw new Error("command failed");
        },
    };
    const target: AutocompletePositionPatchTarget = {
        ...prototype,
        autocompleteState: {},
        autocompleteList: {
            getSelectedItem() {
                return { value: "model" };
            },
            render() {
                return ["suggestion"];
            },
        },
        autocompletePrefix: "/mod",
        autocompleteProvider: {},
        paddingX: 0,
        tui: {
            requestRender(force?: boolean): void {
                requestedForces.push(force);
            },
        },
    };

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);

        prototype.render.call(target, 20);
        assert.throws(() => prototype.handleInput?.call(target, "\r"), /command failed/);
        prototype.render.call(target, 20);
        await setImmediate();
        assert.deepEqual(requestedForces, [true]);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
    }
});

const EDITOR_LINE_COUNT = 3;
const AUTOCOMPLETE_LINE_COUNT = 4;
const AUTOCOMPLETE_TERMINAL_ROW = 24;

type MouseRecord = { readonly list: boolean; readonly event: TuiMouseEvent };

function mouseEvent(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
    return {
        type: "move",
        button: "none",
        x: 2,
        y: 0,
        screenX: 2,
        screenY: 0,
        width: 20,
        height: 1 + AUTOCOMPLETE_LINE_COUNT + EDITOR_LINE_COUNT,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    };
}

function mouseEditorHarness() {
    const records: MouseRecord[] = [];
    const prototype: AutocompletePositionPatchTarget = {
        render() {
            return [
                ...Array.from({ length: EDITOR_LINE_COUNT }, (_, index) => `editor ${index}`),
                ...Array.from({ length: AUTOCOMPLETE_LINE_COUNT }, (_, index) => `item ${index}`),
            ];
        },
        handleMouse(this: AutocompletePositionPatchTarget, event: TuiMouseEvent) {
            if (
                event.y >= EDITOR_LINE_COUNT &&
                event.y < EDITOR_LINE_COUNT + AUTOCOMPLETE_LINE_COUNT
            ) {
                records.push({
                    list: true,
                    event: { ...event, y: event.y - EDITOR_LINE_COUNT },
                });
                return { handled: true, focus: true };
            }

            records.push({ list: false, event });

            return { handled: true, focus: true };
        },
    };
    const target: AutocompletePositionPatchTarget = {
        ...prototype,
        autocompleteState: {},
        autocompleteList: {
            render() {
                return Array.from(
                    { length: AUTOCOMPLETE_LINE_COUNT },
                    (_, index) => `item ${index}`,
                );
            },
        },
        paddingX: 0,
    };

    return { prototype, target, records };
}

test("autocomplete position patch routes hover, wheel, and click on reordered autocomplete rows to the list", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const { prototype, target, records } = mouseEditorHarness();

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);
        prototype.render.call(target, 20);

        const types = ["move", "wheel", "click"] as const;
        for (let item = 0; item < AUTOCOMPLETE_LINE_COUNT; item += 1) {
            for (const type of types) {
                records.length = 0;
                const screenY = AUTOCOMPLETE_TERMINAL_ROW + item;
                const result = prototype.handleMouse?.call(
                    target,
                    mouseEvent({ type, y: 1 + item, screenY }),
                );

                assert.deepEqual(result, { handled: true, focus: true });
                assert.equal(records.length, 1);
                assert.equal(records[0]?.list, true);
                assert.equal(records[0]?.event.y, item);
                assert.equal(records[0]?.event.screenY, screenY);
                assert.equal(records[0]?.event.type, type);
            }
        }
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
    }
});

test("autocomplete position patch ignores mouse events on the blank spacer row", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const { prototype, target, records } = mouseEditorHarness();

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);
        prototype.render.call(target, 20);

        const result = prototype.handleMouse?.call(
            target,
            mouseEvent({ type: "click", button: "left", y: 0 }),
        );

        assert.equal(result, undefined);
        assert.deepEqual(records, []);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
    }
});

test("autocomplete position patch maps clicks on reordered editor rows back to editor rows", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const { prototype, target, records } = mouseEditorHarness();

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);
        prototype.render.call(target, 20);

        for (let row = 0; row < EDITOR_LINE_COUNT; row += 1) {
            records.length = 0;
            const screenY = AUTOCOMPLETE_TERMINAL_ROW + AUTOCOMPLETE_LINE_COUNT + row;
            prototype.handleMouse?.call(
                target,
                mouseEvent({
                    type: "click",
                    button: "left",
                    y: 1 + AUTOCOMPLETE_LINE_COUNT + row,
                    screenY,
                }),
            );

            assert.equal(records.length, 1);
            assert.equal(records[0]?.list, false);
            assert.equal(records[0]?.event.y, row);
            assert.equal(records[0]?.event.screenY, screenY);
        }
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
    }
});

test("autocomplete position patch leaves mouse events unchanged when autocomplete is not above the editor", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const { prototype, target, records } = mouseEditorHarness();

    try {
        autocompletePosition.updateAutocompleteAboveInput(true);
        autocompletePosition.installAutocompletePositionPatch(prototype);

        prototype.handleMouse?.call(target, mouseEvent({ y: 1 }));
        assert.equal(records[0]?.event.y, 1);
        prototype.render.call(target, 20);
        autocompletePosition.updateAutocompleteAboveInput(false);
        prototype.render.call(target, 20);
        prototype.handleMouse?.call(target, mouseEvent({ y: EDITOR_LINE_COUNT }));
        assert.equal(records[1]?.list, true);
        assert.equal(records[1]?.event.y, 0);
        autocompletePosition.updateAutocompleteAboveInput(true);
        target.autocompleteState = null;
        prototype.render.call(target, 20);
        prototype.handleMouse?.call(target, mouseEvent({ y: 0 }));
        assert.equal(records[2]?.event.y, 0);
        assert.equal(records.length, 3);
    } finally {
        autocompletePosition.updateAutocompleteAboveInput(true);
    }
});

test("autocomplete position patch restores handleMouse on dispose", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    const { prototype } = mouseEditorHarness();
    const original = Object.getOwnPropertyDescriptor(prototype, "handleMouse");

    autocompletePosition.installAutocompletePositionPatch(prototype);
    assert.notEqual(
        Object.getOwnPropertyDescriptor(prototype, "handleMouse")?.value,
        original?.value,
    );

    autocompletePosition.disposeAutocompletePositionPatch();
    assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "handleMouse"), original);
});

test("autocomplete position patch cancels pending deferred redraw on dispose", async () => {
    const autocompletePosition = await importAutocompletePositionModule();
    let forcedRenders = 0;
    const prototype: AutocompletePositionPatchTarget = {
        render(this: AutocompletePositionPatchTarget) {
            if (this.autocompleteState === null) return ["input"];
            return ["input", "suggestion"];
        },
    };
    const target: AutocompletePositionPatchTarget = {
        ...prototype,
        autocompleteState: {},
        autocompleteList: { render: () => ["suggestion"] },
        paddingX: 0,
        tui: {
            requestRender(force?: boolean) {
                if (force === true) forcedRenders += 1;
            },
        },
    };

    autocompletePosition.updateAutocompleteAboveInput(true);
    autocompletePosition.updateRestoreContentAfterAutocompleteClose(true);
    autocompletePosition.installAutocompletePositionPatch(prototype);
    prototype.render.call(target, 20);
    target.autocompleteState = null;
    prototype.render.call(target, 20);
    autocompletePosition.disposeAutocompletePositionPatch();
    await setImmediate();
    assert.equal(forcedRenders, 0);
});
