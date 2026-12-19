import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "vitest";
import type { ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { JsonArrayDecoder, JsonObjectDecoder } from "../src/compaction/responses-input.ts";
import type { JsonObject, JsonValue } from "../src/compaction/types.ts";
import { DEFAULT_CODEX_CORE_CONFIG } from "../src/config/config.ts";
import {
    MAX_INPUT_IMAGE_BYTES,
    loadImageContent,
    saveGeneratedImage,
} from "../src/images/file-artifacts.ts";
import { codexPromptImageTargetDimensions } from "../src/images/codex-prompt.ts";
import { imageDimensionsFromBytes } from "../src/images/metadata.ts";
import { createImagegenTool } from "../src/tools/imagegen.ts";
import { createApplyPatchTool } from "../src/tools/apply-patch/tool.ts";
import { createViewImageTool } from "../src/tools/view-image/tool.ts";
import { parseWebRunSources } from "../src/tools/web-run/output.ts";
import { createWebRunTool } from "../src/tools/web-run/tool.ts";
import { imageDetailMarker, rewriteProviderImageDetails } from "../src/images/detail.ts";
import {
    TEST_THEME,
    makeTestRuntime,
    renderComponent,
    makeRenderContext,
    messageEntry,
    testDouble,
} from "./helpers.ts";

test("model-facing Codex tool guidance includes v0.178.0 image transparency", async () => {
    const webDescriptionSource = await readFile("src/tools/web-run/web-run-description.md");
    const imagegenDescriptionSource = await readFile("src/tools/imagegen-description.md");
    assert.equal(
        createHash("sha256").update(webDescriptionSource).digest("hex"),
        "dbdaaf0dfa1fbb164f7f4516be147576baa3b0fa23d37f0921158a09393b0f8a",
    );
    assert.equal(
        createHash("sha256").update(imagegenDescriptionSource).digest("hex"),
        "ee89dd3b9df94cc8b42b14e48714c68d11d4cd66113853b42ccf9cbd7858af61",
    );

    const webRunTool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.match(webRunTool.description, /situations_where_you_must_browse_the_internet/);
    assert.match(webRunTool.description, /Results from `web_run` include internal reference IDs/);
    assert.match(webRunTool.description, /Cite sources in the final response using Markdown links/);
    assert.doesNotMatch(webRunTool.description, /`web\.run`/);
    assert.equal(
        webRunTool.promptGuidelines?.some((guideline) => guideline.includes("cite")),
        false,
    );

    const imagegenTool = createImagegenTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.match(imagegenTool.description, /`imagegen` tool enables image generation/);
    assert.match(imagegenTool.description, /may take a few minutes to finish/);
    assert.doesNotMatch(imagegenTool.description, /code-mode|generatedImage/);
    assert.equal(
        imagegenTool.promptGuidelines?.some((guideline) =>
            guideline.includes("do not render them again"),
        ),
        true,
    );
    assert.ok(imagegenTool.promptGuidelines);
    assert.equal(
        imagegenTool.promptGuidelines.some((guideline) =>
            guideline.includes("do not mention downloads"),
        ),
        false,
    );

    assert.match(
        createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG }).description,
        /^View a local image file from the filesystem when visual inspection is needed\./,
    );
    assert.match(createApplyPatchTool().description, /^The `apply_patch` tool can be used/);
});

