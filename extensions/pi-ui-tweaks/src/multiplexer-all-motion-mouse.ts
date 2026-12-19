import { TuiAltScreen, type Component, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
    installKeyedLinkedMethodPatch,
    installLinkedMethodPatch,
    warnPiInternalPatchUnavailable,
} from "@zigai/pi-extension-internals";

const MULTIPLEXER_ALL_MOTION_MOUSE_PATCH = Symbol.for(
    "zigai.pi-ui-tweaks.multiplexer-all-motion-mouse-patched",
);
const WIDGET_KEY = "pi-ui-tweaks-multiplexer-all-motion-mouse";

export const ENABLE_BUTTON_MOTION_MOUSE = "\u001b[?1000h\u001b[?1002h\u001b[?1004h\u001b[?1006h";
export const ENABLE_ALL_MOTION_MOUSE =
    "\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?1004h\u001b[?1006h";
export const ENABLE_ANY_EVENT_MOUSE = "\u001b[?1003h";
export const REVERT_TO_BUTTON_MOTION_MOUSE =
    "\u001b[?1003l\u001b[?1000h\u001b[?1002h\u001b[?1004h\u001b[?1006h";

type PatchableTerminal = {
    write(data: string): void;
};

type PatchableAltScreen = {
    terminal?: PatchableTerminal;
};

type AltScreenPrototype = {
    beforeTerminalStart(this: PatchableAltScreen): void;
};

type LiveAltScreen = {
    readonly mode: string;
    readonly altScreenActive: boolean;
    readonly mouseEnabled: boolean;
    readonly stopped: boolean;
    readonly terminal: PatchableTerminal;
};

export type MultiplexerAllMotionMouseContext = {
    readonly hasUI: boolean;

    readonly ui: {
        setWidget(key: string, content: ((tui: TUI) => Component) | undefined): void;
    };
};

export type MultiplexerAllMotionMouseConfig = {
    readonly fullscreenMultiplexerAllMotionMouse: boolean;
};

export type MultiplexerAllMotionMouseHandle = {
    update(config: MultiplexerAllMotionMouseConfig): void;
    dispose(): void;
};

const altScreenPrototypeSchema = Type.Object({
    beforeTerminalStart: Type.Function([], Type.Void()),
});

const liveAltScreenSchema = Type.Object({
    mode: Type.String(),
    altScreenActive: Type.Boolean(),
    mouseEnabled: Type.Boolean(),
    stopped: Type.Boolean(),
    terminal: Type.Object({
        write: Type.Function([Type.String()], Type.Void()),
    }),
});

const altScreenPrototypeRuntime = {
    parse(value: unknown): AltScreenPrototype | null {
        if (!Value.Check(altScreenPrototypeSchema, value)) return null;

        return value;
    },
};

const liveAltScreenRuntime = {
    parse(value: unknown): LiveAltScreen | null {
        if (!Value.Check(liveAltScreenSchema, value)) return null;

        return value;
    },
};

export function isMultiplexerEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
    const term = env.TERM?.toLowerCase() ?? "";
    return (
        env.TMUX !== undefined ||
        env.ZELLIJ !== undefined ||
        env.STY !== undefined ||
        term.startsWith("tmux") ||
        term.startsWith("screen")
    );
}

function isLiveFullscreenMouseActive(tui: LiveAltScreen | null): tui is LiveAltScreen {
    if (tui === null) return false;

    return tui.mode === "fullscreen" && tui.altScreenActive && tui.mouseEnabled && !tui.stopped;
}

export function installMultiplexerAllMotionMousePatch(
    ctx: MultiplexerAllMotionMouseContext,
    config: MultiplexerAllMotionMouseConfig,
    target: AltScreenPrototype | null = altScreenPrototypeRuntime.parse(TuiAltScreen.prototype),
    env: NodeJS.ProcessEnv = process.env,
): MultiplexerAllMotionMouseHandle {
    if (target === null) {
        warnPiInternalPatchUnavailable("pi-ui-tweaks", "multiplexer all-motion mouse");

        return { update(): void {}, dispose(): void {} };
    }

    let liveTui: LiveAltScreen | null = null;
    let upgradedLiveTerminal = false;
    let disposed = false;

    if (ctx.hasUI) {
        ctx.ui.setWidget(WIDGET_KEY, (instance) => {
            liveTui = liveAltScreenRuntime.parse(instance);

            return { render: () => [], invalidate: () => {} };
        });
        ctx.ui.setWidget(WIDGET_KEY, undefined);
    }

    const prototypePatch = installKeyedLinkedMethodPatch(
        target,
        "beforeTerminalStart",
        MULTIPLEXER_ALL_MOTION_MOUSE_PATCH,
        config,
        (predecessor, current) =>
            function beforeTerminalStartWithAllMotionMouse(this: PatchableAltScreen): void {
                const terminal = this.terminal;
                if (!current().fullscreenMultiplexerAllMotionMouse || terminal === undefined) {
                    predecessor.call(this);
                    return;
                }

                const writePatch = installLinkedMethodPatch(
                    terminal,
                    "write",
                    (previousWrite) =>
                        function writeUpgradedMouseMode(
                            this: PatchableTerminal,
                            data: string,
                        ): void {
                            if (data.includes(ENABLE_BUTTON_MOTION_MOUSE)) {
                                previousWrite.call(
                                    this,
                                    data.replaceAll(
                                        ENABLE_BUTTON_MOTION_MOUSE,
                                        ENABLE_ALL_MOTION_MOUSE,
                                    ),
                                );

                                return;
                            }

                            previousWrite.call(this, data);
                        },
                );

                try {
                    predecessor.call(this);
                } finally {
                    writePatch.dispose();
                }
            },
    );

    const syncLiveTerminal = (enabled: boolean): void => {
        if (!isLiveFullscreenMouseActive(liveTui)) return;

        if (enabled) {
            if (!upgradedLiveTerminal && isMultiplexerEnvironment(env)) {
                liveTui.terminal.write(ENABLE_ANY_EVENT_MOUSE);
                upgradedLiveTerminal = true;
            }

            return;
        }

        if (upgradedLiveTerminal) {
            // DEC mouse-tracking modes 1000/1002/1003 are mutually exclusive in terminals,
            // so resetting ?1003l requires re-enabling button-motion tracking.
            liveTui.terminal.write(REVERT_TO_BUTTON_MOTION_MOUSE);
            upgradedLiveTerminal = false;
        }
    };

    syncLiveTerminal(config.fullscreenMultiplexerAllMotionMouse);

    return {
        update(nextConfig: MultiplexerAllMotionMouseConfig): void {
            if (disposed) return;

            prototypePatch.update(nextConfig);
            syncLiveTerminal(nextConfig.fullscreenMultiplexerAllMotionMouse);
        },
        dispose(): void {
            if (disposed) return;

            disposed = true;
            prototypePatch.dispose();
            liveTui = null;
            upgradedLiveTerminal = false;
        },
    };
}
