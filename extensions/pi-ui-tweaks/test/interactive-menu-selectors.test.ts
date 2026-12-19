import assert from "node:assert/strict";
import {
    ExtensionSelectorComponent,
    initTheme,
    ModelSelectorComponent,
    OAuthSelectorComponent,
    SessionSelectorComponent,
    TreeSelectorComponent,
    type SessionInfo,
    type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";
import {
    stripTerminalSequences,
    type Component,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { loadPiInternalModule } from "@zigai/pi-extension-internals";
import { beforeAll, describe, test } from "vitest";

import { installInteractiveMenuSelectorsPatch } from "../src/interactive-menu-selectors.ts";
import { installModelSelectorHintPatch } from "../src/model-selector-hint.ts";
import { installModelSelectorPinsPatch } from "../src/model-selector-pins.ts";

const WIDTH = 100;
const ITEM_COUNT = 25;

type Prototype = { readonly constructor: unknown };

type SelectedIndexHost = { readonly selectedIndex: number };

type SessionListHost = {
    readonly sessionList: SelectedIndexHost & { confirmingDeletePath: unknown };
};

type TreeListHost = { readonly treeList: SelectedIndexHost };

type Constructor = new (...args: never[]) => object;

type RenderFunction = (this: Component, width: number) => readonly string[];

type Subject = {
    readonly component: Component;
    readonly labels: readonly string[];
    readonly selectedIndex: () => number;
    readonly confirmed: () => readonly string[];
    readonly prototypes: () => readonly Prototype[];
    dispose(): void;
};

type Scenario = {
    readonly name: string;
    create(count: number): Promise<Subject>;
};

function pad(index: number): string {
    return String(index).padStart(2, "0");
}

function range(count: number): number[] {
    return Array.from({ length: count }, (_value, index) => index);
}

function isObject(value: unknown): value is object {
    return typeof value === "object" && value !== null;
}

function isConstructor(value: unknown): value is Constructor {
    return typeof value === "function";
}

function isRenderFunction(value: unknown): value is RenderFunction {
    return typeof value === "function";
}

function isPrototype(value: unknown): value is Prototype {
    return isObject(value);
}

function hasSelectedIndex(value: unknown): value is SelectedIndexHost {
    return isObject(value) && "selectedIndex" in value && typeof value.selectedIndex === "number";
}

function hasSessionList(value: unknown): value is SessionListHost {
    return isObject(value) && "sessionList" in value && hasSelectedIndex(value.sessionList);
}

function hasTreeList(value: unknown): value is TreeListHost {
    return isObject(value) && "treeList" in value && hasSelectedIndex(value.treeList);
}

function isComponent(value: unknown): value is Component {
    return (
        isObject(value) &&
        "render" in value &&
        typeof value.render === "function" &&
        "invalidate" in value &&
        typeof value.invalidate === "function"
    );
}

function selectedIndexOf(source: Component): number {
    if (!hasSelectedIndex(source)) assert.fail("selectedIndex is not a number");

    return source.selectedIndex;
}

function prototypeOfInstance(instance: SelectedIndexHost): Prototype {
    const prototype: unknown = Object.getPrototypeOf(instance);
    if (!isPrototype(prototype)) assert.fail("missing prototype");

    return prototype;
}

function rowOf(component: Component, text: string): number {
    const lines = component.render(WIDTH);
    const row = lines.findIndex((line) => stripTerminalSequences(line).includes(text));
    if (row === -1) assert.fail(`no rendered row contains ${text}`);

    return row;
}

function send(
    component: Component,
    type: TuiMouseEvent["type"],
    row: number,
    overrides: Partial<TuiMouseEvent> = {},
): TuiMouseEventResult | undefined {
    let button: TuiMouseEvent["button"] = "left";
    if (type === "move" || type === "wheel") button = "none";

    return component.handleMouse?.({
        type,
        button,
        x: 4,
        y: row,
        screenX: 4,
        screenY: row,
        width: WIDTH,
        height: component.render(WIDTH).length,
        shift: false,
        alt: false,
        ctrl: false,
        ...overrides,
    });
}

function click(component: Component, row: number): void {
    send(component, "press", row);
    send(component, "click", row);
}

function wheel(subject: Subject, delta: number): TuiMouseEventResult | undefined {
    const row = rowOf(subject.component, subject.labels[subject.selectedIndex()] ?? "");

    return send(subject.component, "wheel", row, { wheelDelta: delta });
}

function ownDescriptors(prototype: Prototype): unknown[] {
    return Reflect.ownKeys(prototype).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(prototype, key),
    ]);
}