test("renders compact invocation summaries for Codex tools", () => {
    const webRunTool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(webRunTool.renderCall);
    const webRunArgs = {
        search_query: [{ q: "official TypeScript documentation handbook" }],
        response_length: "short" as const,
    };
    assert.match(
        renderComponent(
            webRunTool.renderCall(webRunArgs, TEST_THEME, makeRenderContext(webRunArgs)),
        ),
        /Searched the web for "official TypeScript documentation handbook"/,
    );

    const imagegenTool = createImagegenTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(imagegenTool.renderCall);
    const imagegenArgs = {
        prompt: "Make a compact blue robot icon with enough descriptive words to prove the prompt is not truncated early",
        referenced_image_paths: ["input.png"],
    };
    const renderedImagegenCall = renderComponent(
        imagegenTool.renderCall(imagegenArgs, TEST_THEME, makeRenderContext(imagegenArgs)),
    );
    assert.match(renderedImagegenCall, /imagegen "Make a compact blue robot icon/);
    assert.match(renderedImagegenCall, /not truncated early"/);
    assert.doesNotMatch(renderedImagegenCall, /…/);
    assert.match(renderedImagegenCall, /refs=1/);
    const viewImageTool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(viewImageTool.renderCall);
    const viewImageArgs = {
        path: "/tmp/pi-agent/pi-codex-core/imagegen/session/latest.png",
        detail: "high" as const,
    };
    assert.match(
        renderComponent(
            viewImageTool.renderCall(viewImageArgs, TEST_THEME, makeRenderContext(viewImageArgs)),
        ),
        /view_image \/tmp\/pi-agent\/pi-codex-core\/imagegen\/session\/latest\.png • detail=high/,
    );

    const applyPatchTool = createApplyPatchTool();
    assert.ok(applyPatchTool.renderCall);
    const applyPatchArgs = {
        patch: `*** Begin Patch
*** Update File: Scripts/pi-memory-bench.py
@@
-old
+new
*** End Patch`,
    };
    const renderedApplyPatchCall = renderComponent(
        applyPatchTool.renderCall(applyPatchArgs, TEST_THEME, makeRenderContext(applyPatchArgs)),
    );
    assert.match(
        renderedApplyPatchCall.split("\n")[0] ?? "",
        /apply_patch M Scripts\/pi-memory-bench\.py • \+1 -1/,
    );
    assert.match(renderedApplyPatchCall, /Scripts\/pi-memory-bench\.py/);
    assert.match(renderedApplyPatchCall, /- old/);
    assert.match(renderedApplyPatchCall, /\+ new/);
});

test("native patch preview preserves deletion-first ties, move paths, and invalid fallback", () => {
    const tool = createApplyPatchTool();
    assert.ok(tool.renderCall);
    const args = {
        patch: "*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n@@ section\n-a\n-b\n+b\n+a\n \n*** End Patch",
    };
    const rendered = renderComponent(tool.renderCall(args, TEST_THEME, makeRenderContext(args)));
    assert.match(rendered, /old\.txt → new\.txt/);
    assert.match(rendered, /- a *\n {2}b *\n\+ a/);
    assert.match(rendered, /\+1 -1/);
    const invalid = { patch: "*** Begin Patch" };
    assert.equal(
        renderComponent(tool.renderCall(invalid, TEST_THEME, makeRenderContext(invalid))).trim(),
        "apply_patch patch",
    );
});

test("renders apply_patch results with line stats and expanded diffs", () => {
    const applyPatchTool = createApplyPatchTool();
    assert.ok(applyPatchTool.renderResult);
    const args = {
        patch: `*** Begin Patch
*** Update File: Scripts/pi-memory-bench.py
@@
-old
+new
*** End Patch`,
    };
    const result = {
        content: [
            {
                type: "text" as const,
                text: "Success. Updated the following files:\nM Scripts/pi-memory-bench.py\n",
            },
        ],
        details: {
            affectedPaths: { added: [], modified: ["Scripts/pi-memory-bench.py"], deleted: [] },
            changedFileCount: 1,
            lineSummary: {
                files: [
                    {
                        action: "M" as const,
                        path: "Scripts/pi-memory-bench.py",
                        addedLines: 1,
                        removedLines: 1,
                    },
                ],
                addedLines: 1,
                removedLines: 1,
                unknownRemovedFileCount: 0,
            },
            diff: "Scripts/pi-memory-bench.py\n-1 old\n+1 new",
            patch: "--- Scripts/pi-memory-bench.py\n+++ Scripts/pi-memory-bench.py\n@@ -1 +1 @@\n-old\n+new\n",
            firstChangedLine: 1,
        },
    };

    const compact = renderComponent(
        applyPatchTool.renderResult(
            result,
            { expanded: false, isPartial: false },
            TEST_THEME,
            makeRenderContext(args),
        ),
    );
    assert.match(compact, /M Scripts\/pi-memory-bench\.py \+1 -1/);
    assert.match(compact, /Scripts\/pi-memory-bench\.py/);
    assert.match(compact, /-1 old/);
    assert.match(compact, /\+1 new/);

    const expanded = renderComponent(
        applyPatchTool.renderResult(
            result,
            { expanded: true, isPartial: false },
            TEST_THEME,
            makeRenderContext(args, undefined, { expanded: true }),
        ),
    );
    assert.match(expanded, /Success\. Updated the following files:/);
    assert.match(expanded, /Scripts\/pi-memory-bench\.py/);
    assert.match(expanded, /-1 old/);
    assert.match(expanded, /\+1 new/);
});

test("rejects invalid tool arguments before I/O", () => {
    const webRunTool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(webRunTool.prepareArguments);
    assert.throws(
        () => webRunTool.prepareArguments?.({ search_query: [{ q: 42 }] }),
        /Invalid web_run arguments/,
    );
    assert.throws(() => webRunTool.prepareArguments?.({}), /web_run requires at least one/);
    assert.throws(
        () => webRunTool.prepareArguments?.({ response_length: "short" }),
        /at least one non-empty command/,
    );
    assert.throws(
        () =>
            webRunTool.prepareArguments?.({
                search_query: [],
                settings: { search_context_size: "low" },
            }),
        /at least one non-empty command/,
    );

    const imagegenTool = createImagegenTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(imagegenTool.prepareArguments);
    assert.throws(() => imagegenTool.prepareArguments?.({}), /Invalid imagegen arguments/);
    assert.throws(
        () => imagegenTool.prepareArguments?.({ prompt: "draw", referenced_image_paths: [123] }),
        /Invalid imagegen arguments/,
    );
    assert.throws(
        () => imagegenTool.prepareArguments?.({ prompt: "draw", images: ["input.png"] }),
        /Invalid imagegen arguments/,
    );
    assert.throws(
        () => imagegenTool.prepareArguments?.({ prompt: "draw", num_last_images_to_include: 1.5 }),
        /Invalid imagegen arguments/,
    );
    assert.ok(imagegenTool.prepareArguments);
    assert.deepEqual(
        imagegenTool.prepareArguments({
            prompt: "edit",
            referenced_image_paths: ["@input.png", "@@literal-at.png"],
        }),
        {
            prompt: "edit",
            referenced_image_paths: ["input.png", "@literal-at.png"],
        },
    );

    const viewImageTool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    const prepareArguments = viewImageTool.prepareArguments;
    assert.ok(prepareArguments);
    assert.throws(() => prepareArguments({ file_path: 123 }), /Invalid view_image/);
    assert.throws(() => prepareArguments({}), /view_image requires a path/);
    assert.deepEqual(prepareArguments({ path: "@input.png" }), {
        path: "input.png",
    });
    assert.deepEqual(prepareArguments({ image_path: "@@literal-at.png" }), {
        path: "@literal-at.png",
    });
});

test("computes Codex prompt image target dimensions", () => {
    assert.deepEqual(codexPromptImageTargetDimensions(2304, 864), {
        width: 2048,
        height: 768,
    });
    assert.deepEqual(codexPromptImageTargetDimensions(1024, 4096), {
        width: 512,
        height: 2048,
    });
    assert.deepEqual(codexPromptImageTargetDimensions(2048, 2048), {
        width: 1600,
        height: 1600,
    });
});

test("reads image dimensions without full-buffer base64 conversion", () => {
    const bytes = solidPngBytes(2, 3, [1, 2, 3, 255]);
    const originalToString = bytes.toString.bind(bytes);
    Object.defineProperty(bytes, "toString", {
        value(encoding?: BufferEncoding, start?: number, end?: number): string {
            if (encoding === "base64" && start === undefined && end === undefined) {
                throw new Error("full-buffer base64 conversion attempted");
            }

            return originalToString(encoding, start, end);
        },
    });

    assert.deepEqual(imageDimensionsFromBytes(bytes, "image/png"), { width: 2, height: 3 });
});

test("reads bounded VP8X unsigned 24-bit dimensions with their one-pixel bias", () => {
    const bytes = Buffer.alloc(30);
    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(22, 4);
    bytes.write("WEBPVP8X", 8);
    bytes.writeUInt32LE(10, 16);
    bytes.writeUIntLE(0xabcdef, 24, 3);
    bytes.writeUIntLE(0xffffff, 27, 3);
    assert.deepEqual(imageDimensionsFromBytes(bytes, "image/webp"), {
        width: 0xabcdf0,
        height: 0x1000000,
    });
    assert.throws(
        () => imageDimensionsFromBytes(bytes.subarray(0, 29), "image/webp"),
        /Unable to read image dimensions/,
    );
});

test("rejects oversized and mislabeled image files", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-image-load-"));
    try {
        await writeFile(join(root, "fake.png"), "not actually an image");
        await assert.rejects(
            loadImageContent("fake.png", root),
            /Unsupported or invalid image file/,
        );

        await writeFile(
            join(root, "corrupt.png"),
            Buffer.concat([
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
                Buffer.alloc(64),
            ]),
        );
        await assert.rejects(
            loadImageContent("corrupt.png", root),
            /Unsupported or invalid image file/,
        );

        const oversized = Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.alloc(MAX_INPUT_IMAGE_BYTES),
        ]);
        await writeFile(join(root, "oversized.png"), oversized);
        await assert.rejects(loadImageContent("oversized.png", root), /Image is too large/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("loads image references with Pi's leading-at path convention", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-image-at-path-"));
    try {
        const imagePath = join(root, "input.png");
        await writeFile(imagePath, solidPngBytes(1, 1, [1, 2, 3, 255]));

        const relative = await loadImageContent("@input.png", root);
        const absolute = await loadImageContent(`@${imagePath}`, root);
        assert.equal(relative.absolutePath, realpathSync.native(imagePath));
        assert.equal(absolute.absolutePath, realpathSync.native(imagePath));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("rejects image paths outside the workspace and through symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-image-boundary-"));
    const cwd = join(root, "workspace");
    const outside = join(root, "outside.png");
    try {
        await mkdir(cwd, { recursive: true });
        await writeFile(outside, solidPngBytes(1, 1, [1, 2, 3, 255]));
        await symlink(outside, join(cwd, "escape.png"));
        await assert.rejects(loadImageContent(outside, cwd), /outside the workspace/);
        await assert.rejects(loadImageContent("escape.png", cwd), /outside the workspace/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("view_image loads an image outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-view-image-external-"));
    const cwd = join(root, "workspace");
    const imagePath = join(root, "outside.png");
    try {
        await mkdir(cwd, { recursive: true });
        await writeFile(imagePath, solidPngBytes(1, 1, [1, 2, 3, 255]));

        const tool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
        const result = await tool.execute(
            "view-external",
            { path: imagePath },
            undefined,
            undefined,
            makeImageContext(cwd),
        );

        assert.equal(result.details.path, imagePath);
        assert.equal(result.details.absolutePath, realpathSync.native(imagePath));
        assert.ok(result.content.some((item) => isRecord(item) && item.type === "image"));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("view_image returns durable image content with Codex patch budget", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-view-image-"));
    try {
        const imagePath = join(root, "square.png");
        await writeFile(imagePath, solidPngBytes(2048, 2048, [40, 80, 120, 255]));
        const viewImageTool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
        const result = await viewImageTool.execute(
            "view-image-resize",
            { path: "square.png" },
            undefined,
            undefined,
            makeImageContext(root),
        );

        const image = result.content.find((item) => item.type === "image");
        assert.ok(image);
        const dimensions = getImageDimensions(image.data, image.mimeType);
        assert.deepEqual(dimensions, { widthPx: 1600, heightPx: 1600 });
        assert.equal(result.details.detail, "high");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("view_image preserves supported original detail", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-view-original-"));
    try {
        await writeFile(join(root, "wide.png"), solidPngBytes(3000, 100, [1, 2, 3, 255]));
        const tool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
        const result = await tool.execute(
            "view-original",
            { path: "wide.png", detail: "original" },
            undefined,
            undefined,
            makeImageContext(root),
        );
        const image = result.content.find((item) => item.type === "image");
        assert.ok(image);
        assert.deepEqual(getImageDimensions(image.data, image.mimeType), {
            widthPx: 3000,
            heightPx: 100,
        });
        assert.equal(result.details.detail, "original");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("restores durable image detail markers in provider requests", () => {
    const rewritten = rewriteProviderImageDetails({
        input: [
            {
                type: "function_call_output",
                call_id: "call_1",
                output: [
                    {
                        type: "input_text",
                        text: `${imageDetailMarker("original")}\nSaved at /tmp/image.png`,
                    },
                    { type: "input_image", detail: "auto", image_url: "data:image/png;base64,x" },
                ],
            },
        ],
    });

    assert.ok(isRecord(rewritten));
    assert.ok(isUnknownArray(rewritten.input));
    const [output] = rewritten.input;
    assert.ok(isRecord(output));
    assert.deepEqual(output.output, [
        { type: "input_text", text: "Saved at /tmp/image.png" },
        { type: "input_image", detail: "original", image_url: "data:image/png;base64,x" },
    ]);
});

function renderUnpadded(component: { render(width: number): readonly string[] }): string {
    return component
        .render(200)
        .map((line) => line.trimEnd())
        .join("\n");
}

test("native web_run hides successful results until expanded and shows readable blue sources", () => {
    const tool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(tool.renderResult);
    const output = [
        "Docs (https://example.org/docs)",
        "citeturn0view0 Content type: text/html; Total lines: 42",
        "L0: Menu",
        "Unnumbered page content.",
        ...Array.from({ length: 20 }, (_, i) => `L${i + 1}: Full page content ${i + 1}`),
        "Last unnumbered content.",
    ].join("\n");
    const result = {
        content: [{ type: "text" as const, text: output }],
        details: {
            fullOutputPath: "/tmp/private-web-output.txt",
            outputCharacters: output.length,
            sourceCount: 1,
        },
    };
    const compact = tool.renderResult(
        result,
        { expanded: false, isPartial: false },
        TEST_THEME,
        makeRenderContext({}),
    );
    assert.equal(renderUnpadded(compact).trim(), "");
    const expanded = renderUnpadded(
        tool.renderResult(
            result,
            { expanded: true, isPartial: false },
            TEST_THEME,
            makeRenderContext({}),
        ),
    );
    assert.match(expanded, /Docs\nhttps:\/\/example\.org\/docs\nUnnumbered page content\./u);
    assert.match(expanded, /omitted/u);
    assert.doesNotMatch(
        expanded,
        /Content type:|Total lines:|L\d+:|Last unnumbered content|cite/u,
    );
    const themed = testDouble<Theme>({
        fg: (token: string, value: string) => `<${token}>${value}</${token}>`,
        bold: (value: string) => `<bold>${value}</bold>`,
    });
    const styled = renderUnpadded(
        tool.renderResult(
            result,
            { expanded: true, isPartial: false },
            themed,
            makeRenderContext({}),
        ),
    );
    assert.match(styled, /<bold><toolOutput>Docs<\/toolOutput><\/bold>/u);
    assert.match(styled, /<mdLinkUrl>https:\/\/example\.org\/docs<\/mdLinkUrl>/u);
    assert.ok(tool.renderCall);
    assert.match(
        renderUnpadded(
            tool.renderCall(
                { open: [{ ref_id: "https://example.org/docs" }] },
                themed,
                makeRenderContext({}),
            ),
        ),
        /<mdLinkUrl>https:\/\/example\.org\/docs<\/mdLinkUrl>/u,
    );
});

test("native web_run renders separate lifecycle actions and visible errors without details", () => {
    const tool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(tool.renderCall);
    assert.ok(tool.renderResult);
    const args = {
        search_query: [{ q: "first query" }, { q: "second query" }, { q: "third query" }],
        open: [{ ref_id: "https://example.org/docs", lineno: 40 }],
        find: [{ ref_id: "turn0view0", pattern: "render result" }],
        response_length: "short" as const,
    };
    assert.equal(
        renderUnpadded(tool.renderCall(args, TEST_THEME, makeRenderContext(args))),
        [
            'Searched the web for "first query"',
            'Searched the web for "second query"',
            'Searched the web for "third query"',
            "Opened https://example.org/docs",
            'Searched for "render result" in an earlier page',
        ].join("\n"),
    );
    assert.equal(
        renderUnpadded(
            tool.renderCall({ open: [{ ref_id: "https://example.org" }] }, TEST_THEME, {
                ...makeRenderContext(args),
                executionStarted: true,
                isPartial: true,
            }),
        ),
        "Opening https://example.org",
    );
    assert.equal(
        renderUnpadded(
            tool.renderCall({}, TEST_THEME, {
                ...makeRenderContext({}),
                executionStarted: false,
                argsComplete: false,
                isPartial: true,
            }),
        ),
        "Browse the web",
    );
    const error = testDouble<Parameters<typeof tool.renderResult>[0]>({
        content: [{ type: "text", text: "Web request failed" }],
    });
    assert.equal(
        renderUnpadded(
            tool.renderResult(error, { expanded: false, isPartial: false }, TEST_THEME, {
                ...makeRenderContext(args),
                isError: true,
            }),
        ),
        "Web request failed",
    );
    assert.equal(
        renderUnpadded(
            tool.renderResult(error, { expanded: true, isPartial: false }, TEST_THEME, {
                ...makeRenderContext(args),
                isError: true,
            }),
        ),
        "Web request failed",
    );
});

test("renders viewed image fallback when inline images are hidden", () => {
    const viewImageTool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(viewImageTool.renderResult);
    const args = { path: "image.png" };
    const result = {
        content: [
            {
                type: "image" as const,
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
                mimeType: "image/png",
            },
        ],
        details: {
            path: "image.png",
            absolutePath: "/tmp/image.png",
            described: false,
            mimeType: "image/png",
        },
    };

    const rendered = renderComponent(
        viewImageTool.renderResult(
            result,
            { expanded: false, isPartial: false },
            TEST_THEME,
            makeRenderContext(args, { preview: null }, { showImages: false }),
        ),
    );

    assert.doesNotMatch(rendered, /Viewing image\.png/);
    assert.match(rendered, /\[Image: image\.png \[image\/png\] 1x1\]/);
});

test("renders non-inline view_image results without loading a preview file", () => {
    const viewImageTool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(viewImageTool.renderResult);
    const args = { path: "image.png" };
    const result = {
        content: [],
        details: {
            path: "image.png",
            absolutePath: "/tmp/image.png",
            described: true,
            mimeType: "image/png",
        },
    };

    const state = {};

    const rendered = renderComponent(
        viewImageTool.renderResult(
            result,
            { expanded: false, isPartial: false },
            TEST_THEME,
            makeRenderContext(args, state),
        ),
    );

    assert.equal(rendered.trimEnd(), "Image saved at image.png");
    assert.deepEqual(state, {});
});

test("renders viewed inline images when terminal images are available", () => {
    const viewImageTool = createViewImageTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        capabilities: {
            getCapabilities: () => ({ images: "kitty", trueColor: true, hyperlinks: true }),
        },
        imageComponentFactory: () => ({
            invalidate() {},
            render: () => ["\u001B_Gfake-inline-image"],
        }),
    });
    assert.ok(viewImageTool.renderResult);
    const args = { path: "image.png" };
    const result = {
        content: [
            {
                type: "image" as const,
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
                mimeType: "image/png",
            },
        ],
        details: {
            path: "image.png",
            absolutePath: "/tmp/image.png",
            described: false,
            mimeType: "image/png",
        },
    };

    const rendered = renderComponent(
        viewImageTool.renderResult(
            result,
            { expanded: false, isPartial: false },
            TEST_THEME,
            makeRenderContext(args, { preview: null }),
        ),
    );

    assert.ok(rendered.includes("\u001B_G"));
});

test("formats web_run output without Codex citation markers", () => {
    const rawOutput = [
        "Claude and Codex now available - GitHub Changelog (https://github.blog/example)",
        'citeturn1view1 [wordlim: 200] Content type: text/html; Source: open({"ref_id":"turn0search2"}); Total lines: 232',
        "L0: cite0† Skip to content ",
        "L39: Claude by Anthropic and OpenAI Codex are now available as coding agents for Copilot Business and Copilot Pro customers.",
        "L41: You can run Claude, Codex, and Copilot directly inside github.com, GitHub Mobile, and VS Code.",
    ].join("\n");

    const sources = parseWebRunSources(rawOutput);
    assert.deepEqual(sources, [
        {
            title: "Claude and Codex now available - GitHub Changelog",
            url: "https://github.blog/example",
            paragraphs: [
                "Claude by Anthropic and OpenAI Codex are now available as coding agents for Copilot Business and Copilot Pro customers. You can run Claude, Codex, and Copilot directly inside github.com, GitHub Mobile, and VS Code.",
            ],
            omitted: false,
        },
    ]);
});

test("web_run parses ordinary Markdown snippets, page lines, and restored compact entries without losing sources", () => {
    const raw = [
        "Getting Started (https://example.org/start)",
        "citeturn0search0 [wordlim: 200] Crawled: today; A quick introduction for new users.",
        "",
        "# Getting Started",
        "",
        "Install the package and follow the examples.--------------------------------------------------------------------------------",
        "Handbook (https://example.org/handbook)",
        "【turn0search1】 [wordlim: 200] Published: 6 months ago; Crawled: today; Learn the core features through practical examples.",
        "",
        "A second readable paragraph with useful context.",
        "+--------------------------------------------------------------------------------+",
        "API Reference (https://example.org/api)",
        'citeturn1view0 [wordlim: 200] Content type: text/html; Source: open({"ref_id":"turn0search0"}); Total lines: 306',
        "L0: Skip to content",
        "L198: # API References",
        "L199: ## `codeToHast`",
        "",
        "4. CLI Guide",
        "   URL: https://example.org/cli",
        "   Key lines:",
        "   L10: Run the command with the desired options.",
        "",
        "5. Configuration",
        "   URL: https://example.org/config",
        "6. Examples (https://example.org/examples)",
        "Short example description.",
        "[Seventh source](https://example.org/seven)",
        "The last source must not be lost to a six-source limit.",
    ].join("\n");
    const sources = parseWebRunSources(raw);
    assert.deepEqual(sources, [
        {
            title: "Getting Started",
            url: "https://example.org/start",
            paragraphs: [
                "A quick introduction for new users.",
                "Install the package and follow the examples.",
            ],
            omitted: false,
        },
        {
            title: "Handbook",
            url: "https://example.org/handbook",
            paragraphs: [
                "Learn the core features through practical examples.",
                "A second readable paragraph with useful context.",
            ],
            omitted: false,
        },
        {
            title: "API Reference",
            url: "https://example.org/api",
            paragraphs: ["API References `codeToHast`"],
            omitted: false,
        },
        {
            title: "CLI Guide",
            url: "https://example.org/cli",
            paragraphs: ["Run the command with the desired options."],
            omitted: false,
        },
        {
            title: "Configuration",
            url: "https://example.org/config",
            paragraphs: [],
            omitted: false,
        },
        {
            title: "Examples",
            url: "https://example.org/examples",
            paragraphs: ["Short example description."],
            omitted: false,
        },
        {
            title: "Seventh source",
            url: "https://example.org/seven",
            paragraphs: ["The last source must not be lost to a six-source limit."],
            omitted: false,
        },
    ]);
    assert.equal(sources.length, 7);
});

test("web_run removes repeated source paragraphs and navigation without claiming truncation", () => {
    const paragraph = "Custom tools can provide call and result rendering functions.";
    const raw = [
        "Guide (https://example.org/guide)",
        "# Navigation",
        "* Home",
        "",
        paragraph,
        "",
        "Find: rendering",
        paragraph,
        "",
        "Other guide (https://example.org/other)",
        paragraph,
    ].join("\n");
    assert.deepEqual(parseWebRunSources(raw), [
        {
            title: "Guide",
            url: "https://example.org/guide",
            paragraphs: [paragraph],
            omitted: false,
        },
        {
            title: "Other guide",
            url: "https://example.org/other",
            paragraphs: [paragraph],
            omitted: false,
        },
    ]);
});

test("saves web_run raw output outside workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-"));
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ output: "1. Pi\n   URL: https://pi.dev/" }), {
            status: 200,
        });
    });

    try {
        await mkdir(cwd, { recursive: true });
        const webRunTool = createWebRunTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
            agentDir,
        });
        const result = await webRunTool.execute(
            "call/1",
            { search_query: [{ q: "Pi docs" }], response_length: "short" },
            undefined,
            undefined,
            makeWebRunContext(cwd),
        );
        const rawOutputPath = join(agentDir, "pi-codex-core", "web-run", "session_1", "call_1.txt");
        assert.ok(isRecord(requestBody));
        assert.deepEqual(requestBody.commands, {
            search_query: [{ q: "Pi docs" }],
            response_length: "short",
        });
        assert.equal(requestBody.response_length, undefined);
        assert.equal(requestBody.id, "session/1");
        assert.equal(requestBody.max_output_tokens, 10_000);
        assert.deepEqual(requestBody.settings, {
            allowed_callers: ["direct"],
            external_web_access: true,
        });
        assert.equal(result.details.fullOutputPath, rawOutputPath);
        assert.deepEqual(result.content, [
            { type: "text", text: "1. Pi\n   URL: https://pi.dev/" },
        ]);
        assert.equal(
            (await readFile(rawOutputPath)).toString("utf8"),
            "1. Pi\n   URL: https://pi.dev/",
        );
        await assert.rejects(readFile(join(cwd, ".pi", "codex-core-web-run", "call_1.txt")), {
            code: "ENOENT",
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("web_run names pages from earlier calls by their URL", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-web-pages-"));

    const outputs = [
        [
            "Guide (https://example.org/guide)",
            '\u{e200}cite\u{e202}turn0view0\u{e201} [wordlim: 200] Source: open({"ref_id":"https://example.org/guide","lineno":null}); Total lines: 2',
            "L0: See 【turn9view9】 for details.",
            "--------------------------------------------------------------------------------",
            "Internal Error ()",
            '\u{e200}cite\u{e202}turn0view1\u{e201} [wordlim: 200] Source: open({"ref_id":"https://example.org/gone","lineno":null}); ',
            "Failed to fetch https://example.org/gone: (404) Not Found",
        ].join("\n"),
        "Search results (https://example.org/search)\n【turn1search0】 [wordlim: 200] Crawled: today;",
    ];

    let call = 0;
    const runtime = makeTestRuntime(async () => {
        const output = outputs[call] ?? "";
        call += 1;
        return new Response(JSON.stringify({ output }), { status: 200 });
    });

    try {
        const tool = createWebRunTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
            agentDir: join(root, "agent"),
        });
        assert.ok(tool.renderCall);
        const ctx = makeWebRunContext(join(root, "workspace"));
        await tool.execute(
            "call/1",
            { open: [{ ref_id: "https://example.org/guide" }] },
            undefined,
            undefined,
            ctx,
        );
        await tool.execute("call/2", { search_query: [{ q: "guide" }] }, undefined, undefined, ctx);

        const args = {
            find: [
                { ref_id: "turn0view0", pattern: "install" },
                { ref_id: "turn9view9", pattern: "unknown" },
            ],
            open: [{ ref_id: "turn1search0" }, { ref_id: "turn5search2" }],
            click: [{ ref_id: "turn0view1", id: 3 }],
            screenshot: [{ ref_id: "turn0view0", pageno: 2 }],
        };
        assert.equal(
            renderUnpadded(
                tool.renderCall(args, TEST_THEME, { ...makeRenderContext(args), isPartial: true }),
            ),
            [
                "Opening https://example.org/search",
                "Opening an earlier search result",
                "Following link 3 on https://example.org/gone",
                'Searching for "install" in https://example.org/guide',
                'Searching for "unknown" in an earlier page',
                "Capturing page 2 of https://example.org/guide",
            ].join("\n"),
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("web_run advertises literature queries only for capable search models", () => {
    const tool = createWebRunTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        modelId: "gpt-6.3-astra",
    });
    assert.ok(isRecord(tool.parameters.properties));
    assert.ok(Object.hasOwn(tool.parameters.properties, "literature_search_query"));
    assert.equal(Object.hasOwn(tool.parameters.properties, "finance"), false);
    const query = { literature_search_query: [{ q: "groundwater" }] };
    assert.deepEqual(tool.prepareArguments?.(query), query);
    assert.ok(tool.renderCall);
    assert.equal(
        renderUnpadded(tool.renderCall(query, TEST_THEME, makeRenderContext(query))),
        'Searched papers for "groundwater"',
    );
    const basic = createWebRunTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        modelId: "gpt-5.5",
    });
    assert.ok(isRecord(basic.parameters.properties));
    assert.equal(Object.hasOwn(basic.parameters.properties, "literature_search_query"), false);
    assert.throws(() => basic.prepareArguments?.(query), /unavailable/);
});

