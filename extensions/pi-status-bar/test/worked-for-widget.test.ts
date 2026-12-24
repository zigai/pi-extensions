import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { RenderCountingTui } from "./tui-fixture.ts";

import {
    configureStatusBar,
    registerStatusBarSegment,
    resetStatusBarStateForTests,
} from "../src/status-bar-api.ts";
import {
    formatDuration,
    getWorkedForStateFromBranch,
    WIDGET_KEY,
    WORKED_FOR_STATE_ENTRY,
    WorkedForWidgetController,
    type WorkedForWidgetContext,
} from "../src/worked-for-widget.ts";

const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
let widgetController = new WorkedForWidgetController();

beforeEach(() => {
    resetStatusBarStateForTests();
    widgetController = new WorkedForWidgetController();
});

function stripAnsi(value: string): string {
    return value.replace(ANSI_PATTERN, "");
}

type StoredWidget = Parameters<WorkedForWidgetContext["ui"]["setWidget"]>[1];
type WidgetHarness = {
    readonly ctx: WorkedForWidgetContext;
    readonly currentWidget: () => StoredWidget;
    readonly updateCount: () => number;
};
type CustomEntryData = CustomEntry["data"];

function customEntry(id: string, data: CustomEntryData): SessionEntry {
    return {
        type: "custom",
        id,
        parentId: null,
        timestamp: "2026-07-13T00:00:00.000Z",
        customType: WORKED_FOR_STATE_ENTRY,
        data,
    };
}

function widgetContext(): WidgetHarness {
    let widget: StoredWidget;
    let updates = 0;
    const context = {
        hasUI: true,
        ui: {
            setWidget(
                key: Parameters<WorkedForWidgetContext["ui"]["setWidget"]>[0],
                nextWidget: Parameters<WorkedForWidgetContext["ui"]["setWidget"]>[1],
            ) {
                assert.equal(key, WIDGET_KEY);
                widget = nextWidget;
                updates += 1;
            },
        },
    } satisfies WorkedForWidgetContext;

    return {
        ctx: context,
        currentWidget() {
            return widget;
        },
        updateCount() {
            return updates;
        },
    };
}

test("formatDuration rounds to seconds and uses readable minute/hour boundaries", () => {
    assert.equal(formatDuration(-10), "0s");
    assert.equal(formatDuration(1_400), "1s");
    assert.equal(formatDuration(65_000), "1m 05s");
    assert.equal(formatDuration(3_660_000), "1h 01m");
});

test("getWorkedForStateFromBranch restores the latest valid persisted run", () => {
    const entries: SessionEntry[] = [
        customEntry("first", { durationMs: 1_400, tokensPerSecond: 12 }),
        customEntry("second", { durationMs: 65_000 }),
    ];

    const context = {
        sessionManager: {
            getBranch: () => entries,
        },
    } satisfies Parameters<typeof getWorkedForStateFromBranch>[0];

    assert.deepEqual(getWorkedForStateFromBranch(context), { durationMs: 65_000 });
});

test("getWorkedForStateFromBranch ignores malformed persisted data", () => {
    const entries: SessionEntry[] = [
        customEntry("valid", { durationMs: 1_400, tokensPerSecond: 12 }),
        customEntry("invalid", { durationMs: -1 }),
    ];

    const context = {
        sessionManager: {
            getBranch: () => entries,
        },
    } satisfies Parameters<typeof getWorkedForStateFromBranch>[0];

    assert.deepEqual(getWorkedForStateFromBranch(context), {
        durationMs: 1_400,
        tokensPerSecond: 12,
    });
});

test("setWorkedForWidget skips unchanged widget updates", () => {
    const { ctx, updateCount } = widgetContext();

    widgetController.set(ctx, undefined);
    assert.equal(updateCount(), 0);
    widgetController.set(ctx, "10s", 2);
    assert.equal(updateCount(), 1);
    widgetController.set(ctx, "10s", 2);
    assert.equal(updateCount(), 1);
    widgetController.set(ctx, "11s", 2);
    assert.equal(updateCount(), 2);
    widgetController.set(ctx, undefined);
    assert.equal(updateCount(), 3);
    widgetController.set(ctx, undefined);
    assert.equal(updateCount(), 3);
});

test("setWorkedForWidget tracks separate Pi UI contexts independently", () => {
    const first = widgetContext();
    const second = widgetContext();

    widgetController.set(first.ctx, "10s", 2);
    widgetController.set(second.ctx, "10s", 2);
    assert.equal(first.updateCount(), 1);
    assert.equal(second.updateCount(), 1);
});

