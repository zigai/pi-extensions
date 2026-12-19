import {
    SelectList,
    SettingsList,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { warnPiInternalPatchUnavailable } from "@zigai/pi-extension-internals";
import {
    installInteractiveListMouse,
    type HoverStyleTheme,
    type HoverTui,
    type InteractiveListAdapter,
    type InteractiveListMouseHandle,
    type InteractiveListRowSpan,
    type PatchableListPrototype,
} from "@zigai/pi-tui-mouse";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const SELECT_LIST_MOUSE_PATCH = Symbol.for("zigai.pi-ui-tweaks.interactive-menu-select-list-mouse");
const SETTINGS_LIST_MOUSE_PATCH = Symbol.for(
    "zigai.pi-ui-tweaks.interactive-menu-settings-list-mouse",
);
const SETTINGS_SEARCH_ROW_OFFSET = 2;

export type InteractiveMenuListsConfig = {
    readonly interactiveMenuMouse: boolean;
};

export type InteractiveMenuListsDeps = {
    readonly getTui: () => HoverTui | undefined;
    readonly getTheme: () => HoverStyleTheme | undefined;
    readonly selectListPrototype?: unknown;
    readonly settingsListPrototype?: unknown;
};

export type InteractiveMenuListsHandle = {
    update(config: InteractiveMenuListsConfig): void;
    dispose(): void;
};

const visibleRangeSchema = Type.Object({
    startIndex: Type.Number(),
    endIndex: Type.Number(),
});

type VisibleRange = Static<typeof visibleRangeSchema>;

const selectListInstanceSchema = Type.Object({
    filteredItems: Type.Array(Type.Unknown()),
    selectedIndex: Type.Number(),
    getVisibleRange: Type.Unsafe<() => VisibleRange>(Type.Function([], Type.Unknown())),
});

const settingsListInstanceSchema = Type.Object({
    selectedIndex: Type.Number(),
    searchEnabled: Type.Boolean(),
    submenuComponent: Type.Unknown(),
    getDisplayItems: Type.Unsafe<() => readonly unknown[]>(Type.Function([], Type.Unknown())),
    getVisibleRange: Type.Unsafe<(displayItems: readonly unknown[]) => VisibleRange>(
        Type.Function([], Type.Unknown()),
    ),
});

type SelectListInstance = Static<typeof selectListInstanceSchema>;
type SettingsListInstance = Static<typeof settingsListInstanceSchema>;

function createListPrototypeSchema<TInstance extends object>() {
    return Type.Object({
        render: Type.Unsafe<PatchableListPrototype<TInstance>["render"]>(
            Type.Function([], Type.Unknown()),
        ),
        handleMouse: Type.Unsafe<
            (this: TInstance, event: TuiMouseEvent) => TuiMouseEventResult | undefined
        >(Type.Function([], Type.Unknown())),
        getVisibleRange: Type.Function([], Type.Unknown()),
    });
}

const selectListPrototypeSchema = createListPrototypeSchema<SelectListInstance>();
const settingsListPrototypeSchema = Type.Object({
    ...createListPrototypeSchema<SettingsListInstance>().properties,
    getDisplayItems: Type.Function([], Type.Unknown()),
});

const selectListPrototypeRuntime = {
    parse(value: unknown): PatchableListPrototype<SelectListInstance> | null {
        if (!Value.Check(selectListPrototypeSchema, value)) return null;

        return value;
    },
};

const settingsListPrototypeRuntime = {
    parse(value: unknown): PatchableListPrototype<SettingsListInstance> | null {
        if (!Value.Check(settingsListPrototypeSchema, value)) return null;

        return value;
    },
};

const visibleRangeRuntime = {
    parse(value: unknown): VisibleRange | null {
        if (!Value.Check(visibleRangeSchema, value)) return null;

        return value;
    },
};

function buildRowSpans(
    range: VisibleRange | null,
    itemCount: number,
    firstItemRow: number,
): InteractiveListRowSpan[] {
    if (range === null) return [];

    const spans: InteractiveListRowSpan[] = [];
    const endIndex = Math.min(range.endIndex, itemCount);
    for (let itemIndex = Math.max(0, range.startIndex); itemIndex < endIndex; itemIndex += 1) {
        spans.push({
            itemIndex,
            startRow: firstItemRow + itemIndex - range.startIndex,
            height: 1,
        });
    }

    return spans;
}

const selectListAdapter: InteractiveListAdapter<SelectListInstance> = {
    getItemCount(instance): number {
        if (!Value.Check(selectListInstanceSchema, instance)) return 0;

        return instance.filteredItems.length;
    },

    getSelectedIndex(instance): number {
        if (!Value.Check(selectListInstanceSchema, instance)) return -1;

        return instance.selectedIndex;
    },

    setSelectedIndex(instance, index): void {
        if (!Value.Check(selectListInstanceSchema, instance)) return;

        instance.selectedIndex = index;
    },

    getVisibleRowSpans(instance): readonly InteractiveListRowSpan[] {
        if (!Value.Check(selectListInstanceSchema, instance)) return [];
        if (instance.filteredItems.length === 0) return [];

        return buildRowSpans(
            visibleRangeRuntime.parse(instance.getVisibleRange()),
            instance.filteredItems.length,
            0,
        );
    },
};

const settingsListAdapter: InteractiveListAdapter<SettingsListInstance> = {
    getItemCount(instance): number {
        if (!Value.Check(settingsListInstanceSchema, instance)) return 0;

        return instance.getDisplayItems().length;
    },

    getSelectedIndex(instance): number {
        if (!Value.Check(settingsListInstanceSchema, instance)) return -1;

        return instance.selectedIndex;
    },

    setSelectedIndex(instance, index): void {
        if (!Value.Check(settingsListInstanceSchema, instance)) return;

        instance.selectedIndex = index;
    },

    getVisibleRowSpans(instance): readonly InteractiveListRowSpan[] {
        if (!Value.Check(settingsListInstanceSchema, instance)) return [];

        const displayItems = instance.getDisplayItems();
        if (displayItems.length === 0) return [];

        let firstItemRow = 0;
        if (instance.searchEnabled) {
            firstItemRow = SETTINGS_SEARCH_ROW_OFFSET;
        }

        return buildRowSpans(
            visibleRangeRuntime.parse(instance.getVisibleRange(displayItems)),
            displayItems.length,
            firstItemRow,
        );
    },

    isActive(instance): boolean {
        if (!Value.Check(settingsListInstanceSchema, instance)) return false;

        return instance.submenuComponent === null;
    },
};

type ListPatchInput<TInstance extends object> = {
    readonly feature: string;
    readonly prototype: PatchableListPrototype<TInstance> | null;
    readonly adapter: InteractiveListAdapter<TInstance>;
    readonly patchKey: symbol;
    readonly isEnabled: () => boolean;
    readonly deps: InteractiveMenuListsDeps;
};

function installListPatch<TInstance extends object>(
    input: ListPatchInput<TInstance>,
): InteractiveListMouseHandle | undefined {
    if (input.prototype === null) {
        warnPiInternalPatchUnavailable("pi-ui-tweaks", input.feature);
        return undefined;
    }

    return installInteractiveListMouse(input.prototype, input.adapter, {
        hoverOnly: true,
        isEnabled: input.isEnabled,
        getTui: input.deps.getTui,
        getTheme: input.deps.getTheme,
        patchKey: input.patchKey,
    });
}

export function installInteractiveMenuListsPatch(
    config: InteractiveMenuListsConfig,
    deps: InteractiveMenuListsDeps,
): InteractiveMenuListsHandle {
    let enabled = config.interactiveMenuMouse;
    let disposed = false;
    const isEnabled = (): boolean => enabled;
    let selectListPrototype = deps.selectListPrototype;
    if (selectListPrototype === undefined) {
        selectListPrototype = SelectList.prototype;
    }

    let settingsListPrototype = deps.settingsListPrototype;
    if (settingsListPrototype === undefined) {
        settingsListPrototype = SettingsList.prototype;
    }

    const handles = [
        installListPatch({
            feature: "interactive select list mouse",
            prototype: selectListPrototypeRuntime.parse(selectListPrototype),
            adapter: selectListAdapter,
            patchKey: SELECT_LIST_MOUSE_PATCH,
            isEnabled,
            deps,
        }),
        installListPatch({
            feature: "interactive settings list mouse",
            prototype: settingsListPrototypeRuntime.parse(settingsListPrototype),
            adapter: settingsListAdapter,
            patchKey: SETTINGS_LIST_MOUSE_PATCH,
            isEnabled,
            deps,
        }),
    ];

    return {
        update(next): void {
            if (!disposed) enabled = next.interactiveMenuMouse;
        },

        dispose(): void {
            if (disposed) return;

            disposed = true;
            enabled = false;

            for (const handle of handles) handle?.dispose();
        },
    };
}