test("web_run maps standalone search modes at the request boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-web-modes-"));
    try {
        for (const [mode, expected] of [
            ["cached", false],
            ["indexed", "indexed"],
            ["live", true],
        ] as const) {
            let requestBody: unknown;
            const runtime = makeTestRuntime(async (_input, init) => {
                requestBody = JSON.parse(String(init?.body));
                return new Response(JSON.stringify({ output: "done" }), { status: 200 });
            });
            const webRunTool = createWebRunTool({
                getConfig: () => ({
                    ...DEFAULT_CODEX_CORE_CONFIG,
                    tools: { ...DEFAULT_CODEX_CORE_CONFIG.tools, webSearchMode: mode },
                }),
                runtime,
                agentDir: join(root, mode),
            });

            await webRunTool.execute(
                `call/${mode}`,
                { search_query: [{ q: "Pi docs" }] },
                undefined,
                undefined,
                makeWebRunContext(root),
            );

            assert.ok(isRecord(requestBody));
            assert.ok(isRecord(requestBody.settings));
            assert.equal(requestBody.settings.external_web_access, expected);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("web_run sends Codex-compatible recent visible history", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-web-history-"));
    let requestBody: unknown;
    const runtime = makeTestRuntime(async (_input, init) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ output: "done" }), { status: 200 });
    });
    const ctx = makeWebRunContextWithBranch(root, [
        messageEntry("system", null, { role: "system", content: "do not include" }),
        messageEntry("old-user", "system", { role: "user", content: "old user" }),
        messageEntry("old-assistant", "old-user", {
            role: "assistant",
            content: [{ type: "text", text: "old assistant" }],
        }),
        messageEntry("previous-user", "old-assistant", {
            role: "user",
            content: [{ type: "text", text: "previous user" }],
        }),
        messageEntry("previous-assistant", "previous-user", {
            role: "assistant",
            content: [{ type: "text", text: "previous assistant" }],
        }),
        messageEntry("developer", "previous-assistant", {
            role: "developer",
            content: "do not include",
        }),
        messageEntry("current-user", "developer", { role: "user", content: "current user" }),
        messageEntry("current-commentary", "current-user", {
            role: "assistant",
            content: [{ type: "text", text: "do not include after latest user" }],
        }),
    ]);

    try {
        const webRunTool = createWebRunTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
            agentDir: join(root, "agent"),
        });
        await webRunTool.execute(
            "call/1",
            { search_query: [{ q: "Pi docs" }] },
            undefined,
            undefined,
            ctx,
        );

        assert.ok(isRecord(requestBody));
        assert.deepEqual(requestBody.input, [
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "previous user" }],
            },
            {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "previous assistant" }],
            },
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "current user" }],
            },
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("web_run rejects invalid unsigned command fields", () => {
    const webRunTool = createWebRunTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(webRunTool.prepareArguments);
    assert.throws(
        () => webRunTool.prepareArguments?.({ screenshot: [{ ref_id: "turn0view0", pageno: -1 }] }),
        /Invalid web_run arguments/,
    );
    assert.throws(
        () => webRunTool.prepareArguments?.({ click: [{ ref_id: "turn0view0", id: 1.5 }] }),
        /Invalid web_run arguments/,
    );
});

