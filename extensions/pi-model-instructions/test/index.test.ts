import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { registerModelInstructions, type ModelInstructionsHost } from "../src/index.ts";
import {
    matchGlob,
    resetModelOverlayCache,
    resolveModelsManifestPath,
    resolveOverlaysForModel,
    type ModelOverlay,
} from "../src/models.ts";

const tempDirs: string[] = [];

afterEach(() => {
    resetModelOverlayCache();

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("model overlay matching", () => {
    const overlays: readonly ModelOverlay[] = [
        {
            name: "openai",
            match: ["openai/*", "gpt-*", "*codex*"],
            content: "## OpenAI rules\n\n- Stay out of /tmp.",
        },
        {
            name: "deepseek",
            match: ["deepseek/*", "*deepseek*"],
            content: "## DeepSeek rules\n\n- Read-only means zero edits.",
        },
    ];

    it("matches model ids and provider-qualified ids case-insensitively", () => {
        expect(matchGlob("gpt-*", "GPT-6.1-sol")).toBe(true);
        expect(matchGlob("o3", "sonnet-4-3")).toBe(false);

        expect(resolveOverlaysForModel(overlays, { provider: "openai", id: "gpt-6.1-sol" })).toBe(
            "## OpenAI rules\n\n- Stay out of /tmp.",
        );

        expect(
            resolveOverlaysForModel(overlays, {
                provider: "openrouter",
                id: "deepseek-v4.1-flash",
            }),
        ).toBe("## DeepSeek rules\n\n- Read-only means zero edits.");

        expect(
            resolveOverlaysForModel(overlays, { provider: "anthropic", id: "claude-opus-5-5" }),
        ).toBeUndefined();
    });

    it("ignores relative or blank XDG_DATA_HOME values and uses absolute overrides", () => {
        const expectedSuffix = path.join(
            ".local",
            "share",
            "skills",
            "instructions",
            "models.json",
        );

        for (const env of [{}, { XDG_DATA_HOME: "" }, { XDG_DATA_HOME: "relative/data dir" }]) {
            const resolved = resolveModelsManifestPath(env);
            expect(path.isAbsolute(resolved)).toBe(true);
            expect(resolved.endsWith(expectedSuffix)).toBe(true);
        }

        const absoluteOverride = path.resolve("/tmp", "custom-xdg-data");
        expect(resolveModelsManifestPath({ XDG_DATA_HOME: absoluteOverride })).toBe(
            path.join(absoluteOverride, "skills", "instructions", "models.json"),
        );
    });
});

describe("pi-model-instructions extension", () => {
    it("injects and clears model_instructions section based on active model", () => {
        const tempRoot = mkdtempSync(path.join(tmpdir(), "pi-model-instructions-"));
        tempDirs.push(tempRoot);

        const manifestDir = path.join(tempRoot, "skills", "instructions");
        mkdirSync(manifestDir, { recursive: true });
        writeFileSync(
            path.join(manifestDir, "models.json"),
            JSON.stringify({
                version: 1,
                models: [
                    {
                        name: "openai",
                        match: ["gpt-*"],
                        content: "## Guardrails\n\n- Stay out of /tmp.",
                    },
                ],
            }),
        );

        const previousXdg = process.env.XDG_DATA_HOME;
        process.env.XDG_DATA_HOME = tempRoot;

        try {
            let capturedHandler: Parameters<ModelInstructionsHost["on"]>[1] | undefined;

            const fakePi: ModelInstructionsHost = {
                on(_eventName, fn) {
                    capturedHandler = fn;
                },
            };

            registerModelInstructions(fakePi);
            expect(capturedHandler).toBeDefined();

            if (capturedHandler === undefined) {
                return;
            }

            const sections: Record<string, string> = {};
            capturedHandler(
                { systemPromptOptions: { sections } },
                { model: { provider: "openai", id: "gpt-6.1-sol" } },
            );

            expect(sections.model_instructions).toBe("## Guardrails\n\n- Stay out of /tmp.");

            capturedHandler(
                { systemPromptOptions: { sections } },
                { model: { provider: "anthropic", id: "claude-opus-5-5" } },
            );

            expect(sections.model_instructions).toBeUndefined();
        } finally {
            if (previousXdg === undefined) {
                delete process.env.XDG_DATA_HOME;
            } else {
                process.env.XDG_DATA_HOME = previousXdg;
            }
        }
    });
});
