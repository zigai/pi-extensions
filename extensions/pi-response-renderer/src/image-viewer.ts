import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
const geometry =
    "#{client_width}x#{client_height}:#{client_cell_width}x#{client_cell_height} #{window_width} #{window_height}";

async function openGallery(
    pane: string,
    paths: readonly string[],
    index: number,
    signal: AbortSignal,
): Promise<void> {
    const target = paths[index];
    if (!target) return;

    const { stdout } = await run("tmux", ["display-message", "-t", pane, "-p", geometry], {
        signal,
    });
    const [client, cols, rows] = stdout.trim().split(/\s+/u);
    const width = Number(cols);
    const height = Number(rows);
    if (
        !client ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0
    )
        throw new Error("Missing tmux geometry");

    const fit = await run("kiv", ["--fit-size", client, target], { signal });
    const [w, h] = fit.stdout.trim().split(/\s+/u);
    const x = Math.min(width, Number(w));
    const y = Math.min(height, Number(h));
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x <= 0 || y <= 0)
        throw new Error("Invalid Kiv size");

    await run(
        "tmux",
        [
            "new-pane",
            "-t",
            pane,
            "-O",
            "-C",
            "-K",
            "-A",
            "-B",
            "none",
            "-x",
            String(x),
            "-y",
            String(y),
            "-X",
            String(Math.floor((width - x) / 2)),
            "-Y",
            String(Math.floor((height - y) / 2)),
            "--",
            "kiv",
            "--no-gallery",
            "--index",
            String(index),
            ...paths,
        ],
        { signal },
    );
}

export function registerImageViewer(pi: ExtensionAPI) {
    const pane = process.env.TMUX_PANE;
    if (
        process.env.TMUX === undefined ||
        process.env.TMUX === "" ||
        pane === undefined ||
        pane === ""
    )
        return undefined;

    let pending: AbortController | undefined;
    let report: (() => void) | undefined;

    pi.on("session_start", (_event, ctx) => {
        if (!ctx.hasUI) return;

        const ui = ctx.ui;

        report = () =>
            ui.notify("Could not open image. Check Kiv and tmux new-pane support.", "error");
    });

    pi.on("session_shutdown", () => {
        pending?.abort();
        pending = undefined;
        report = undefined;
    });

    return (paths: readonly string[], index: number) => {
        if (pending || !report) return;

        const controller = new AbortController();
        pending = controller;
        void openGallery(pane, paths, index, controller.signal)
            .catch(() => {
                if (!controller.signal.aborted) report?.();
            })
            .finally(() => {
                if (pending === controller) pending = undefined;
            });
    };
}
