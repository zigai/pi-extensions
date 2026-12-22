import type {
    ExtensionContext,
    SessionShutdownEvent,
    SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
    registerExtensionDiagnostics,
    type ExtensionDiagnosticsApi,
} from "@zigai/pi-extension-internals";

import { installInteractiveMenuListsPatch } from "./interactive-menu-lists.ts";
import { installInteractiveMenuSelectorsPatch } from "./interactive-menu-selectors.ts";
import { installMultiplexerAllMotionMousePatch } from "./multiplexer-all-motion-mouse.ts";
import { loadPiMouseSettings } from "./settings.ts";

const TUI_CAPTURE_WIDGET_KEY = "pi-mouse-menu-tui";

type PatchHandle = { dispose(): void };

export type PiMouseContext = Pick<ExtensionContext, "cwd" | "hasUI" | "isProjectTrusted"> & {
    readonly ui: Pick<ExtensionContext["ui"], "notify" | "setWidget"> & {
        readonly theme?: ExtensionContext["ui"]["theme"];
    };
};

export type PiMouseExtensionApi = {
    on(
        event: "session_start",
        handler: (event: SessionStartEvent, ctx: PiMouseContext) => void | Promise<void>,
    ): void;
    on(
        event: "session_shutdown",
        handler: (event: SessionShutdownEvent, ctx: PiMouseContext) => void | Promise<void>,
    ): void;
} & ExtensionDiagnosticsApi;

function disposeAll(handles: readonly PatchHandle[]): void {
    for (const handle of [...handles].reverse()) handle.dispose();
}

function captureTui(ctx: PiMouseContext): () => TUI | undefined {
    let liveTui: TUI | undefined;

    ctx.ui.setWidget(TUI_CAPTURE_WIDGET_KEY, (instance) => {
        liveTui = instance;

        return { render: () => [], invalidate: () => {} };
    });
    ctx.ui.setWidget(TUI_CAPTURE_WIDGET_KEY, undefined);

    return () => liveTui;
}

function installPiMouse(ctx: PiMouseContext): PatchHandle[] {
    const { settings, diagnostics } = loadPiMouseSettings(ctx);
    for (const diagnostic of diagnostics) ctx.ui.notify(diagnostic.message, diagnostic.severity);

    if (!settings.enabled) return [];

    const installed: PatchHandle[] = [];

    try {
        if (settings.multiplexerAllMotionMouse) {
            installed.push(installMultiplexerAllMotionMousePatch(ctx, settings));
        }

        if (settings.interactiveMenus) {
            const menuDeps = { getTui: captureTui(ctx), getTheme: () => ctx.ui.theme };
            installed.push(installInteractiveMenuListsPatch(settings, menuDeps));
            installed.push(installInteractiveMenuSelectorsPatch(settings, menuDeps));
        }
    } catch (cause) {
        disposeAll(installed);
        throw cause;
    }

    return installed;
}

export default function piMouseExtension(pi: PiMouseExtensionApi): void {
    let handles: PatchHandle[] = [];
    const reset = (): void => {
        disposeAll(handles);
        handles = [];
    };

    registerExtensionDiagnostics(pi);

    pi.on("session_start", (_event, ctx) => {
        reset();

        if (ctx.hasUI) handles = installPiMouse(ctx);
    });

    pi.on("session_shutdown", reset);
}