async function installPatch(enabled = true) {
    return installInteractiveMenuSelectorsPatch(
        { interactiveMenuMouse: enabled },
        { getTui: () => undefined, getTheme: () => undefined },
    );
}

function noop(): void {}

function modelItems(count: number) {
    return range(count).map((index) => ({
        id: `model-${pad(index)}`,
        provider: "prov",
        name: `Model ${pad(index)}`,
    }));
}

function createModelSubject(count: number): Subject {
    const models = modelItems(count);
    const runtime = {
        getAvailableSnapshot: () => models,
        getModel: () => undefined,
        getError: () => undefined,
        refresh: async () => new Promise<never>(noop),
    };
    const confirmed: string[] = [];
    const created: unknown = Reflect.construct(ModelSelectorComponent, [
        { requestRender: noop },
        models[0],
        runtime,
        [],
        (model: { id: string }) => {
            confirmed.push(model.id);
        },
        noop,
    ]);
    if (!(created instanceof ModelSelectorComponent)) assert.fail("model selector not created");

    return {
        component: created,
        labels: models.map((model) => model.id),
        selectedIndex: () => selectedIndexOf(created),
        confirmed: () => confirmed,
        prototypes: () => [ModelSelectorComponent.prototype],
        dispose: () => created.dispose(),
    };
}

