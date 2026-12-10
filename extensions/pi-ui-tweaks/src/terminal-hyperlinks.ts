import { execFile } from "node:child_process";

import {
    getCapabilities,
    resetCapabilitiesCache,
    type Component,
    type TUI,
} from "@earendil-works/pi-tui";

type TerminalHyperlinkContext = {
    readonly hasUI: boolean;

    readonly ui: {
        setWidget(key: string, content: ((tui: TUI) => Component) | undefined): void;
    };
};

const WIDGET_KEY = "pi-ui-tweaks-terminal-hyperlinks";

function hasHyperlinkOverride(): boolean {
    const value = process.env.PI_HYPERLINKS;
    return value === "0" || value === "1";
}

function probeTmuxHyperlinks(callback: (hyperlinks: boolean) => void): void {
    execFile(
        "tmux",
        ["display-message", "-p", "#{client_termfeatures}"],
        { encoding: "utf8", timeout: 250 },
        (error, stdout) => {
            if (error) {
                callback(false);
                return;
            }

            callback(
                stdout
                    .split(",")
                    .map((feature) => feature.trim())
                    .includes("hyperlinks"),
            );
        },
    );
}

export function installTerminalHyperlinkRefresh(ctx: TerminalHyperlinkContext, enabled: boolean) {
    let tui: TUI | undefined;
    let interval: NodeJS.Timeout | undefined;
    let generation = 0;
    let probing = false;

    function refreshCapabilities(): void {
        const previous = getCapabilities().hyperlinks;
        resetCapabilitiesCache();

        if (getCapabilities().hyperlinks !== previous) {
            tui?.invalidate();
            tui?.requestRender();
        }
    }

    function poll(): void {
        if (hasHyperlinkOverride()) {
            refreshCapabilities();
            return;
        }

        if (probing) return;

        const pollGeneration = generation;
        probing = true;
        probeTmuxHyperlinks((hyperlinks) => {
            probing = false;

            if (pollGeneration !== generation) return;
            if (hyperlinks === getCapabilities().hyperlinks) return;

            refreshCapabilities();
        });
    }

    function stop(): void {
        generation += 1;

        if (interval) clearInterval(interval);
        interval = undefined;
    }

    function update(nextEnabled: boolean): void {
        if (
            !nextEnabled ||
            !ctx.hasUI ||
            ((process.env.TMUX === undefined || process.env.TMUX.length === 0) &&
                process.env.TERM?.startsWith("tmux") !== true)
        ) {
            stop();
            return;
        }

        if (!tui) {
            ctx.ui.setWidget(WIDGET_KEY, (instance) => {
                tui = instance;

                return { render: () => [], invalidate: () => {} };
            });
            ctx.ui.setWidget(WIDGET_KEY, undefined);
        }

        if (interval) return;

        interval = setInterval(poll, 1000);
        interval.unref();
    }

    update(enabled);

    return {
        update,
        dispose(): void {
            stop();
            tui = undefined;
        },
    };
}
