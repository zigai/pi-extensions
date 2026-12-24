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
const OVERRIDE_POLL_INTERVAL_MS = 1_000;
const TMUX_POLL_INTERVAL_MS = 15_000;
const TMUX_ERROR_BACKOFF_MS = 60_000;

function hasHyperlinkOverride(): boolean {
    const value = process.env.PI_HYPERLINKS;
    return value === "0" || value === "1";
}

function probeTmuxHyperlinks(
    callback: (result: { ok: boolean; hyperlinks: boolean }) => void,
): void {
    execFile(
        "tmux",
        ["display-message", "-p", "#{client_termfeatures}"],
        { encoding: "utf8", timeout: 250 },
        (error, stdout) => {
            if (error) {
                callback({ ok: false, hyperlinks: false });
                return;
            }

            callback({
                ok: true,
                hyperlinks: stdout
                    .split(",")
                    .map((feature) => feature.trim())
                    .includes("hyperlinks"),
            });
        },
    );
}

export function installTerminalHyperlinkRefresh(ctx: TerminalHyperlinkContext, enabled: boolean) {
    let tui: TUI | undefined;
    let timer: NodeJS.Timeout | undefined;
    let generation = 0;
    let probing = false;
    let active = false;
    let lastOverride = process.env.PI_HYPERLINKS;

    function refreshCapabilities(): void {
        const previous = getCapabilities().hyperlinks;
        resetCapabilitiesCache();

        if (getCapabilities().hyperlinks !== previous) {
            tui?.invalidate();
            tui?.requestRender();
        }
    }

    function scheduleNext(delayMs: number, run: () => void): void {
        if (!active) return;

        if (timer) clearTimeout(timer);
        timer = setTimeout(run, delayMs);
        timer.unref();
    }

    function poll(): void {
        if (!active) return;

        if (hasHyperlinkOverride()) {
            const currentOverride = process.env.PI_HYPERLINKS;
            if (currentOverride !== lastOverride) {
                lastOverride = currentOverride;
                refreshCapabilities();
            }

            scheduleNext(OVERRIDE_POLL_INTERVAL_MS, poll);

            return;
        }

        lastOverride = undefined;

        if (probing) {
            scheduleNext(TMUX_POLL_INTERVAL_MS, poll);
            return;
        }

        const pollGeneration = generation;
        probing = true;
        probeTmuxHyperlinks(({ ok, hyperlinks }) => {
            probing = false;

            if (pollGeneration !== generation || !active) return;

            if (hyperlinks !== getCapabilities().hyperlinks) {
                refreshCapabilities();
            }

            let nextDelayMs = TMUX_POLL_INTERVAL_MS;
            if (!ok) nextDelayMs = TMUX_ERROR_BACKOFF_MS;
            scheduleNext(nextDelayMs, poll);
        });
    }

    function onResize(): void {
        if (!active || hasHyperlinkOverride()) return;

        poll();
    }

    function stop(): void {
        active = false;
        generation += 1;

        if (timer) clearTimeout(timer);
        timer = undefined;
        process.off("SIGWINCH", onResize);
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

        if (active) return;

        active = true;
        lastOverride = process.env.PI_HYPERLINKS;
        process.on("SIGWINCH", onResize);

        if (hasHyperlinkOverride()) {
            scheduleNext(OVERRIDE_POLL_INTERVAL_MS, poll);
        } else {
            scheduleNext(TMUX_POLL_INTERVAL_MS, poll);
        }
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