const scenarios: readonly Scenario[] = [
    {
        name: "model selector",
        create: async (count) => createModelSubject(count),
    },
    {
        name: "extension selector",
        async create(count) {
            const options = range(count).map((index) => `option-${pad(index)}`);
            const confirmed: string[] = [];
            const selector = new ExtensionSelectorComponent(
                "Pick one",
                options,
                (option) => {
                    confirmed.push(option);
                },
                noop,
            );

            return {
                component: selector,
                labels: options,
                selectedIndex: () => selectedIndexOf(selector),
                confirmed: () => confirmed,
                prototypes: () => [ExtensionSelectorComponent.prototype],
                dispose: () => selector.dispose(),
            };
        },
    },
    {
        name: "login selector",
        async create(count) {
            const providers: ConstructorParameters<typeof OAuthSelectorComponent>[1] = range(
                count,
            ).map((index) => ({
                id: `provider-${pad(index)}`,
                name: `Provider ${pad(index)}`,
                authType: "api_key",
            }));
            const confirmed: string[] = [];
            const selector = new OAuthSelectorComponent(
                "login",
                providers,
                (id) => {
                    confirmed.push(id.replace("provider-", "Provider "));
                },
                noop,
            );

            return {
                component: selector,
                labels: providers.map((provider) => provider.name),
                selectedIndex: () => selectedIndexOf(selector),
                confirmed: () => confirmed,
                prototypes: () => [OAuthSelectorComponent.prototype],
                dispose: () => selector.dispose(),
            };
        },
    },
    {
        name: "scoped models selector",
        async create(count) {
            const constructor = await loadPiInternalModule(
                "modes/interactive/components/scoped-models-selector.js",
                {
                    scope: "test",
                    feature: "scoped models selector",
                    parse: (module) => {
                        if (!isObject(module)) return undefined;
                        if (!("ScopedModelsSelectorComponent" in module)) return undefined;

                        const candidate = module.ScopedModelsSelectorComponent;
                        if (!isConstructor(candidate)) return undefined;

                        return candidate;
                    },
                },
            );
            if (constructor === undefined) assert.fail("scoped models selector not found");

            const models = modelItems(count);
            const toggled: string[] = [];
            const created: unknown = Reflect.construct(constructor, [
                { allModels: models, enabledModelIds: null },
                {
                    onChange: (enabledIds: string[] | null) => {
                        const enabled = enabledIds ?? [];
                        const removed = models.find(
                            (model) => !enabled.includes(`${model.provider}/${model.id}`),
                        );
                        if (removed !== undefined) toggled.push(removed.id);
                    },
                    onPersist: noop,
                    onCancel: noop,
                },
            ]);
            if (!isComponent(created) || !hasSelectedIndex(created)) {
                assert.fail("scoped models selector not created");
            }

            return {
                component: created,
                labels: models.map((model) => model.id),
                selectedIndex: () => selectedIndexOf(created),
                confirmed: () => toggled,
                prototypes: () => [prototypeOfInstance(created)],
                dispose: noop,
            };
        },
    },
    {
        name: "session list",
        async create(count) {
            const sessions: SessionInfo[] = range(count).map((index) => ({
                path: `/sessions/session-${pad(index)}.jsonl`,
                id: `id-${pad(index)}`,
                cwd: "/work",
                created: new Date(2_000_000_000_000),
                modified: new Date(2_000_000_000_000 - index * 60_000),
                messageCount: index + 1,
                firstMessage: `session-${pad(index)}`,
                allMessagesText: `session-${pad(index)}`,
            }));
            const confirmed: string[] = [];
            const selector = new SessionSelectorComponent(
                async () => sessions,
                async () => sessions,
                (path) => {
                    confirmed.push(path.replace("/sessions/", "").replace(".jsonl", ""));
                },
                noop,
                noop,
                noop,
            );
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 0);
            });
            const host: Component = selector;
            if (!hasSessionList(host)) assert.fail("session list not found");

            const list = host.sessionList;

            return {
                component: selector,
                labels: sessions.map((session) => session.firstMessage),
                selectedIndex: () => list.selectedIndex,
                confirmed: () => confirmed,
                prototypes: () => [SessionSelectorComponent.prototype, prototypeOfInstance(list)],
                dispose: noop,
            };
        },
    },
    {
        name: "tree list",
        async create(count) {
            let tree: SessionTreeNode | undefined;
            for (const index of [...range(count)].reverse()) {
                let parentId: string | null = null;
                if (index > 0) parentId = `entry-${pad(index - 1)}`;

                let children: SessionTreeNode[] = [];
                if (tree !== undefined) children = [tree];

                tree = {
                    entry: {
                        type: "message",
                        id: `entry-${pad(index)}`,
                        parentId,
                        timestamp: "2024-01-02T03:04:00.000Z",
                        message: { role: "user", content: `tree-${pad(index)}`, timestamp: 0 },
                    },
                    children,
                };
            }

            if (tree === undefined) assert.fail("empty tree");

            const confirmed: string[] = [];
            const selector = new TreeSelectorComponent(
                [tree],
                "entry-00",
                20,
                (id) => {
                    confirmed.push(id.replace("entry-", "tree-"));
                },
                noop,
            );
            const host: Component = selector;
            if (!hasTreeList(host)) assert.fail("tree list not found");

            const list = host.treeList;

            return {
                component: selector,
                labels: range(count).map((index) => `tree-${pad(index)}`),
                selectedIndex: () => list.selectedIndex,
                confirmed: () => confirmed,
                prototypes: () => [TreeSelectorComponent.prototype, prototypeOfInstance(list)],
                dispose: noop,
            };
        },
    },
];

beforeAll(() => {
    initTheme(undefined, false);
});