test.each([
    { transparency: true, background: "transparent", edit: false },
    { transparency: false, background: "opaque", edit: false },
    { transparency: undefined, background: "auto", edit: false },
    { transparency: true, background: "transparent", edit: true },
    { transparency: false, background: "opaque", edit: true },
    { transparency: undefined, background: "auto", edit: true },
])(
    "imagegen transparent_background=$transparency edit=$edit maps request background",
    async ({ transparency, background, edit }) => {
        const root = await mkdtemp(join(tmpdir(), "pi-codex-core-transparent-"));
        try {
            const png = solidPngBytes(1, 1, [20, 40, 60, 0]);
            await writeFile(join(root, "input.png"), png);
            let requestBody: unknown;
            let requestUrl = "";
            const tool = createImagegenTool({
                getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
                runtime: makeTestRuntime(async (input, init) => {
                    requestUrl = String(input);
                    requestBody = JSON.parse(String(init?.body));
                    return new Response(
                        JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
                    );
                }),
                async saveImage() {
                    return {
                        path: join(root, "output.png"),
                        absolutePath: join(root, "output.png"),
                        latestPath: join(root, "latest.png"),
                        latestAbsolutePath: join(root, "latest.png"),
                    };
                },
            });
            let args: JsonObject = { prompt: "Draw a robot" };
            if (transparency !== undefined)
                args = { ...args, transparent_background: transparency };

            if (edit) args = { ...args, referenced_image_paths: ["input.png"] };
            assert.ok(tool.prepareArguments);
            const params = tool.prepareArguments(args);
            assert.equal(params.transparent_background, transparency);

            const result = await tool.execute(
                "transparent",
                params,
                undefined,
                undefined,
                makeWebRunContext(root),
            );

            assert.ok(isRecord(requestBody));
            assert.equal(requestBody.background, background);
            assert.equal(result.details.generatedCount, 1);
            assert.equal(result.content[0]?.type, "image");

            if (edit) assert.match(requestUrl, /\/images\/edits$/);
            else assert.match(requestUrl, /\/images\/generations$/);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);

test.each(["true", 1, null])("imagegen transparent_background rejects non-boolean %j", (value) => {
    const tool = createImagegenTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });
    assert.ok(tool.prepareArguments);
    assert.throws(
        () => tool.prepareArguments?.({ prompt: "Draw a robot", transparent_background: value }),
        /Invalid imagegen arguments/,
    );
});

