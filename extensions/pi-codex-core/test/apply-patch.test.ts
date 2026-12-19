import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import {
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readlink,
    realpath,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { Result as BetterResult } from "better-result";

import {
    ApplyPatchError,
    ApplyPatchExecutionError,
    applyPatchText,
    formatApplyPatchError,
    parseApplyPatch,
    type ApplyPatchFileSystem,
} from "../src/tools/apply-patch/engine.ts";
import { createApplyPatchTool } from "../src/tools/apply-patch/tool.ts";
import { makeExtensionContext } from "./helpers.ts";

function wrapPatch(body: string): string {
    return `*** Begin Patch\n${body}\n*** End Patch`;
}

function expectApplyPatchSuccess<T>(result: BetterResult<T, ApplyPatchError>): T {
    if (result.isErr()) assert.fail(formatApplyPatchError(result.error));
    return result.value;
}

function expectApplyPatchFailure<T>(result: BetterResult<T, ApplyPatchError>): ApplyPatchError {
    if (result.isOk()) assert.fail("Expected apply_patch to fail.");
    return result.error;
}

function createNodeFileSystem(): ApplyPatchFileSystem {
    return {
        readFile: async (path) => readFile(path, "utf8"),
        writeFile: async (path, contents) => writeFile(path, contents, "utf8"),
        lstat: async (path) => lstat(path),
        mkdir: async (path) => {
            await mkdir(path, { recursive: true });
        },
        readlink: async (path) => readlink(path),
        realpath: async (path) => realpath(path),
        removeFile: async (path) => {
            await rm(path, { force: false, recursive: false });
        },
    };
}

test("parses Codex apply_patch add, delete, update, and move hunks", () => {
    const patch = wrapPatch(`*** Add File: add.txt
+hello
*** Delete File: gone.txt
*** Update File: old.txt
*** Move to: new.txt
@@
-old
+new`);

    const parsed = expectApplyPatchSuccess(parseApplyPatch(patch));

    assert.deepEqual(parsed.hunks, [
        { type: "add", path: "add.txt", contents: "hello\n" },
        { type: "delete", path: "gone.txt" },
        {
            type: "update",
            path: "old.txt",
            movePath: "new.txt",
            chunks: [
                {
                    changeContext: undefined,
                    oldLines: ["old"],
                    newLines: ["new"],
                    isEndOfFile: false,
                },
            ],
        },
    ]);
});

test("applies Codex apply_patch changes to the local filesystem", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-"));
    try {
        await writeFile(join(root, "delete.txt"), "remove me\n");
        await writeFile(join(root, "update.txt"), "foo\nbar\n");
        await mkdir(join(root, "old"), { recursive: true });
        await writeFile(join(root, "old", "name.txt"), "old name\n");

        const patch = wrapPatch(`*** Add File: nested/add.txt
+created
*** Delete File: delete.txt
*** Update File: update.txt
@@
 foo
-bar
+baz
*** Update File: old/name.txt
*** Move to: renamed/name.txt
@@
-old name
+new name`);

        const result = expectApplyPatchSuccess(await applyPatchText(patch, root));
        assert.equal(await readFile(join(root, "nested", "add.txt"), "utf8"), "created\n");
        await assert.rejects(readFile(join(root, "delete.txt"), "utf8"));
        assert.equal(await readFile(join(root, "update.txt"), "utf8"), "foo\nbaz\n");
        await assert.rejects(readFile(join(root, "old", "name.txt"), "utf8"));
        assert.equal(await readFile(join(root, "renamed", "name.txt"), "utf8"), "new name\n");
        assert.equal(
            result.summary,
            "Success. Updated the following files:\nA nested/add.txt\nM update.txt\nM renamed/name.txt\nD delete.txt\n",
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each([
    {
        name: "replacement and insertion",
        original: "one\r\ntwo\r\nthree\r\n",
        body: "@@\n-one\n+uno\n@@\n two\n+\n+between\n three",
        expected: "uno\r\ntwo\r\n\r\nbetween\r\nthree\r\n",
    },
    {
        name: "append after trailing blank line",
        original: "one\r\n\r\n",
        body: "@@\n+two",
        expected: "one\r\n\r\ntwo\r\n",
    },
    {
        name: "mixed endings and fuzzy context",
        original: "one\r\n  two  \nthree\rfour\r\n",
        body: "@@\n-one\n+uno\n two\n-three\n+tres\n four",
        expected: "uno\r\n  two  \ntres\r\nfour\r\n",
    },
    {
        name: "unterminated line before appended text",
        original: "one\r\ntwo",
        body: "@@\n+three",
        expected: "one\r\ntwo\r\nthree\r\n",
    },
    {
        name: "empty replacement stays empty",
        original: "one\r\n",
        body: "@@\n-one",
        expected: "",
    },
])("apply_patch preserves CRLF: $name", async ({ original, body, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-crlf-"));
    try {
        await writeFile(join(root, "target.txt"), original);

        const result = expectApplyPatchSuccess(
            await applyPatchText(wrapPatch(`*** Update File: target.txt\n${body}`), root),
        );

        assert.equal(await readFile(join(root, "target.txt"), "utf8"), expected);
        assert.deepEqual(result.changes, [
            {
                type: "update",
                path: join(root, "target.txt"),
                movePath: undefined,
                oldContent: original,
                newContent: expected,
                overwrittenMoveContent: undefined,
            },
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each([
    {
        operation: "add",
        body: "*** Add File: target.txt \n+new",
        remaining: [["target.txt ", "new\n"]],
        absent: [],
    },
    {
        operation: "delete",
        body: "*** Delete File: target.txt ",
        remaining: [],
        absent: ["target.txt "],
    },
    {
        operation: "update",
        body: "*** Update File: target.txt \n@@\n-old\n+new",
        remaining: [["target.txt ", "new\n"]],
        absent: [],
    },
    {
        operation: "move",
        body: "*** Update File: target.txt \n*** Move to: destination.txt \n@@\n-old\n+new",
        remaining: [["destination.txt ", "new\n"]],
        absent: ["target.txt "],
    },
])(
    "apply_patch $operation preserves trailing spaces in paths",
    async ({ body, remaining, absent }) => {
        const root = await mkdtemp(join(tmpdir(), "pi-codex-core-exact-path-"));
        try {
            await writeFile(join(root, "target.txt"), "old\n");
            await writeFile(join(root, "target.txt "), "old\n");
            await writeFile(join(root, "destination.txt"), "protected\n");

            await createApplyPatchTool().execute(
                "exact-path",
                { patch: wrapPatch(body) },
                undefined,
                undefined,
                makeExtensionContext(root, true),
            );

            assert.equal(await readFile(join(root, "target.txt"), "utf8"), "old\n");
            assert.equal(await readFile(join(root, "destination.txt"), "utf8"), "protected\n");

            for (const [file, contents] of remaining) {
                assert.ok(file);
                assert.equal(await readFile(join(root, file), "utf8"), contents);
            }

            for (const file of absent) {
                await assert.rejects(readFile(join(root, file), "utf8"), { code: "ENOENT" });
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);

test("rejects conflicting EOF chunks before writing any file", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-conflicting-chunks-"));
    try {
        await writeFile(join(root, "target.txt"), "old\n");
        const patch = wrapPatch(`*** Add File: untouched.txt
+new
*** Update File: target.txt
@@
-old
+first
@@
-old
+second
*** End of File`);

        await assert.rejects(
            createApplyPatchTool().execute(
                "conflicting-chunks",
                { patch },
                undefined,
                undefined,
                makeExtensionContext(root, true),
            ),
            { message: /Failed to find expected lines/ },
        );
        assert.equal(await readFile(join(root, "target.txt"), "utf8"), "old\n");
        await assert.rejects(readFile(join(root, "untouched.txt"), "utf8"), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("apply_patch update matching follows Codex whitespace and Unicode lenience", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-fuzzy-"));
    try {
        await writeFile(
            join(root, "unicode.txt"),
            "    import asyncio  # local import \u2013 avoids top\u2011level dep   \n",
        );
        const patch = wrapPatch(`*** Update File: unicode.txt
@@
-import asyncio  # local import - avoids top-level dep
+import asyncio  # ok`);

        expectApplyPatchSuccess(await applyPatchText(patch, root));
        assert.equal(await readFile(join(root, "unicode.txt"), "utf8"), "import asyncio  # ok\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("preflights every hunk before mutating any file", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-preflight-"));
    try {
        const patch = wrapPatch(`*** Add File: would-have-been-created.txt
+created
*** Update File: missing.txt
@@
-missing
+updated`);

        assert.ok(
            expectApplyPatchFailure(await applyPatchText(patch, root)) instanceof ApplyPatchError,
        );
        await assert.rejects(readFile(join(root, "would-have-been-created.txt"), "utf8"));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("applies an add followed by a dependent update to the same path", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-add-update-"));
    try {
        const patch = wrapPatch(`*** Add File: sequential.txt
+initial
*** Update File: sequential.txt
@@
-initial
+final`);

        const result = expectApplyPatchSuccess(await applyPatchText(patch, root));
        assert.equal(await readFile(join(root, "sequential.txt"), "utf8"), "final\n");
        assert.deepEqual(result.affectedPaths, {
            added: ["sequential.txt"],
            modified: ["sequential.txt"],
            deleted: [],
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("applies sequential dependent updates to the same path", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-update-update-"));
    try {
        const filePath = join(root, "sequential.txt");
        await writeFile(filePath, "original\n");
        const patch = wrapPatch(`*** Update File: sequential.txt
@@
-original
+intermediate
*** Update File: sequential.txt
@@
-intermediate
+final`);

        expectApplyPatchSuccess(await applyPatchText(patch, root));
        assert.equal(await readFile(filePath, "utf8"), "final\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("applies an operation to the destination of an earlier move", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-move-update-"));
    try {
        await writeFile(join(root, "source.txt"), "original\n");
        const patch = wrapPatch(`*** Update File: source.txt
*** Move to: destination.txt
@@
-original
+intermediate
*** Update File: destination.txt
@@
-intermediate
+final`);

        expectApplyPatchSuccess(await applyPatchText(patch, root));
        await assert.rejects(readFile(join(root, "source.txt"), "utf8"));
        assert.equal(await readFile(join(root, "destination.txt"), "utf8"), "final\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("rejects parsed environment IDs before mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-environment-"));
    try {
        const patch = `*** Begin Patch
*** Environment ID: remote-environment
*** Add File: rejected.txt
+not written
*** End Patch`;

        const failure = expectApplyPatchFailure(await applyPatchText(patch, root));
        assert.equal(failure.kind, "invalidPatch");
        assert.match(failure.message, /no environment selector/);
        await assert.rejects(readFile(join(root, "rejected.txt"), "utf8"));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("allows traversal and absolute paths outside the working directory", async () => {
    const base = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-boundary-"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
    try {
        const absolutePath = join(outside, "absolute.txt");
        await writeFile(absolutePath, "before\n");
        const patch = wrapPatch(`*** Add File: ../outside/traversal.txt
+created
*** Update File: ${absolutePath}
@@
-before
+after`);

        expectApplyPatchSuccess(await applyPatchText(patch, root));
        assert.equal(await readFile(join(outside, "traversal.txt"), "utf8"), "created\n");
        assert.equal(await readFile(absolutePath, "utf8"), "after\n");
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

test("allows paths outside the working directory through an existing symlink", async () => {
    const base = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-symlink-"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
    await symlink(outside, join(root, "escape"), "dir");
    try {
        expectApplyPatchSuccess(
            await applyPatchText(
                wrapPatch("*** Add File: escape/through-link.txt\n+created"),
                root,
            ),
        );

        assert.equal(await readFile(join(outside, "through-link.txt"), "utf8"), "created\n");
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

test("rejects sequential hunks that alias the same file before mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-alias-"));
    try {
        const filePath = join(root, "real.txt");
        await writeFile(filePath, "original\n");
        await symlink(filePath, join(root, "alias.txt"));
        const patch = wrapPatch(`*** Update File: real.txt
@@
-original
+first
*** Update File: alias.txt
@@
-original
+second`);

        const failure = expectApplyPatchFailure(await applyPatchText(patch, root));
        assert.equal(failure.kind, "compute");
        assert.match(failure.message, /same filesystem target/);
        assert.equal(await readFile(filePath, "utf8"), "original\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("checks cancellation before the first filesystem mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-cancelled-"));
    const controller = new AbortController();
    controller.abort();
    try {
        const failure = expectApplyPatchFailure(
            await applyPatchText(wrapPatch("*** Add File: cancelled.txt\n+not written"), root, {
                signal: controller.signal,
            }),
        );
        assert.equal(failure.kind, "cancelled");
        await assert.rejects(readFile(join(root, "cancelled.txt"), "utf8"));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("rejects a stale preflight snapshot before overwriting an external mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-conflict-"));
    const filePath = join(root, "stale.txt");
    await writeFile(filePath, "original\n");
    try {
        const baseFileSystem = createNodeFileSystem();
        let injectedMutation = false;
        const fileSystem: ApplyPatchFileSystem = {
            ...baseFileSystem,
            readFile: async (path) => {
                const contents = await baseFileSystem.readFile(path);

                if (path === filePath && !injectedMutation) {
                    injectedMutation = true;
                    await baseFileSystem.writeFile(path, "external\n");
                }

                return contents;
            },
        };
        const patch = wrapPatch(`*** Update File: stale.txt
@@
-original
+patched`);

        const failure = expectApplyPatchFailure(await applyPatchText(patch, root, { fileSystem }));
        assert.equal(failure.kind, "conflict");
        assert.match(failure.message, /concurrent change/);
        assert.equal(await readFile(filePath, "utf8"), "external\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("reports a failed write as uncertain even when no mutation was confirmed", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-partial-"));
    const filePath = join(root, "uncertain.txt");
    await writeFile(filePath, "original\n");
    try {
        const baseFileSystem = createNodeFileSystem();
        const fileSystem: ApplyPatchFileSystem = {
            ...baseFileSystem,
            writeFile: async (path, contents) => {
                await baseFileSystem.writeFile(path, contents);
                throw new Error("simulated failure after a potentially partial write");
            },
        };
        const patch = wrapPatch(`*** Update File: uncertain.txt
@@
-original
+replacement`);

        const failure = expectApplyPatchFailure(await applyPatchText(patch, root, { fileSystem }));
        assert.ok(failure instanceof ApplyPatchExecutionError);
        assert.deepEqual(failure.committedResult.changes, []);
        assert.deepEqual(failure.uncertainPaths, [filePath]);
        assert.match(
            formatApplyPatchError(failure),
            /state is uncertain:[\s\S]*\? .*uncertain\.txt/,
        );
        assert.equal(await readFile(filePath, "utf8"), "replacement\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Pi exposes the pinned freeform patch grammar only on supporting transports", () => {
    const tool = createApplyPatchTool();
    const [custom] = convertResponsesTools([tool], { supportsOpenAIGrammarTools: true });
    assert.ok(custom?.type === "custom" && custom.format?.type === "grammar");
    assert.equal(custom.format.syntax, "lark");
    assert.equal(
        createHash("sha256").update(custom.format.definition).digest("hex"),
        "d6367f4826ed608c424b0a308f3d6163527df63c22513d089b91863552f8bfeb",
    );
    assert.equal(createGrammarToolInputProperties([tool], true).get("apply_patch"), "patch");
    const [json] = convertResponsesTools([tool], { supportsOpenAIGrammarTools: false });
    assert.ok(json?.type === "function");
    assert.deepEqual(json.parameters?.required, ["patch"]);
});

test("apply_patch tool executes patch argument and formats parser errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-tool-"));
    try {
        const tool = createApplyPatchTool();
        const params = tool.prepareArguments?.({
            patch: wrapPatch("*** Add File: hello.txt\n+hi"),
        });
        assert.ok(params);
        const executionContext = makeExtensionContext(root, true);
        const result = await tool.execute("call-1", params, undefined, undefined, executionContext);
        assert.equal(await readFile(join(root, "hello.txt"), "utf8"), "hi\n");
        const firstContent = result.content[0];
        assert.ok(firstContent && firstContent.type === "text");
        assert.match(firstContent.text, /A hello\.txt/);
        assert.match(result.details.diff, /hello\.txt\n\+1 hi/);
        assert.match(result.details.patch, /--- hello\.txt\n\+\+\+ hello\.txt/);
        assert.deepEqual(result.details.lineSummary, {
            files: [
                {
                    action: "A",
                    path: "hello.txt",
                    addedLines: 1,
                    removedLines: 0,
                },
            ],
            addedLines: 1,
            removedLines: 0,
            unknownRemovedFileCount: 0,
        });

        const failure = expectApplyPatchFailure(parseApplyPatch("bad"));
        assert.equal(
            formatApplyPatchError(failure),
            "Invalid patch: The first line of the patch must be '*** Begin Patch'",
        );
        await assert.rejects(
            tool.execute("call-invalid", { patch: "bad" }, undefined, undefined, executionContext),
            (cause: unknown) =>
                cause instanceof Error &&
                cause.message ===
                    "Invalid patch: The first line of the patch must be '*** Begin Patch'",
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("apply_patch tool updates an absolute path outside its working directory", async () => {
    const base = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-tool-external-"));
    const root = join(base, "root");
    const externalPath = join(base, "config.toml");
    await mkdir(root);
    await writeFile(externalPath, "enabled = false\n");
    try {
        const tool = createApplyPatchTool();
        const patch = wrapPatch(`*** Update File: ${externalPath}
@@
-enabled = false
+enabled = true`);

        const result = await tool.execute(
            "call-external",
            { patch },
            undefined,
            undefined,
            makeExtensionContext(root, true),
        );

        assert.equal(await readFile(externalPath, "utf8"), "enabled = true\n");
        assert.deepEqual(result.details.affectedPaths.modified, [externalPath]);
        assert.ok(
            tool.promptGuidelines?.some((guideline) =>
                guideline.includes("absolute paths are accepted"),
            ),
        );
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

test("apply_patch argument preparation accepts compatibility shapes and rejects ambiguity", () => {
    const prepareArguments = createApplyPatchTool().prepareArguments;
    assert.ok(prepareArguments);
    const patch = wrapPatch("*** Add File: compatible.txt\n+compatible");
    assert.deepEqual(prepareArguments(patch), { patch });
    assert.deepEqual(prepareArguments({ patch }), { patch });
    assert.deepEqual(prepareArguments({ input: patch }), { patch });
    assert.deepEqual(prepareArguments({ command: patch }), { patch });
    assert.throws(() => prepareArguments({ patch, extra: true }), /Invalid apply_patch arguments/);
    assert.throws(() => prepareArguments({ patch, input: patch }), /Invalid apply_patch arguments/);
    assert.throws(
        () => prepareArguments({ command: patch, obsolete: patch }),
        /Invalid apply_patch arguments/,
    );
});

test("apply_patch shares target-file locks with Pi write operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-codex-core-apply-patch-lock-"));
    try {
        const filePath = join(root, "shared.txt");
        await writeFile(filePath, "before\n");
        let releaseBlocker: (() => void) | undefined;
        let markBlockerStarted: (() => void) | undefined;
        const blockerStarted = new Promise<void>((resolveStarted) => {
            markBlockerStarted = resolveStarted;
        });
        const blockerGate = new Promise<void>((resolveBlocker) => {
            releaseBlocker = resolveBlocker;
        });
        const competingWrite = withFileMutationQueue(filePath, async () => {
            markBlockerStarted?.();
            await blockerGate;
            await writeFile(filePath, "before\nexternal\n");
        });
        await blockerStarted;

        const tool = createApplyPatchTool();
        const patch = wrapPatch(`*** Update File: shared.txt
@@
-before
+after`);
        const ctx = makeExtensionContext(root, true);
        const patchResult = tool.execute("call-lock", { patch }, undefined, undefined, ctx);
        releaseBlocker?.();

        await Promise.all([competingWrite, patchResult]);
        assert.equal(await readFile(filePath, "utf8"), "after\nexternal\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
