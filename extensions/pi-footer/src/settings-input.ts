import { Type } from "typebox";
import { PI_SHORTCUT_PATTERN } from "@zigai/pi-tui-mouse/shortcut-id";
import {
    FOOTER_CUSTOM_SLOT_ID_PATTERN,
    type FooterLayout,
    type FooterSlotId,
} from "./footer-model.ts";

export const FOOTER_LAYOUT = {
    left: ["path", "branch", "provider", "model", "thinking"],
    right: ["cost", "context"],
    hidden: [],
} as const;

export type FooterShortcutSettings = {
    readonly path: string | null;
    readonly branch: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly thinking: string | null;
    readonly context: string | null;
    readonly [customSlotId: `${string}.${string}`]: string | null | undefined;
};

export type FooterShortcutSettingsInput = {
    path?: string | null;
    branch?: string | null;
    provider?: string | null;
    model?: string | null;
    thinking?: string | null;
    context?: string | null;
    [customSlotId: `${string}.${string}`]: string | null | undefined;
};

export type FooterConfig = {
    readonly separator: string;
    readonly thinkingStyle: "squares" | "text";
    readonly showGitAheadBehind: boolean;
    readonly interactiveMouse: boolean;
    readonly shortcuts: FooterShortcutSettings;
    readonly layout: FooterLayout;
};

export type LoadedFooterConfig = {
    readonly config: FooterConfig;
    readonly errors: readonly string[];
};

export type FooterSettingsSource = {
    readonly label: string;
    readonly settings: unknown;
};

export type FooterSettings = {
    $schema?: string;
    separator?: string;
    thinkingStyle?: "squares" | "text";
    showGitAheadBehind?: boolean;
    interactiveMouse?: boolean;
    shortcuts?: FooterShortcutSettingsInput;
    layout?: FooterLayoutSettings;
};

export type FooterLayoutSettings = {
    left?: readonly FooterSlotId[];
    right?: readonly FooterSlotId[];
    hidden?: readonly FooterSlotId[];
};

export type FooterLayoutSettingsParseResult = {
    readonly layout?: FooterLayoutSettings;
    readonly errors: readonly string[];
};

export type FooterSettingsParseResult = {
    readonly settings: FooterSettings;
    readonly errors: readonly string[];
};

export const builtinSlotIdSchema = Type.Union([
    Type.Literal("path"),
    Type.Literal("branch"),
    Type.Literal("provider"),
    Type.Literal("model"),
    Type.Literal("thinking"),
    Type.Literal("mcp"),
    Type.Literal("cost"),
    Type.Literal("context"),
]);

export const FOOTER_SHORTCUT_PATTERN = PI_SHORTCUT_PATTERN;
export const FOOTER_SHORTCUT_TARGET_PATTERN =
    "^(?:path|branch|provider|model|thinking|context|[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9][a-z0-9-]*)+)$";

export const optionalFooterShortcutSchema = Type.Union([
    Type.String({ minLength: 1, pattern: FOOTER_SHORTCUT_PATTERN }),
    Type.Null(),
]);

export const footerSlotIdSchema = Type.Union(
    [builtinSlotIdSchema, Type.String({ pattern: FOOTER_CUSTOM_SLOT_ID_PATTERN })],
    {
        "x-control": "combobox",
        examples: ["path", "branch", "provider", "model", "thinking", "mcp", "cost", "context"],
        description: "Built-in or extension-provided footer slot ID.",
    },
);

export const extensionSettingsInput = {
    id: "pi-footer",
    title: "Pi Footer",
    description: "Settings for footer content, ordering, and separators.",
    schemaId:
        "https://raw.githubusercontent.com/zigai/pi-tweaks/master/extensions/pi-footer/config.schema.json",
    schema: Type.Object(
        {
            separator: Type.String({
                default: "·",
                description: "Text placed between visible footer slots.",
            }),
            thinkingStyle: Type.Union([Type.Literal("squares"), Type.Literal("text")], {
                default: "squares",
                description:
                    "Thinking level appearance: adaptive square meter or the original text-only label.",
            }),
            showGitAheadBehind: Type.Boolean({
                default: false,
                description:
                    "Show upstream commit counts (↑ahead ↓behind) beside the branch. Hidden when the branch has no upstream.",
            }),
            interactiveMouse: Type.Boolean({
                default: true,
                description:
                    "Enable hover highlights and clickable pickers for path, branch, provider, model, thinking level, and context usage in fullscreen mode.",
            }),
            shortcuts: Type.Record(
                Type.String({ pattern: FOOTER_SHORTCUT_TARGET_PATTERN }),
                optionalFooterShortcutSchema,
                {
                    default: {
                        path: null,
                        branch: null,
                        provider: null,
                        model: null,
                        thinking: null,
                        context: null,
                    },
                    description:
                        "Optional keyboard shortcuts for built-in or custom namespaced footer slots (null leaves a slot unbound).",
                },
            ),
            layout: Type.Object(
                {
                    left: Type.Array(footerSlotIdSchema, {
                        uniqueItems: true,
                        default: [...FOOTER_LAYOUT.left],
                        description: "Footer slot IDs shown on the left in display order.",
                    }),
                    right: Type.Array(footerSlotIdSchema, {
                        uniqueItems: true,
                        default: [...FOOTER_LAYOUT.right],
                        description: "Footer slot IDs shown on the right in display order.",
                    }),
                    hidden: Type.Array(footerSlotIdSchema, {
                        uniqueItems: true,
                        default: [],
                        description: "Footer slot IDs hidden from both sides.",
                    }),
                },
                { default: {}, additionalProperties: false },
            ),
        },
        { additionalProperties: false },
    ),
};

export default extensionSettingsInput;
