import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { AgentSession, CustomEditor, InteractiveMode } from "@earendil-works/pi-coding-agent";
import { installCancelUndo } from "../src/cancel-undo.ts";

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        try {
            chmodSync(dir, 0o755);
        } catch {
            // Best-effort permission restoration before cleanup.
        }

        rmSync(dir, { recursive: true, force: true });
    }
});

type FakeHeader = {
    readonly type: "session";
    readonly version: number;
    readonly id: string;
    readonly timestamp: string;
    readonly cwd: string;
};

type AssistantFakeMessage = {
    readonly role: "assistant";
    readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
    readonly timestamp: number;
};

type UserFakeMessage = {
    readonly role: "user";
    readonly content: string;
    readonly timestamp: number;
};

type FakeEntry = {
    readonly id: string;
    readonly parentId: string | null;
    readonly timestamp: string;
    readonly type: "message";
    readonly message: AssistantFakeMessage | UserFakeMessage;
};

function entryLabel(entry: FakeHeader | FakeEntry): string {
    if ("id" in entry && entry.type === "message") return entry.id;
    return entry.type;
}

function createCancelUndoHarness(entries: FakeEntry[], sessionFile: string) {
    const dir = join(sessionFile, "..");
    const header: FakeHeader = {
        type: "session",
        version: 3,
        id: "s1",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: dir,
    };
    writeFileSync(
        sessionFile,
        `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const errors: string[] = [];
    const editorText = { value: "" };
    const fileEntries: Array<FakeHeader | FakeEntry> = [header, ...entries];
    const manager = {
        persist: true,
        flushed: true,
        fileEntries,
        byId: new Map(entries.map((entry) => [entry.id, entry])),
        labelsById: new Map(entries.map((entry) => [entry.id, `label-${entry.id}`])),
        labelTimestampsById: new Map(entries.map((entry) => [entry.id, entry.timestamp])),
        getHeader: () => header,
        getEntries: () => entries,
        getBranch: () => entries,
        getSessionFile: () => sessionFile,
    };

    const session = {
        isStreaming: true,
        pendingMessageCount: 0,
        agent: { state: { pendingToolCalls: new Set(), streamingMessage: undefined } },
        sessionManager: manager,
        async abort() {},
        async navigateTree() {
            return { cancelled: false, editorText: "hello undo me" };
        },
    };
    Object.setPrototypeOf(session, AgentSession.prototype);

    const compactionQueuedMessages: unknown[] = [];
    const host = {
        session,
        compactionQueuedMessages,
        chatContainer: { clear() {} },
        editor: {
            getText: () => editorText.value,
            setText(next: string) {
                editorText.value = next;
            },
        },
        ui: { requestRender() {} },
        renderInitialMessages() {},
        showError(message: string) {
            errors.push(message);
        },
        restoreQueuedMessagesToEditor(options?: { readonly abort?: boolean }) {
            void options;
            return 0;
        },
    };
    Object.setPrototypeOf(host, InteractiveMode.prototype);
    Reflect.deleteProperty(host, "restoreQueuedMessagesToEditor");

    const originalHandleInputDescriptor = Object.getOwnPropertyDescriptor(
        CustomEditor.prototype,
        "handleInput",
    );
    Object.defineProperty(CustomEditor.prototype, "handleInput", {
        configurable: true,
        writable: true,
        value() {
            host.restoreQueuedMessagesToEditor({ abort: true });
        },
    });

    const handle = installCancelUndo(true);

    const editor = {
        handleInput(data: string) {
            void data;
        },
    };
    Object.setPrototypeOf(editor, CustomEditor.prototype);
    Reflect.deleteProperty(editor, "handleInput");

    const triggerCancel = async (): Promise<void> => {
        editor.handleInput("x");
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 100);
        });
    };

    const cleanup = (): void => {
        handle.dispose();

        if (originalHandleInputDescriptor !== undefined) {
            Object.defineProperty(
                CustomEditor.prototype,
                "handleInput",
                originalHandleInputDescriptor,
            );
        }
    };

    return { dir, manager, errors, editorText, triggerCancel, cleanup };
}

describe("cancel-undo persistence", () => {
    it("leaves in-memory entries and disk unchanged when rewriting the session file fails", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-keymap-undo-"));
        tempDirs.push(dir);

        const sessionFile = join(dir, "session.jsonl");
        const previous: FakeEntry = {
            id: "a1",
            parentId: null,
            timestamp: "2026-01-01T00:01:00.000Z",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 1 },
        };
        const user: FakeEntry = {
            id: "u1",
            parentId: "a1",
            timestamp: "2026-01-01T00:02:00.000Z",
            type: "message",
            message: { role: "user", content: "hello undo me", timestamp: 2 },
        };
        const harness = createCancelUndoHarness([previous, user], sessionFile);
        const beforeDisk = readFileSync(sessionFile, "utf8");

        try {
            chmodSync(dir, 0o555);
            await harness.triggerCancel();
            chmodSync(dir, 0o755);
        } finally {
            harness.cleanup();
        }

        assert.equal(harness.errors.length, 1);
        assert.match(harness.errors[0] ?? "", /^Could not undo the cancelled prompt:/);
        assert.deepEqual(harness.manager.fileEntries.map(entryLabel), ["session", "a1", "u1"]);
        assert.equal(harness.manager.byId.has("u1"), true);
        assert.equal(harness.manager.labelsById.has("u1"), true);
        assert.equal(harness.manager.labelTimestampsById.has("u1"), true);
        assert.equal(harness.manager.flushed, true);
        assert.equal(readFileSync(sessionFile, "utf8"), beforeDisk);
        assert.deepEqual(readdirSync(dir), ["session.jsonl"]);
    });

    it("leaves in-memory state unchanged when unlinking an empty session file fails", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-keymap-unlink-"));
        tempDirs.push(dir);

        const sessionFile = join(dir, "session.jsonl");
        const user: FakeEntry = {
            id: "u1",
            parentId: null,
            timestamp: "2026-01-01T00:02:00.000Z",
            type: "message",
            message: { role: "user", content: "hello undo me", timestamp: 2 },
        };
        const harness = createCancelUndoHarness([user], sessionFile);
        const beforeDisk = readFileSync(sessionFile, "utf8");

        try {
            chmodSync(dir, 0o555);
            await harness.triggerCancel();
            chmodSync(dir, 0o755);
        } finally {
            harness.cleanup();
        }

        assert.equal(harness.errors.length, 1);
        assert.equal(harness.manager.fileEntries.length, 2);
        assert.equal(harness.manager.byId.has("u1"), true);
        assert.equal(harness.manager.flushed, true);
        assert.equal(existsSync(sessionFile), true);
        assert.equal(readFileSync(sessionFile, "utf8"), beforeDisk);
    });

    it("prunes the undone turn in memory and on disk when persistence succeeds", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-keymap-ok-"));
        tempDirs.push(dir);

        const sessionFile = join(dir, "session.jsonl");
        const previous: FakeEntry = {
            id: "a1",
            parentId: null,
            timestamp: "2026-01-01T00:01:00.000Z",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 1 },
        };
        const user: FakeEntry = {
            id: "u1",
            parentId: "a1",
            timestamp: "2026-01-01T00:02:00.000Z",
            type: "message",
            message: { role: "user", content: "hello undo me", timestamp: 2 },
        };
        const harness = createCancelUndoHarness([previous, user], sessionFile);

        try {
            await harness.triggerCancel();
        } finally {
            harness.cleanup();
        }

        const disk = readFileSync(sessionFile, "utf8");
        assert.deepEqual(harness.errors, []);
        assert.deepEqual(harness.manager.fileEntries.map(entryLabel), ["session", "a1"]);
        assert.equal(harness.manager.byId.has("u1"), false);
        assert.equal(harness.manager.labelsById.has("u1"), false);
        assert.equal(harness.manager.labelTimestampsById.has("u1"), false);
        assert.equal(harness.editorText.value, "hello undo me");
        assert.equal(disk.includes('"a1"'), true);
        assert.equal(disk.includes('"u1"'), false);
    });
});
