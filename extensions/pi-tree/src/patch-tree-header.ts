import { keyText } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const TREE_TITLE_PATCH_KEY = Symbol.for("zigai.pi.tree-timestamps.title-patched");
const PREVIEW_TOGGLE_HINT = "Shift+P";
const TREE_TITLE_TEXT = "  Session Tree";
const LEGACY_TREE_HELP_TEXT = "↑/↓: move.";
const CURRENT_TREE_HELP_TEXT = "↑/↓ move";

type TreeHelpTheme = {
    fg(role: string, text: string): string;
};

type ComponentLike = {
    text?: unknown;
    invalidate(): void;
    render(width: number): string[];
};

type AddChild = (this: TreeHeaderPatchTarget, component: ComponentLike) => void;

export type TreeHeaderPatchTarget = {
    addChild: AddChild;
};

type TreeHeaderPatchRecord = {
    readonly originalAddChild: AddChild;
    readonly patchedAddChild: AddChild;
    readonly prototype: TreeHeaderPatchTarget;
};

function isAddChild(value: unknown): value is AddChild {
    return typeof value === "function";
}

function isTreeHeaderPatchTargetValue(value: unknown): value is TreeHeaderPatchTarget {
    if (typeof value !== "object" || value === null) return false;
    return isAddChild(Object.getOwnPropertyDescriptor(value, "addChild")?.value);
}

function isTreeHeaderPatchRecord(value: unknown): value is TreeHeaderPatchRecord {
    if (typeof value !== "object" || value === null) return false;
    return (
        isAddChild(Object.getOwnPropertyDescriptor(value, "originalAddChild")?.value) &&
        isAddChild(Object.getOwnPropertyDescriptor(value, "patchedAddChild")?.value) &&
        isTreeHeaderPatchTargetValue(Object.getOwnPropertyDescriptor(value, "prototype")?.value)
    );
}

function getTreeHeaderPatch(): TreeHeaderPatchRecord | true | undefined {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, TREE_TITLE_PATCH_KEY);
    if (descriptor === undefined) return undefined;
    if (descriptor.value === true) return true;
    if (isTreeHeaderPatchRecord(descriptor.value)) return descriptor.value;
    return undefined;
}

function setTreeHeaderPatch(value: TreeHeaderPatchRecord | undefined): void {
    if (value === undefined) {
        Reflect.deleteProperty(globalThis, TREE_TITLE_PATCH_KEY);
        return;
    }

    Object.defineProperty(globalThis, TREE_TITLE_PATCH_KEY, {
        configurable: true,
        value,
        writable: true,
    });
}

function titleCaseKey(key: string): string {
    return key
        .split("/")
        .map((alt) =>
            alt
                .split("+")
                .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
                .join("+"),
        )
        .join("/");
}

function formatTreeHelpKey(key: string): string {
    return titleCaseKey(
        key
            .replaceAll("ctrl+left/alt+left", "ctrl+←")
            .replaceAll("ctrl+right/alt+right", "ctrl+→")
            .replaceAll("left", "←")
            .replaceAll("right", "→")
            .replaceAll("up", "↑")
            .replaceAll("down", "↓"),
    );
}

function treeHelpKey(keybinding: Parameters<typeof keyText>[0]): string {
    return formatTreeHelpKey(keyText(keybinding));
}

function foldHint(fold: string, unfold: string): string {
    if (fold === "Ctrl+←" && unfold === "Ctrl+→") return "Ctrl+←/→";
    return `${fold}/${unfold}`;
}

function treeHelpHints(): readonly (readonly [string, string])[] {
    return [
        ["↑/↓", "move"],
        ["←/→", "page"],
        [foldHint(treeHelpKey("app.tree.foldOrUp"), treeHelpKey("app.tree.unfoldOrDown")), "fold"],
        [treeHelpKey("app.tree.editLabel"), "label"],
        [treeHelpKey("app.tree.filter.cycleForward"), "filter"],
        [treeHelpKey("app.tree.toggleLabelTimestamp"), "time"],
        [PREVIEW_TOGGLE_HINT, "preview"],
    ];
}

