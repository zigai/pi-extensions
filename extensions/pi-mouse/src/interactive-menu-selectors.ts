import {
    ExtensionSelectorComponent,
    InteractiveMode,
    ModelSelectorComponent,
    OAuthSelectorComponent,
    SessionSelectorComponent,
    TreeSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
    installLinkedMethodPatch,
    installLinkedRenderPatch,
    warnPiInternalPatchUnavailable,
} from "@zigai/pi-extension-internals";
import {
    installInteractiveListMouse,
    type HoverStyleTheme,
    type HoverTui,
    type InteractiveListAdapter,
    type InteractiveListRowSpan,
    type PatchableListPrototype,
} from "@zigai/pi-tui-mouse";

const SCOPE = "pi-mouse";
const MODEL_SELECTOR_PATCH_KEY = Symbol.for("zigai.pi-mouse.interactive-menu.model-selector");
const EXTENSION_SELECTOR_PATCH_KEY = Symbol.for(
    "zigai.pi-mouse.interactive-menu.extension-selector",
);
const OAUTH_SELECTOR_PATCH_KEY = Symbol.for("zigai.pi-mouse.interactive-menu.oauth-selector");
const SCOPED_MODELS_SELECTOR_PATCH_KEY = Symbol.for(
    "zigai.pi-mouse.interactive-menu.scoped-models-selector",
);
const SESSION_LIST_PATCH_KEY = Symbol.for("zigai.pi-mouse.interactive-menu.session-list");
const TREE_LIST_PATCH_KEY = Symbol.for("zigai.pi-mouse.interactive-menu.tree-list");

// Set by pi-tree while its preview pane shares each row with the list.
const TREE_PREVIEW_LEFT_WIDTH_KEY = Symbol.for("zigai.pi.tree-timestamps.preview-left-width");
const MODEL_SELECTOR_MAX_VISIBLE = 10;
const EXTENSION_SELECTOR_MAX_VISIBLE = 10;
const OAUTH_SELECTOR_MAX_VISIBLE = 8;
const SESSION_LIST_HEADER_ROWS = 2;

export type InteractiveMenuSelectorsConfig = {
    readonly interactiveMenus: boolean;
};

export type InteractiveMenuSelectorsDeps = {
    readonly getTui: () => HoverTui | undefined;
    readonly getTheme: () => HoverStyleTheme | undefined;
};

export type InteractiveMenuSelectorsHandle = {
    update(config: InteractiveMenuSelectorsConfig): void;
    dispose(): void;
};

type Disposable = { dispose(): void };

// Pi declares these fields private, so each is read as unknown and checked where it is used.
type MenuInstance = {
    selectedIndex?: unknown;
    listContainer?: unknown;
    searchInput?: unknown;
    updateList?: () => void;
    filteredModels?: unknown;
    options?: unknown;
    filteredProviders?: unknown;
    filteredItems?: unknown;
    maxVisible?: unknown;
    sessionList?: unknown;
    filteredSessions?: unknown;
    selectionTouched?: unknown;
    pendingSelectedPath?: unknown;
    confirmingDeletePath?: unknown;
    treeList?: unknown;
    filteredNodes?: unknown;
    maxVisibleLines?: unknown;
    [TREE_PREVIEW_LEFT_WIDTH_KEY]?: unknown;
};

type MenuPrototype = PatchableListPrototype<MenuInstance>;
type MenuAdapter = InteractiveListAdapter<MenuInstance>;

type ChildLinesSnapshot = {
    readonly children: readonly unknown[];
    readonly parts: readonly unknown[];
};

type ChildLayoutHost = { readonly childLines: ChildLinesSnapshot };

type VisibleRange = {
    readonly start: number;
    readonly end: number;
};

type ItemsKey =
    | "filteredModels"
    | "options"
    | "filteredProviders"
    | "filteredItems"
    | "filteredSessions"
    | "filteredNodes";

type MaxVisibleKey = "maxVisible" | "maxVisibleLines";

type ContainerListSpec = {
    readonly itemsKey: ItemsKey;
    readonly fixedMaxVisible?: number;
    readonly maxVisibleKey?: MaxVisibleKey;
};

type FlatListSpec = {
    readonly itemsKey: ItemsKey;
    readonly maxVisibleKey: MaxVisibleKey;
    readonly headerRows: number;
};

type ListKey = "sessionList" | "treeList";

