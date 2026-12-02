import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import {
    collectInlineImagePaths,
    extractImagePaths,
    renderInlineMediaEntry,
    resolveExistingImagePaths,
} from "../src/inline-images.ts";

const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

function assistantMessage(text: string): MessageEndEvent["message"] {
    return {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "test-model",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
    };
}

describe("pi-response-renderer inline images", () => {
    afterEach(() => {
        resetCapabilitiesCache();
    });

    it("extracts bare, backticked, and file:// image paths while skipping code fences", () => {
        const text = [
            "Rendered `shots/a.png` and [b](file:///tmp/b.webp).",
            "```",
            "shots/ignored.png",
            "```",
        ].join("\n");

        expect(extractImagePaths(text)).toEqual(["/tmp/b.webp", "shots/a.png"]);
    });

    it("resolves only existing image files and deduplicates repeated mentions", () => {
        const cacheRoot = join(homedir(), ".cache");
        mkdirSync(cacheRoot, { recursive: true });
        const dir = mkdtempSync(join(cacheRoot, "pi-inline-img-"));
        try {
            const first = join(dir, "proof.png");
            writeFileSync(first, PNG_1X1);

            const found = resolveExistingImagePaths(
                `Look at proof.png, ${first}, and missing.png`,
                dir,
            );
            expect(found).toEqual([first]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("stays silent when terminal lacks image protocol support", () => {
        const cacheRoot = join(homedir(), ".cache");
        mkdirSync(cacheRoot, { recursive: true });
        const dir = mkdtempSync(join(cacheRoot, "pi-inline-img-"));
        try {
            const imgPath = join(dir, "shot.png");
            writeFileSync(imgPath, PNG_1X1);

            const message = assistantMessage(`Saved ${imgPath}`);
            const theme = { fg: (_color: "dim", text: string) => text };

            setCapabilities({ images: null, trueColor: true, hyperlinks: false });
            expect(collectInlineImagePaths(message, dir)).toEqual([]);
            expect(renderInlineMediaEntry({ paths: [imgPath] }, theme)).toBeUndefined();

            setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
            expect(collectInlineImagePaths(message, dir)).toEqual([imgPath]);
            expect(renderInlineMediaEntry({ paths: [imgPath] }, theme)).toBeDefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