test("imagegen returns model-visible images and saved paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
        const cwd = join(root, "workspace");
        const agentDir = join(root, "agent");
        process.env.PI_CODING_AGENT_DIR = agentDir;
        await mkdir(cwd, { recursive: true });
        const png = solidPngBytes(1, 1, [20, 40, 60, 255]);
        const base64 = png.toString("base64");
        const runtime = makeTestRuntime(
            async () =>
                new Response(JSON.stringify({ data: [{ b64_json: base64 }], size: "1024x1024" }), {
                    status: 200,
                }),
        );
        const imagegenTool = createImagegenTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
        });

        const result = await imagegenTool.execute(
            "call/1",
            { prompt: "Draw a blue robot" },
            undefined,
            undefined,
            makeWebRunContext(cwd),
        );
        const imagePath = join(agentDir, "pi-codex-core", "imagegen", "session_1", "call_1.png");
        const latestPath = join(agentDir, "pi-codex-core", "imagegen", "session_1", "latest.png");
        assert.equal(result.content.length, 3);
        assert.deepEqual(result.content[0], {
            type: "image",
            data: base64,
            mimeType: "image/png",
        });
        assert.deepEqual(result.content[2], {
            type: "text",
            text: [
                "Generated image output:",
                `- image: ${imagePath}`,
                `- latest image: ${latestPath}`,
                "- size=1024x1024",
            ].join("\n"),
        });
        assert.deepEqual(await readFile(imagePath), png);
    } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;

        await rm(root, { recursive: true, force: true });
    }
});