for (const scenario of scenarios) {
    describe(scenario.name, () => {
        test("hover highlights a row without moving the selection", async () => {
            const patch = await installPatch();
            const subject = await scenario.create(ITEM_COUNT);
            try {
                const before = subject.component.render(WIDTH);
                const row = rowOf(subject.component, subject.labels[3] ?? "");
                const result = send(subject.component, "move", row);
                const after = subject.component.render(WIDTH);
                assert.equal(result?.handled, true);
                assert.notEqual(after[row], before[row]);
                assert.deepEqual(
                    after.filter((_line, index) => index !== row),
                    before.filter((_line, index) => index !== row),
                );
                assert.equal(subject.selectedIndex(), 0);
                send(subject.component, "move", rowOf(subject.component, subject.labels[0] ?? ""));
                assert.deepEqual(subject.component.render(WIDTH), before);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });

        test("wheel moves the selection by one row and clamps at both ends", async () => {
            const patch = await installPatch();
            const subject = await scenario.create(ITEM_COUNT);
            try {
                assert.equal(wheel(subject, 1)?.render, true);
                assert.equal(subject.selectedIndex(), 1);
                assert.equal(wheel(subject, -1)?.render, true);
                assert.equal(wheel(subject, -1)?.handled, true);
                assert.equal(wheel(subject, -1)?.render, false);
                assert.equal(subject.selectedIndex(), 0);

                for (let step = 0; step < ITEM_COUNT + 10; step += 1) wheel(subject, 1);
                assert.equal(subject.selectedIndex(), ITEM_COUNT - 1);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });

        test("press keeps the selection and click selects and confirms the row", async () => {
            const patch = await installPatch();
            const subject = await scenario.create(ITEM_COUNT);
            try {
                const row = rowOf(subject.component, subject.labels[4] ?? "");
                assert.equal(send(subject.component, "press", row)?.handled, true);
                assert.equal(subject.selectedIndex(), 0);
                assert.deepEqual(subject.confirmed(), []);
                assert.equal(send(subject.component, "click", row)?.handled, true);
                assert.deepEqual(subject.confirmed(), [subject.labels[4]]);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });

        test("rows map correctly after the list scrolls", async () => {
            const patch = await installPatch();
            const subject = await scenario.create(ITEM_COUNT);
            try {
                for (let step = 0; step < 20; step += 1) wheel(subject, 1);
                assert.equal(subject.selectedIndex(), 20);
                const before = subject.component.render(WIDTH);
                const row = rowOf(subject.component, subject.labels[22] ?? "");
                send(subject.component, "move", row);
                const after = subject.component.render(WIDTH);
                assert.notEqual(after[row], before[row]);
                assert.deepEqual(
                    after.filter((_line, index) => index !== row),
                    before.filter((_line, index) => index !== row),
                );

                click(subject.component, row);
                assert.deepEqual(subject.confirmed(), [subject.labels[22]]);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });

        test("mouse input is ignored while disabled and resumes when enabled", async () => {
            const patch = await installPatch(false);
            const subject = await scenario.create(ITEM_COUNT);
            try {
                const before = subject.component.render(WIDTH);
                const row = rowOf(subject.component, subject.labels[4] ?? "");

                send(subject.component, "move", row);
                assert.deepEqual(subject.component.render(WIDTH), before);
                wheel(subject, 1);
                click(subject.component, row);
                assert.equal(subject.selectedIndex(), 0);
                assert.deepEqual(subject.confirmed(), []);
                patch.update({ interactiveMenuMouse: true });
                send(subject.component, "move", row);
                assert.notDeepEqual(subject.component.render(WIDTH), before);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });

        test("dispose restores every patched prototype", async () => {
            const subject = await scenario.create(ITEM_COUNT);
            const before = subject.prototypes().map(ownDescriptors);
            const patch = await installPatch();
            try {
                subject.component.render(WIDTH);
                assert.notDeepEqual(subject.prototypes().map(ownDescriptors), before);
                patch.dispose();
                assert.deepEqual(subject.prototypes().map(ownDescriptors), before);
            } finally {
                subject.dispose();
                patch.dispose();
            }
        });
    });
}

describe("session list", () => {
    const scenario = scenarios.find((candidate) => candidate.name === "session list");
    if (scenario === undefined) throw new Error("missing session scenario");

    test("the search input row stays clickable and never confirms a session", async () => {
        const patch = await installPatch();
        const subject = await scenario.create(ITEM_COUNT);
        try {
            const searchRow = rowOf(subject.component, subject.labels[0] ?? "") - 2;
            assert.equal(send(subject.component, "press", searchRow)?.handled, true);
            send(subject.component, "click", searchRow);
            send(subject.component, "press", searchRow + 1);
            send(subject.component, "click", searchRow + 1);
            assert.deepEqual(subject.confirmed(), []);
            assert.equal(subject.selectedIndex(), 0);
        } finally {
            subject.dispose();
            patch.dispose();
        }
    });

    test("clicks do not confirm a session while a delete confirmation is open", async () => {
        const patch = await installPatch();
        const subject = await scenario.create(ITEM_COUNT);
        try {
            subject.component.render(WIDTH);

            if (!hasSessionList(subject.component)) assert.fail("session list not found");

            subject.component.sessionList.confirmingDeletePath = "/sessions/session-00.jsonl";

            const row = rowOf(subject.component, subject.labels[3] ?? "");
            const before = subject.component.render(WIDTH);
            send(subject.component, "move", row);
            click(subject.component, row);
            assert.deepEqual(subject.component.render(WIDTH), before);
            assert.deepEqual(subject.confirmed(), []);
        } finally {
            subject.dispose();
            patch.dispose();
        }
    });
});

describe("tree list", () => {
    const scenario = scenarios.find((candidate) => candidate.name === "tree list");
    if (scenario === undefined) throw new Error("missing tree scenario");

    test("works on top of a render wrapper installed by another extension", async () => {
        const probe = await scenario.create(ITEM_COUNT);
        const listPrototype = probe.prototypes().at(1);
        if (listPrototype === undefined) assert.fail("missing tree list prototype");

        const descriptor = Object.getOwnPropertyDescriptor(listPrototype, "render");
        const original: unknown = descriptor?.value;
        if (!isRenderFunction(original)) assert.fail("tree list render is not a function");

        Reflect.defineProperty(listPrototype, "render", {
            configurable: true,
            writable: true,
            value(this: Component, width: number): string[] {
                return original.call(this, width).map((line) => `${line} |`);
            },
        });

        const patch = await installPatch();
        const subject = await scenario.create(ITEM_COUNT);
        try {
            const before = subject.component.render(WIDTH);
            const row = rowOf(subject.component, subject.labels[5] ?? "");
            send(subject.component, "move", row);
            const after = subject.component.render(WIDTH);
            assert.notEqual(after[row], before[row]);
            assert.match(stripTerminalSequences(after[row] ?? ""), / \|\s*$/);
            click(subject.component, row);
            assert.deepEqual(subject.confirmed(), [subject.labels[5]]);
        } finally {
            patch.dispose();

            if (descriptor !== undefined)
                Reflect.defineProperty(listPrototype, "render", descriptor);
        }
    });
});

describe("model selector", () => {
    test("rows map correctly when the compact layout and pinned models are active", async () => {
        const hint = installModelSelectorHintPatch({
            compactModelSelector: true,
            hideModelProviderHint: true,
        });
        const pins = installModelSelectorPinsPatch(
            { pinnedModels: ["prov/model-07"], highlightSelectedModelProvider: false },
            () => ({ fg: (_color, text) => text }),
        );
        const patch = await installPatch();
        const subject = createModelSubject(ITEM_COUNT);
        try {
            const before = subject.component.render(WIDTH);
            const row = rowOf(subject.component, "model-02");
            send(subject.component, "move", row);
            const after = subject.component.render(WIDTH);
            assert.notEqual(after[row], before[row]);
            assert.deepEqual(
                after.filter((_line, index) => index !== row),
                before.filter((_line, index) => index !== row),
            );

            click(subject.component, row);
            assert.deepEqual(subject.confirmed(), ["model-02"]);
        } finally {
            subject.dispose();
            patch.dispose();
            pins.dispose();
            hint.dispose();
        }
    });

    test("clicking the search input is not treated as a list click", async () => {
        const patch = await installPatch();
        const subject = createModelSubject(ITEM_COUNT);
        try {
            const searchRow = rowOf(subject.component, "model-00") - 2;

            send(subject.component, "press", searchRow);
            send(subject.component, "click", searchRow);
            assert.deepEqual(subject.confirmed(), []);
            assert.equal(subject.selectedIndex(), 0);
        } finally {
            subject.dispose();
            patch.dispose();
        }
    });
});