function formatHintSegment(key: string, action: string, theme?: TreeHelpTheme): string {
    if (theme === undefined) return `${key} ${action}`;
    return `${theme.fg("text", key)} ${theme.fg("dim", action)}`;
}

function hintSeparator(theme?: TreeHelpTheme): string {
    if (theme === undefined) return " · ";
    return theme.fg("dim", " · ");
}

function getTreeHelpText(theme?: TreeHelpTheme): string {
    const sep = hintSeparator(theme);
    return treeHelpHints()
        .map(([key, action]) => formatHintSegment(key, action, theme))
        .join(sep);
}

function renderTreeHelpLines(width: number, theme?: TreeHelpTheme): string[] {
    const safeWidth = Math.max(1, width);
    const sep = hintSeparator(theme);
    const indent = "  ";
    const lines: string[] = [];
    let current = "";

    for (const [key, action] of treeHelpHints()) {
        const segment = formatHintSegment(key, action, theme);
        if (current.length === 0) {
            current = `${indent}${segment}`;
            continue;
        }

        const candidate = `${current}${sep}${segment}`;
        if (visibleWidth(candidate) <= safeWidth) {
            current = candidate;
            continue;
        }

        lines.push(truncateToWidth(current, safeWidth, ""));
        current = `${indent}${segment}`;
    }

    if (current.length > 0) lines.push(truncateToWidth(current, safeWidth, ""));
    return lines;
}

function hasText(component: ComponentLike): component is ComponentLike & { text: string } {
    return typeof component.text === "string";
}

function componentText(component: ComponentLike): string | undefined {
    if (!hasText(component)) return undefined;
    return component.text;
}

function isTreeTitle(component: ComponentLike): boolean {
    return componentText(component)?.includes(TREE_TITLE_TEXT) === true;
}

function isTreeHelpComponent(component: ComponentLike): boolean {
    if (component.constructor?.name === "TreeHelp") return true;
    if (hasText(component)) return false;
    try {
        const sample = component.render(160).join(" ");
        return sample.includes(CURRENT_TREE_HELP_TEXT) || sample.includes(LEGACY_TREE_HELP_TEXT);
    } catch {
        return false;
    }
}

function updateTreeHelp(
    component: ComponentLike,
    getTheme?: () => TreeHelpTheme | undefined,
): void {
    if (hasText(component)) {
        if (
            !component.text.includes(LEGACY_TREE_HELP_TEXT) &&
            !component.text.includes(CURRENT_TREE_HELP_TEXT)
        ) {
            return;
        }

        component.text = `  ${getTreeHelpText(getTheme?.())}`;
        return;
    }

    if (!isTreeHelpComponent(component)) return;

    component.render = (width: number) => renderTreeHelpLines(width, getTheme?.());
}

/** Patches only TreeSelectorComponent children, leaving global Text rendering untouched. */
export function patchTreeHeaderText(
    prototype: TreeHeaderPatchTarget,
    getTheme?: () => TreeHelpTheme | undefined,
): void {
    if (getTreeHeaderPatch() !== undefined) return;

    const originalAddChild = prototype.addChild;
    const patchedAddChild: AddChild = function patchedTreeSelectorAddChild(component): void {
        if (isTreeTitle(component)) return;

        updateTreeHelp(component, getTheme);
        originalAddChild.call(this, component);
    };

    prototype.addChild = patchedAddChild;
    setTreeHeaderPatch({ originalAddChild, patchedAddChild, prototype });
}

/** Restores the TreeSelectorComponent child renderer when the extension unloads. */
export function restoreTreeHeaderText(): void {
    const patch = getTreeHeaderPatch();
    if (patch === undefined || patch === true) return;

    if (patch.prototype.addChild === patch.patchedAddChild) {
        patch.prototype.addChild = patch.originalAddChild;
    }

    setTreeHeaderPatch(undefined);
}