test("imagegen accepts referenced images outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-external-"));
    const cwd = join(root, "workspace");
    const imagePath = join(root, "outside.png");
    const sourceImage = solidPngBytes(1, 1, [10, 20, 30, 255]);
    const generatedImage = solidPngBytes(1, 1, [40, 50, 60, 255]).toString("base64");
    let requestBody: unknown;
    try {
        await mkdir(cwd, { recursive: true });
        await writeFile(imagePath, sourceImage);

        const tool = createImagegenTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime: makeTestRuntime(async (_input, init) => {
                requestBody = JSON.parse(String(init?.body));
                return new Response(JSON.stringify({ data: [{ b64_json: generatedImage }] }), {
                    status: 200,
                });
            }),
            async saveImage(args) {
                return {
                    path: `/tmp/${args.index}.png`,
                    absolutePath: `/tmp/${args.index}.png`,
                    latestPath: "/tmp/latest.png",
                    latestAbsolutePath: "/tmp/latest.png",
                };
            },
        });

        await tool.execute(
            "call-external",
            { prompt: "Edit this image", referenced_image_paths: [imagePath] },
            undefined,
            undefined,
            makeWebRunContext(cwd),
        );

        assert.ok(isRecord(requestBody));
        assert.ok(isUnknownArray(requestBody.images));
        const [editImage] = requestBody.images;
        assert.ok(isRecord(editImage));
        assert.equal(
            editImage.image_url,
            `data:image/png;base64,${sourceImage.toString("base64")}`,
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("imagegen uses an available Codex provider under a non-Responses model", async () => {
    const base64 = solidPngBytes(1, 1, [20, 40, 60, 255]).toString("base64");
    let requestUrl = "";
    const runtime = makeTestRuntime(async (input) => {
        requestUrl = String(input);
        return new Response(JSON.stringify({ data: [{ b64_json: base64 }] }), { status: 200 });
    });
    const codexModel: TestContextModel = {
        name: "GPT-5.5",
        provider: "openai-codex",
        api: "openai-codex-responses",
        id: "gpt-5.5",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_384,
    };
    const ctx = makeWebRunContext("/workspace", {
        model: {
            name: "Claude Sonnet",
            provider: "anthropic",
            api: "anthropic-messages",
            id: "claude-sonnet",
            baseUrl: "https://api.anthropic.com",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 16_384,
        },
        findModel: (provider, modelId) =>
            provider === "openai-codex" && modelId === "gpt-5.5" ? codexModel : undefined,
    });
    const imagegenTool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime,
        async saveImage(args) {
            return {
                path: `/tmp/${args.index}.png`,
                absolutePath: `/tmp/${args.index}.png`,
                latestPath: "/tmp/latest.png",
                latestAbsolutePath: "/tmp/latest.png",
            };
        },
    });

    const result = await imagegenTool.execute(
        "call/1",
        { prompt: "Draw a blue robot" },
        undefined,
        undefined,
        ctx,
    );

    assert.equal(result.details.generatedCount, 1);
    assert.equal(requestUrl, "https://chatgpt.com/backend-api/codex/images/generations");
});

test("imagegen saves generated images sequentially", async () => {
    const base64A = solidPngBytes(1, 1, [255, 0, 0, 255]).toString("base64");
    const base64B = solidPngBytes(1, 1, [0, 255, 0, 255]).toString("base64");
    const runtime = makeTestRuntime(
        async () =>
            new Response(JSON.stringify({ data: [{ b64_json: base64A }, { b64_json: base64B }] }), {
                status: 200,
            }),
    );
    let activeSaves = 0;
    let maxActiveSaves = 0;
    const savedOrder: string[] = [];
    const imagegenTool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime,
        async saveImage(args) {
            activeSaves += 1;
            maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
            await Promise.resolve();
            savedOrder.push(args.bytes.toString("base64"));
            activeSaves -= 1;
            return {
                path: `/tmp/${args.index}.png`,
                absolutePath: `/tmp/${args.index}.png`,
                latestPath: "/tmp/latest.png",
                latestAbsolutePath: "/tmp/latest.png",
            };
        },
    });

    await imagegenTool.execute(
        "call/1",
        { prompt: "Draw two robots" },
        undefined,
        undefined,
        makeWebRunContext("/workspace"),
    );

    assert.equal(maxActiveSaves, 1);
    assert.deepEqual(savedOrder, [base64A, base64B]);
});

test("imagegen keeps generated output when artifact persistence fails", async () => {
    const base64 = solidPngBytes(1, 1, [1, 2, 3, 255]).toString("base64");
    const tool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime: makeTestRuntime(
            async () =>
                new Response(JSON.stringify({ data: [{ b64_json: base64 }] }), { status: 200 }),
        ),
        async saveImage() {
            throw new Error("disk unavailable");
        },
    });

    const result = await tool.execute(
        "call/1",
        { prompt: "Draw a robot" },
        undefined,
        undefined,
        makeWebRunContext("/workspace"),
    );

    assert.equal(result.content[0]?.type, "image");
    assert.deepEqual(result.details.images, []);
    assert.deepEqual(result.details.saveErrors, ["disk unavailable"]);
    assert.match(JSON.stringify(result.content), /save warning: disk unavailable/);
});

