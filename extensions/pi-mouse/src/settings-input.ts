import type { ExtensionSettingsDefinitionInput } from "@zigai/pi-extension-settings";
import { Type } from "typebox";

export const settingsSchema = Type.Object(
    {
        enabled: Type.Boolean({
            default: true,
            description:
                "Enable Pi Mouse patches for multiplexer hover reporting and built-in menu mouse interaction.",
        }),
        multiplexerAllMotionMouse: Type.Boolean({
            default: true,
            description:
                "Emit DEC mode 1003 all-motion mouse tracking in fullscreen mode inside terminal multiplexers (`tmux`, `zellij`, `screen`) so hover highlights work.",
        }),
        interactiveMenus: Type.Boolean({
            default: true,
            description:
                "Enable mouse hover highlights, wheel scrolling, and click selection across Pi's built-in menus and selectors (`/`, `@`, `/model`, `/resume`, `/tree`, `/settings`, `/theme`, `/thinking`, `/login`, `/scoped-models`, `ctx.ui.select()`).",
        }),
    },
    { additionalProperties: false },
);

const settingsInput = {
    id: "pi-mouse",
    title: "Pi Mouse",
    description: "Settings for mouse support in Pi menus and terminal multiplexers.",
    schemaId:
        "https://raw.githubusercontent.com/zigai/pi-tweaks/master/extensions/pi-mouse/config.schema.json",
    schema: settingsSchema,
} satisfies ExtensionSettingsDefinitionInput<typeof settingsSchema>;

export default settingsInput;