test("setWorkedForWidget renders duration and token rate within the provided width", () => {
    const { ctx, currentWidget } = widgetContext();
    widgetController.set(ctx, "1m 05s", 42.25);

    const widget = currentWidget();
    if (widget === undefined) throw new Error("Expected widget factory");

    const theme = { fg: (_role: string, text: string) => `[dim]${text}` };
    const component = widget(new RenderCountingTui(), theme);
    assert.deepEqual(component.render(80), ["[dim] Worked for 1m 05s. [42.3 tok/s]"]);
    const narrowLine = component.render(12)[0] ?? "";
    assert.equal(stripAnsi(narrowLine), "[dim] Worked for ");
    assert.deepEqual(component.render(0), [""]);
});

test("setWorkedForWidget renders idle status bar overrides with the last-run summary", () => {
    configureStatusBar({
        idle: {
            text: "Ready",
            showLastRunSummary: true,
        },
    });
    const { ctx, currentWidget } = widgetContext();

    widgetController.set(ctx, "9s", 3);

    const widget = currentWidget();
    if (widget === undefined) throw new Error("Expected widget factory");

    const theme = { fg: (_role: string, text: string) => `[dim]${text}` };
    const component = widget(new RenderCountingTui(), theme);
    assert.deepEqual(component.render(80), ["[dim] Ready · Worked for 9s. [3.0 tok/s]"]);
});

test("setWorkedForWidget can hide token throughput without hiding duration", () => {
    configureStatusBar({
        idle: {
            showLastRunSummary: true,
            showTokensPerSecond: false,
        },
    });
    const { ctx, currentWidget } = widgetContext();

    widgetController.set(ctx, "9s", 3);

    const widget = currentWidget();
    if (widget === undefined) throw new Error("Expected widget factory");

    const theme = { fg: (_role: string, text: string) => `[dim]${text}` };
    const component = widget(new RenderCountingTui(), theme);
    assert.deepEqual(component.render(80), ["[dim] Worked for 9s."]);
});

test("clearWorkedForWidget removes configured idle status during active runs", () => {
    configureStatusBar({
        idle: {
            text: "Ready",
            showLastRunSummary: true,
        },
    });
    const { ctx, currentWidget, updateCount } = widgetContext();

    widgetController.set(ctx, undefined);
    assert.notEqual(currentWidget(), undefined);
    assert.equal(updateCount(), 1);
    widgetController.clear(ctx);
    assert.equal(currentWidget(), undefined);
    assert.equal(updateCount(), 2);
});

test("right-side idle segments align to the right with or without a run summary", () => {
    registerStatusBarSegment({ id: "background.shells", text: "2 shells running", side: "right" });
    const { ctx, currentWidget } = widgetContext();
    const theme = { fg: (_role: string, text: string) => text };

    for (const summary of [undefined, "9s"]) {
        widgetController.set(ctx, summary);
        const widget = currentWidget();
        if (widget === undefined) throw new Error("Expected widget factory");

        const component = widget(new RenderCountingTui(), theme);
        const lines = component.render(80);
        assert.equal(lines.length, 1);
        assert.equal(lines[0]?.indexOf("2 shells running"), 63);
        assert.equal(lines[0]?.endsWith("2 shells running"), true);
        if (summary !== undefined) assert.equal(lines[0]?.startsWith(" Worked for 9s."), true);

        for (const width of [0, 1, 2, 8, 16, 24]) {
            const narrow = component.render(width);
            assert.equal(narrow.length, 1);
            assert.ok(visibleWidth(narrow[0] ?? "") <= width);
        }
    }
});

test("clearing the last idle segment removes an otherwise empty status line", () => {
    const segment = registerStatusBarSegment({ id: "background.shells", text: "1 shell running" });
    const { ctx, currentWidget } = widgetContext();
    widgetController.set(ctx);
    assert.notEqual(currentWidget(), undefined);
    segment.clear();
    widgetController.set(ctx);
    assert.equal(currentWidget(), undefined);
    segment.dispose();
});

test("late clear by an old controller does not remove a replacement controller widget on the same ui", () => {
    const { ctx, currentWidget } = widgetContext();
    const oldController = new WorkedForWidgetController();
    const newController = new WorkedForWidgetController();

    oldController.set(ctx, "10s");
    newController.set(ctx, "20s");
    const replacementWidget = currentWidget();
    assert.notEqual(replacementWidget, undefined);

    oldController.clear(ctx);
    assert.equal(currentWidget(), replacementWidget);

    newController.clear(ctx);
    assert.equal(currentWidget(), undefined);
});

test("idle right segments skip trailing separator when a later segment has zero visible width", () => {
    registerStatusBarSegment({ id: "ext.first", text: "first", states: ["idle"], priority: 1 });
    registerStatusBarSegment({
        id: "ext.zero",
        text: "\x1b[2m\x1b[22m",
        states: ["idle"],
        priority: 2,
    });
    const { ctx, currentWidget } = widgetContext();
    widgetController.set(ctx);
    const widget = currentWidget();
    if (widget === undefined) throw new Error("Expected widget factory");

    const lines = widget(new RenderCountingTui(), { fg: (_role, text) => text }).render(80);
    assert.equal(lines[0]?.endsWith(" · "), false);
});