test("imagegen retries transient failures and rejects malformed image payloads", async () => {
    const base64 = solidPngBytes(1, 1, [1, 2, 3, 255]).toString("base64");
    let attempts = 0;
    const retryingTool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime: makeTestRuntime(async () => {
            attempts += 1;
            return attempts === 1
                ? new Response("temporary", { status: 500 })
                : new Response(JSON.stringify({ data: [{ b64_json: base64 }] }), { status: 200 });
        }),
        async saveImage(args) {
            return {
                path: `/tmp/${args.index}.png`,
                absolutePath: `/tmp/${args.index}.png`,
                latestPath: "/tmp/latest.png",
                latestAbsolutePath: "/tmp/latest.png",
            };
        },
    });
    await retryingTool.execute(
        "call/1",
        { prompt: "Draw a robot" },
        undefined,
        undefined,
        makeWebRunContext("/workspace"),
    );
    assert.equal(attempts, 2);

    const malformedTool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime: makeTestRuntime(
            async () =>
                new Response(JSON.stringify({ data: [{ b64_json: "AAAA" }] }), { status: 200 }),
        ),
    });
    await assert.rejects(
        malformedTool.execute(
            "call/2",
            { prompt: "Draw a robot" },
            undefined,
            undefined,
            makeWebRunContext("/workspace"),
        ),
        /not a valid PNG/,
    );
});

test("imagegen edits recent generated image artifacts from tool details", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-recent-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
        const cwd = join(root, "workspace");
        const agentDir = join(root, "agent");
        process.env.PI_CODING_AGENT_DIR = agentDir;
        const previousImagePath = join(cwd, "previous.png");
        await mkdir(cwd, { recursive: true });
        await writeFile(previousImagePath, solidPngBytes(1, 1, [0, 0, 255, 255]));
        const editedBase64 = solidPngBytes(1, 1, [255, 0, 0, 255]).toString("base64");
        let requestUrl = "";
        let requestBody: unknown;
        const runtime = makeTestRuntime(async (input, init) => {
            requestUrl = String(input);
            requestBody = JSON.parse(String(init?.body));
            return new Response(JSON.stringify({ data: [{ b64_json: editedBase64 }] }), {
                status: 200,
            });
        });
        const imagegenTool = createImagegenTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
        });
        const ctx = makeWebRunContextWithBranch(cwd, [
            messageEntry("imagegen-result", null, {
                role: "toolResult",
                content: [
                    {
                        type: "text",
                        text: `Generated image output:\n- image: ${previousImagePath}`,
                    },
                ],
                details: {
                    images: [
                        {
                            path: previousImagePath,
                            absolutePath: previousImagePath,
                            latestPath: previousImagePath,
                            latestAbsolutePath: previousImagePath,
                        },
                    ],
                },
            }),
        ]);

        await imagegenTool.execute(
            "call/2",
            { prompt: "Make the recent image red", num_last_images_to_include: 1 },
            undefined,
            undefined,
            ctx,
        );

        assert.match(requestUrl, /\/images\/edits$/);
        assert.ok(isRecord(requestBody));
        assert.ok(isUnknownArray(requestBody.images));
        const [editImage] = requestBody.images;
        assert.ok(isRecord(editImage));
        assert.equal(
            editImage.image_url,
            `data:image/png;base64,${solidPngBytes(1, 1, [0, 0, 255, 255]).toString("base64")}`,
        );
    } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;

        await rm(root, { recursive: true, force: true });
    }
});

test("imagegen edits two distinct recent inline-plus-artifact results in chronological order", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-recent-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
        const cwd = join(root, "workspace");
        const agentDir = join(root, "agent");
        process.env.PI_CODING_AGENT_DIR = agentDir;
        const previousImagePath = join(cwd, "previous.png");
        await mkdir(cwd, { recursive: true });
        await writeFile(previousImagePath, solidPngBytes(1, 1, [0, 0, 255, 255]));
        const editedBase64 = solidPngBytes(1, 1, [255, 0, 0, 255]).toString("base64");
        let requestUrl = "";
        let requestBody: unknown;
        const runtime = makeTestRuntime(async (input, init) => {
            requestUrl = String(input);
            requestBody = JSON.parse(String(init?.body));
            return new Response(JSON.stringify({ data: [{ b64_json: editedBase64 }] }), {
                status: 200,
            });
        });
        const imagegenTool = createImagegenTool({
            getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
            runtime,
        });
        const olderImagePath = join(cwd, "older.png");
        const olderBase64 = solidPngBytes(1, 1, [0, 255, 0, 255]).toString("base64");
        await writeFile(olderImagePath, Buffer.from(olderBase64, "base64"));
        const ctx = makeWebRunContextWithBranch(cwd, [
            messageEntry("older-imagegen-result", null, {
                role: "toolResult",
                content: [{ type: "image", data: olderBase64, mimeType: "image/png" }],
                details: { images: [{ path: olderImagePath }] },
            }),
            messageEntry("imagegen-result", "older-imagegen-result", {
                role: "toolResult",
                content: [
                    {
                        type: "image",
                        data: solidPngBytes(1, 1, [0, 0, 255, 255]).toString("base64"),
                        mimeType: "image/png",
                    },
                    {
                        type: "text",
                        text: `Generated image output:\n- image: ${previousImagePath}`,
                    },
                ],
                details: {
                    images: [
                        {
                            path: previousImagePath,
                            absolutePath: previousImagePath,
                            latestPath: previousImagePath,
                            latestAbsolutePath: previousImagePath,
                        },
                    ],
                },
            }),
        ]);

        await imagegenTool.execute(
            "call/2",
            { prompt: "Make the recent image red", num_last_images_to_include: 2 },
            undefined,
            undefined,
            ctx,
        );

        assert.match(requestUrl, /\/images\/edits$/);
        assert.ok(isRecord(requestBody));
        assert.ok(isUnknownArray(requestBody.images));
        assert.equal(requestBody.images.length, 2);
        const [olderImage, editImage] = requestBody.images;
        assert.ok(isRecord(olderImage));
        assert.equal(olderImage.image_url, `data:image/png;base64,${olderBase64}`);
        assert.ok(isRecord(editImage));
        assert.equal(
            editImage.image_url,
            `data:image/png;base64,${solidPngBytes(1, 1, [0, 0, 255, 255]).toString("base64")}`,
        );
    } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;

        await rm(root, { recursive: true, force: true });
    }
});