type SearchInputWithMouse = {
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
};

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function isObject(value: unknown): value is object {
    return typeof value === "object" && value !== null;
}

function isMenuInstance(value: unknown): value is MenuInstance {
    return isObject(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function isMenuPrototype(value: unknown): value is MenuPrototype {
    return (
        isObject(value) &&
        "render" in value &&
        typeof value.render === "function" &&
        "handleInput" in value &&
        typeof value.handleInput === "function"
    );
}

function isChildLinesSnapshot(value: unknown): value is ChildLinesSnapshot {
    return (
        isObject(value) &&
        "children" in value &&
        isUnknownArray(value.children) &&
        "parts" in value &&
        isUnknownArray(value.parts)
    );
}

function hasChildLayout(value: unknown): value is ChildLayoutHost {
    return isObject(value) && "childLines" in value && isChildLinesSnapshot(value.childLines);
}

function hasSearchInputMouse(value: unknown): value is SearchInputWithMouse {
    return isObject(value) && "handleMouse" in value && typeof value.handleMouse === "function";
}

type SelectorFactory = (done: () => void) => { readonly component: MenuInstance };

type SelectorHost = {
    showSelector(create: SelectorFactory): void;
};

function isSelectorHost(value: unknown): value is SelectorHost {
    return isObject(value) && "showSelector" in value && typeof value.showSelector === "function";
}

function isString(value: unknown): value is string {
    return typeof value === "string";
}

function countOf(instance: MenuInstance, key: ItemsKey): number {
    const items = instance[key];
    if (!isUnknownArray(items)) return 0;

    return items.length;
}

function maxVisibleOf(instance: MenuInstance, spec: ContainerListSpec): number | undefined {
    if (spec.fixedMaxVisible !== undefined) return spec.fixedMaxVisible;
    if (spec.maxVisibleKey === undefined) return undefined;

    const value = instance[spec.maxVisibleKey];
    if (!isFiniteNumber(value)) return undefined;

    return value;
}

function visibleRange(count: number, selectedIndex: number, maxVisible: number): VisibleRange {
    const start = Math.max(
        0,
        Math.min(selectedIndex - Math.floor(maxVisible / 2), count - maxVisible),
    );
    return { start, end: Math.min(start + maxVisible, count) };
}

// Container caches the layout of its last render; its own mouse routing reads the same cache.
function heightsOf(snapshot: ChildLinesSnapshot): number[] | undefined {
    if (snapshot.children.length !== snapshot.parts.length) return undefined;

    const heights: number[] = [];
    for (const part of snapshot.parts) {
        if (!isUnknownArray(part)) return undefined;

        heights.push(part.length);
    }

    return heights;
}

function containerRowSpans(
    instance: MenuInstance,
    spec: ContainerListSpec,
): readonly InteractiveListRowSpan[] {
    const { selectedIndex, listContainer } = instance;
    const maxVisible = maxVisibleOf(instance, spec);
    if (!isFiniteNumber(selectedIndex) || maxVisible === undefined) return [];
    if (!hasChildLayout(instance)) return [];

    const heights = heightsOf(instance.childLines);
    const listIndex = instance.childLines.children.indexOf(listContainer);
    if (heights === undefined || listIndex < 0) return [];

    let rowTop = 0;
    for (const height of heights.slice(0, listIndex)) rowTop += height;

    let rowHeights: readonly number[] = [];
    if (hasChildLayout(listContainer)) {
        rowHeights = heightsOf(listContainer.childLines) ?? [];
    }

    const { start, end } = visibleRange(
        countOf(instance, spec.itemsKey),
        selectedIndex,
        maxVisible,
    );
    const spans: InteractiveListRowSpan[] = [];
    for (let offset = 0; offset < end - start; offset += 1) {
        const height = rowHeights[offset] ?? 1;
        if (height > 0) spans.push({ itemIndex: start + offset, startRow: rowTop, height });

        rowTop += height;
    }

    return spans;
}

function flatRowSpans(
    instance: MenuInstance,
    spec: FlatListSpec,
): readonly InteractiveListRowSpan[] {
    const { selectedIndex } = instance;
    const maxVisible = maxVisibleOf(instance, spec);
    if (!isFiniteNumber(selectedIndex) || maxVisible === undefined) return [];

    const { start, end } = visibleRange(
        countOf(instance, spec.itemsKey),
        selectedIndex,
        maxVisible,
    );
    const spans: InteractiveListRowSpan[] = [];
    for (let itemIndex = start; itemIndex < end; itemIndex += 1) {
        spans.push({ itemIndex, startRow: spec.headerRows + itemIndex - start, height: 1 });
    }

    return spans;
}

function menuPrototypeOf(value: MenuInstance): MenuPrototype | undefined {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!isMenuPrototype(prototype)) return undefined;

    return prototype;
}

function selectedIndexOf(instance: MenuInstance): number {
    const { selectedIndex } = instance;
    if (!isFiniteNumber(selectedIndex)) return 0;

    return selectedIndex;
}

function createContainerListAdapter(spec: ContainerListSpec): MenuAdapter {
    return {
        getItemCount: (instance) => countOf(instance, spec.itemsKey),
        getSelectedIndex: selectedIndexOf,
        setSelectedIndex(instance, index) {
            instance.selectedIndex = index;
        },
        onSelectionChanged(instance) {
            instance.updateList?.();
        },
        getVisibleRowSpans: (instance) => containerRowSpans(instance, spec),
    };
}

function createSessionListAdapter(): MenuAdapter {
    const spec: FlatListSpec = {
        itemsKey: "filteredSessions",
        maxVisibleKey: "maxVisible",
        headerRows: SESSION_LIST_HEADER_ROWS,
    };

    return {
        getItemCount: (instance) => countOf(instance, spec.itemsKey),
        getSelectedIndex: selectedIndexOf,
        setSelectedIndex(instance, index) {
            instance.selectedIndex = index;
            instance.selectionTouched = true;
            instance.pendingSelectedPath = undefined;
        },
        isActive: (instance) => !isString(instance.confirmingDeletePath),
        getVisibleRowSpans: (instance) => flatRowSpans(instance, spec),
    };
}

function createTreeListAdapter(): MenuAdapter {
    const spec: FlatListSpec = {
        itemsKey: "filteredNodes",
        maxVisibleKey: "maxVisibleLines",
        headerRows: 0,
    };

    return {
        getItemCount: (instance) => countOf(instance, spec.itemsKey),
        getSelectedIndex: selectedIndexOf,
        setSelectedIndex(instance, index) {
            instance.selectedIndex = index;
        },
        getVisibleRowSpans(instance) {
            const spans = flatRowSpans(instance, spec);
            const maxWidth = instance[TREE_PREVIEW_LEFT_WIDTH_KEY];
            if (!isFiniteNumber(maxWidth) || maxWidth <= 0) return spans;

            return spans.map((span) => ({ ...span, maxWidth }));
        },
    };
}

export function installInteractiveMenuSelectorsPatch(
    config: InteractiveMenuSelectorsConfig,
    deps: InteractiveMenuSelectorsDeps,
): InteractiveMenuSelectorsHandle {
    let current = config;
    let disposed = false;
    const installed: Disposable[] = [];
    const isDisposed = (): boolean => disposed;
    const isEnabled = (): boolean => !disposed && current.interactiveMenus;

    const installList = (
        feature: string,
        prototype: MenuPrototype,
        adapter: MenuAdapter,
        patchKey: symbol,
    ): void => {
        try {
            installed.push(
                installInteractiveListMouse(prototype, adapter, {
                    isEnabled,
                    getTui: deps.getTui,
                    getTheme: deps.getTheme,
                    patchKey,
                }),
            );
        } catch (cause: unknown) {
            warnPiInternalPatchUnavailable(SCOPE, feature, cause);
        }
    };

    const installSearchInputMouse = (prototype: MenuPrototype): void => {
        if (prototype.handleMouse !== undefined) return;

        const forwardToSearchInput = function (
            this: MenuInstance,
            event: TuiMouseEvent,
        ): TuiMouseEventResult | undefined {
            if (!isEnabled() || event.y !== 0) return undefined;

            const { searchInput } = this;
            if (!hasSearchInputMouse(searchInput)) return undefined;

            return searchInput.handleMouse({ ...event, height: 1 });
        };

        if (
            !Reflect.defineProperty(prototype, "handleMouse", {
                configurable: true,
                writable: true,
                value: forwardToSearchInput,
            })
        ) {
            return;
        }

        installed.push({
            dispose(): void {
                if (prototype.handleMouse === forwardToSearchInput) {
                    Reflect.deleteProperty(prototype, "handleMouse");
                }
            },
        });
    };

    const installLazyListPrototype = (
        feature: string,
        hostPrototype: MenuPrototype,
        listKey: ListKey,
        installOnList: (listPrototype: MenuPrototype) => void,
    ): void => {
        let attempted = false;

        try {
            installed.push(
                installLinkedRenderPatch(
                    hostPrototype,
                    (predecessor) =>
                        function (this: MenuInstance, width: number): readonly string[] {
                            if (!attempted && !isDisposed()) {
                                attempted = true;

                                const list = this[listKey];
                                let listPrototype: MenuPrototype | undefined;
                                if (isMenuInstance(list)) listPrototype = menuPrototypeOf(list);

                                if (listPrototype === undefined) {
                                    warnPiInternalPatchUnavailable(SCOPE, feature);
                                } else {
                                    installOnList(listPrototype);
                                }
                            }

                            return predecessor.call(this, width);
                        },
                ),
            );
        } catch (cause: unknown) {
            warnPiInternalPatchUnavailable(SCOPE, feature, cause);
        }
    };

    // Bundled Pi does not export this component, and its unbundled module is a different class, so
    // the prototype is only reachable through an instance Pi shows.
    const installScopedModelsCapture = (): void => {
        const feature = "scoped models selector mouse support";
        const host: unknown = InteractiveMode.prototype;
        if (!isSelectorHost(host)) {
            warnPiInternalPatchUnavailable(SCOPE, feature);
            return;
        }

        let attempted = false;
        const patchShownSelector = (component: MenuInstance): void => {
            if (attempted || isDisposed()) return;
            if (component.constructor.name !== "ScopedModelsSelectorComponent") return;

            attempted = true;

            const prototype = menuPrototypeOf(component);
            if (prototype === undefined) {
                warnPiInternalPatchUnavailable(SCOPE, feature);
                return;
            }

            installList(
                feature,
                prototype,
                createContainerListAdapter({
                    itemsKey: "filteredItems",
                    maxVisibleKey: "maxVisible",
                }),
                SCOPED_MODELS_SELECTOR_PATCH_KEY,
            );
        };

        try {
            installed.push(
                installLinkedMethodPatch(
                    host,
                    "showSelector",
                    (predecessor) =>
                        function (this: SelectorHost, create: SelectorFactory): void {
                            predecessor.call(this, (done) => {
                                const created = create(done);
                                patchShownSelector(created.component);
                                return created;
                            });
                        },
                ),
            );
        } catch (cause: unknown) {
            warnPiInternalPatchUnavailable(SCOPE, feature, cause);
        }
    };

    installList(
        "model selector mouse support",
        ModelSelectorComponent.prototype,
        createContainerListAdapter({
            itemsKey: "filteredModels",
            fixedMaxVisible: MODEL_SELECTOR_MAX_VISIBLE,
        }),
        MODEL_SELECTOR_PATCH_KEY,
    );

    installList(
        "extension selector mouse support",
        ExtensionSelectorComponent.prototype,
        createContainerListAdapter({
            itemsKey: "options",
            fixedMaxVisible: EXTENSION_SELECTOR_MAX_VISIBLE,
        }),
        EXTENSION_SELECTOR_PATCH_KEY,
    );

    installList(
        "login selector mouse support",
        OAuthSelectorComponent.prototype,
        createContainerListAdapter({
            itemsKey: "filteredProviders",
            fixedMaxVisible: OAUTH_SELECTOR_MAX_VISIBLE,
        }),
        OAUTH_SELECTOR_PATCH_KEY,
    );

    installLazyListPrototype(
        "session selector mouse support",
        SessionSelectorComponent.prototype,
        "sessionList",
        (listPrototype) => {
            installSearchInputMouse(listPrototype);
            installList(
                "session selector mouse support",
                listPrototype,
                createSessionListAdapter(),
                SESSION_LIST_PATCH_KEY,
            );
        },
    );

    installLazyListPrototype(
        "tree selector mouse support",
        TreeSelectorComponent.prototype,
        "treeList",
        (listPrototype) => {
            installList(
                "tree selector mouse support",
                listPrototype,
                createTreeListAdapter(),
                TREE_LIST_PATCH_KEY,
            );
        },
    );

    installScopedModelsCapture();

    return {
        update(next): void {
            if (!disposed) current = next;
        },
        dispose(): void {
            if (disposed) return;

            disposed = true;

            for (const handle of [...installed].reverse()) handle.dispose();

            installed.length = 0;
        },
    };
}