test("saves generated images outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-"));
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");

    try {
        await mkdir(cwd, { recursive: true });
        await writeFile(join(cwd, "latest.png"), "do not replace");
        const png = solidPngBytes(1, 1, [10, 20, 30, 255]);
        const saved = await saveGeneratedImage({
            sessionId: "session/1",
            toolCallId: "call*1",
            index: 0,
            bytes: png,
            agentDir,
        });
        const imagePath = join(agentDir, "pi-codex-core", "imagegen", "session_1", "call_1.png");
        const latestPath = join(agentDir, "pi-codex-core", "imagegen", "session_1", "latest.png");
        assert.equal(saved.path, imagePath);
        assert.equal(saved.latestPath, latestPath);
        assert.deepEqual(await readFile(saved.absolutePath), png);
        assert.deepEqual(await readFile(saved.latestAbsolutePath), png);
        assert.equal((await readFile(join(cwd, "latest.png"))).toString("utf8"), "do not replace");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("cancelled generated image saves do not create artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-cancelled-"));
    const agentDir = join(root, "agent");
    const controller = new AbortController();
    controller.abort();

    try {
        await assert.rejects(
            saveGeneratedImage(
                {
                    sessionId: "session/1",
                    toolCallId: "call/1",
                    index: 0,
                    bytes: solidPngBytes(1, 1, [10, 20, 30, 255]),
                    agentDir,
                },
                { signal: controller.signal },
            ),
            /abort/i,
        );
        await assert.rejects(
            readFile(join(agentDir, "pi-codex-core", "imagegen", "session_1", "call_1.png")),
            { code: "ENOENT" },
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("imagegen propagates cancellation to generated image persistence", async () => {
    const controller = new AbortController();
    const base64 = solidPngBytes(1, 1, [10, 20, 30, 255]).toString("base64");
    let receivedSignal: AbortSignal | undefined;
    const tool = createImagegenTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        runtime: makeTestRuntime(
            async () =>
                new Response(JSON.stringify({ data: [{ b64_json: base64 }] }), { status: 200 }),
        ),
        async saveImage(_args, options) {
            receivedSignal = options?.signal;
            controller.abort();
            options?.signal?.throwIfAborted();
            throw new Error("unreachable");
        },
    });

    await assert.rejects(
        tool.execute(
            "call/1",
            { prompt: "Draw a robot" },
            controller.signal,
            undefined,
            makeWebRunContext("/workspace"),
        ),
        /abort/i,
    );
    assert.equal(receivedSignal, controller.signal);
});

test("view_image honors cancellation before loading local image content", async () => {
    const controller = new AbortController();
    controller.abort();
    const tool = createViewImageTool({ getConfig: () => DEFAULT_CODEX_CORE_CONFIG });

    await assert.rejects(
        tool.execute(
            "call/1",
            { path: "missing.png" },
            controller.signal,
            undefined,
            makeImageContext("/workspace"),
        ),
        /abort/i,
    );
});

test("web_run does not write its output artifact after cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-web-cancelled-"));
    const agentDir = join(root, "agent");
    const controller = new AbortController();
    const tool = createWebRunTool({
        getConfig: () => DEFAULT_CODEX_CORE_CONFIG,
        agentDir,
        runtime: makeTestRuntime(async () => {
            controller.abort();
            return new Response(JSON.stringify({ output: "done" }), { status: 200 });
        }),
    });

    try {
        await assert.rejects(
            tool.execute(
                "call/1",
                { search_query: [{ q: "Pi docs" }] },
                controller.signal,
                undefined,
                makeWebRunContext(root),
            ),
            /abort/i,
        );
        await assert.rejects(
            readFile(join(agentDir, "pi-codex-core", "web-run", "session_1", "call_1.txt")),
            { code: "ENOENT" },
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("allocates unique generated image artifact names on retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-imagegen-retry-"));
    const agentDir = join(root, "agent");

    try {
        const firstPng = solidPngBytes(1, 1, [255, 0, 0, 255]);
        const secondPng = solidPngBytes(1, 1, [0, 255, 0, 255]);
        const first = await saveGeneratedImage({
            sessionId: "session/1",
            toolCallId: "call/1",
            index: 0,
            bytes: firstPng,
            agentDir,
        });
        const second = await saveGeneratedImage({
            sessionId: "session/1",
            toolCallId: "call*1",
            index: 0,
            bytes: secondPng,
            agentDir,
        });

        assert.equal(
            first.path,
            join(agentDir, "pi-codex-core", "imagegen", "session_1", "call_1.png"),
        );
        assert.equal(
            second.path,
            join(agentDir, "pi-codex-core", "imagegen", "session_1", "call_1-2.png"),
        );
        assert.deepEqual(await readFile(first.absolutePath), firstPng);
        assert.deepEqual(await readFile(second.absolutePath), secondPng);
        assert.deepEqual(await readFile(second.latestAbsolutePath), secondPng);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

function makeImageContext(cwd: string): ExtensionToolContext {
    const ctx = {
        cwd,
        tools: [],
        async executeTool() {
            throw new Error("Unexpected nested tool call.");
        },
        model: {
            provider: "openai-codex",
            api: "openai-codex-responses",
            id: "gpt-5.5",
            baseUrl: "https://chatgpt.com/backend-api",
            input: ["text", "image"],
        },
        sessionManager: {
            getSessionId: () => "session/1",
        },
    };

    return testDouble<ExtensionToolContext>(ctx);
}

type TestContextModel = NonNullable<ExtensionToolContext["model"]>;

function makeWebRunContext(
    cwd: string,
    options: {
        readonly model?: NonNullable<ExtensionToolContext["model"]> | undefined;

        readonly findModel?: (
            provider: string,
            modelId: string,
        ) => NonNullable<ExtensionToolContext["model"]> | undefined;
    } = {},
): ExtensionToolContext {
    const ctx = {
        cwd,
        tools: [],
        async executeTool() {
            throw new Error("Unexpected nested tool call.");
        },
        model: options.model ?? {
            name: "GPT-5.5",
            provider: "openai-codex",
            api: "openai-codex-responses",
            id: "gpt-5.5",
            baseUrl: "https://chatgpt.com/backend-api",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 16_384,
        },
        modelRegistry: {
            find: options.findModel,
            getApiKeyAndHeaders: async () => ({
                ok: true,
                apiKey: "token",
                headers: { "chatgpt-account-id": "account" },
            }),
        },
        sessionManager: {
            getSessionId: () => "session/1",
            getBranch: () => [],
        },
    };

    return testDouble<ExtensionToolContext>(ctx);
}

function makeWebRunContextWithBranch(
    cwd: string,
    branchEntries: readonly JsonObject[],
): ExtensionToolContext {
    const base = makeWebRunContext(cwd);
    const ctx = {
        ...base,
        sessionManager: {
            getSessionId: () => "session/1",
            getBranch: () => branchEntries,
        },
    };

    return testDouble<ExtensionToolContext>(ctx);
}

function solidPngBytes(
    width: number,
    height: number,
    rgba: readonly [number, number, number, number],
): Buffer {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0;
    for (let pixelOffset = 1; pixelOffset < row.length; pixelOffset += 4) {
        row[pixelOffset] = rgba[0];
        row[pixelOffset + 1] = rgba[1];
        row[pixelOffset + 2] = rgba[2];
        row[pixelOffset + 3] = rgba[3];
    }

    const raw = Buffer.alloc(row.length * height);
    for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
        row.copy(raw, rowIndex * row.length);
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    header[10] = 0;
    header[11] = 0;
    header[12] = 0;

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", deflateSync(raw)),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeBytes = Buffer.from(type, "ascii");
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);

    return Buffer.concat([length, typeBytes, data, checksum]);
}

function isRecord<Value>(value: Value): value is Value & JsonObject {
    return JsonObjectDecoder.decode(value) !== undefined;
}

function isUnknownArray<Value>(value: Value): value is Value & JsonValue[] {
    return JsonArrayDecoder.decode(value) !== undefined;
}

const CRC32_TABLE = makeCrc32Table();

function makeCrc32Table(): Uint32Array {
    const table = new Uint32Array(256);
    for (let tableIndex = 0; tableIndex < table.length; tableIndex += 1) {
        let value = tableIndex;

        for (let bitIndex = 0; bitIndex < 8; bitIndex += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }

        table[tableIndex] = value;
    }

    return table;
}

function crc32(bytes: Buffer): number {
    let value = 0xffffffff;
    for (const byte of bytes) {
        value = (value >>> 8) ^ (CRC32_TABLE[(value ^ byte) & 0xff] ?? 0);
    }

    return Uint32Array.of(value ^ 0xffffffff)[0] ?? 0;
}
