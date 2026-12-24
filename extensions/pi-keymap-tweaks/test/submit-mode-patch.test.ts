import assert from "node:assert/strict";
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Editor } from "@earendil-works/pi-tui";
import { test } from "vitest";

import piKeymap from "../src/index.ts";
import { applySubmitModeKeymap } from "../src/submit-mode-patch.ts";

type PatchTarget = AgentSession | Editor;

function restoreProperty(
    target: PatchTarget,
    key: PropertyKey,
    descriptor: PropertyDescriptor,
): void {
    Object.defineProperty(target, key, descriptor);
}

function isPromptMethod(value: unknown): value is AgentSession["prompt"] {
    return typeof value === "function";
}

function isHandleInputMethod(value: unknown): value is Editor["handleInput"] {
    return typeof value === "function";
}

test("submit-mode patches transform input once and restore both predecessors", () => {
    const agentPrototype = AgentSession.prototype;
    const editorPrototype = Editor.prototype;
    const promptDescriptor = Object.getOwnPropertyDescriptor(agentPrototype, "prompt");
    const handleInputDescriptor = Object.getOwnPropertyDescriptor(editorPrototype, "handleInput");
    if (promptDescriptor === undefined || handleInputDescriptor === undefined) {
        assert.fail("Expected patchable Pi prompt and editor methods");
    }

    let receivedOptions: Parameters<AgentSession["prompt"]>[1];
    const receivedInput: string[] = [];
    const prompt: AgentSession["prompt"] = async function (this: AgentSession, _text, options) {
        assert.equal(this, agentPrototype);
        receivedOptions = options;
    };
    const handleInput: Editor["handleInput"] = function (this: Editor, data) {
        assert.equal(this, editorPrototype);
        receivedInput.push(data);
    };
    const previousTmux = process.env.TMUX;
    let handle: { dispose(): void } | undefined;
    try {
        process.env.TMUX = "test";
        Object.defineProperty(agentPrototype, "prompt", {
            ...promptDescriptor,
            value: prompt,
        });
        Object.defineProperty(editorPrototype, "handleInput", {
            ...handleInputDescriptor,
            value: handleInput,
        });

        handle = applySubmitModeKeymap();
        void agentPrototype.prompt("hello", { streamingBehavior: "steer" });
        editorPrototype.handleInput("\n");
        assert.deepEqual(receivedOptions, { streamingBehavior: "followUp" });
        void agentPrototype.prompt("hello", { streamingBehavior: "steer", source: "extension" });
        assert.deepEqual(receivedOptions, { streamingBehavior: "steer", source: "extension" });
        assert.deepEqual(receivedInput, ["\r"]);
        assert.equal(applySubmitModeKeymap(), handle);
        handle.dispose();
        handle.dispose();
        const restoredPrompt: unknown = Object.getOwnPropertyDescriptor(
            agentPrototype,
            "prompt",
        )?.value;
        const restoredHandleInput: unknown = Object.getOwnPropertyDescriptor(
            editorPrototype,
            "handleInput",
        )?.value;
        if (!isPromptMethod(restoredPrompt) || !isHandleInputMethod(restoredHandleInput)) {
            assert.fail("Expected restored Pi methods");
        }

        assert.equal(restoredPrompt, prompt);
        assert.equal(restoredHandleInput, handleInput);
    } finally {
        handle?.dispose();
        restoreProperty(agentPrototype, "prompt", promptDescriptor);
        restoreProperty(editorPrototype, "handleInput", handleInputDescriptor);

        if (previousTmux === undefined) delete process.env.TMUX;
        else process.env.TMUX = previousTmux;
    }
});

test("reinstalls submit-mode swap on session_start after session_shutdown", async () => {
    const agentPrototype = AgentSession.prototype;
    const promptDescriptor = Object.getOwnPropertyDescriptor(agentPrototype, "prompt");
    if (promptDescriptor === undefined) assert.fail("Expected patchable Pi prompt method");

    const seen: Array<string | undefined> = [];
    const prompt: AgentSession["prompt"] = async function (_text, options) {
        seen.push(options?.streamingBehavior);
    };
    const ctx = {
        hasUI: false,
        cwd: process.cwd(),
        isProjectTrusted: () => false,
        model: undefined,
        ui: { notify() {}, getEditorComponent: () => undefined, setEditorComponent: () => {} },
    };
    const recorded = new Map<string, unknown[]>();
    const on: Pick<ExtensionAPI, "on">["on"] = (event, handler) => {
        const list = recorded.get(event) ?? [];
        list.push(handler);
        recorded.set(event, list);

        return () => {};
    };
    const pi: Parameters<typeof piKeymap>[0] = {
        on,
        getThinkingLevel: () => "medium",
        setThinkingLevel: () => {},
    };

    type RecordedHandler = (event: { type: string }, context: typeof ctx) => Promise<void> | void;
    const isRecordedHandler = (value: unknown): value is RecordedHandler =>
        typeof value === "function";

    const emit = async (event: string): Promise<void> => {
        for (const handler of recorded.get(event) ?? []) {
            if (isRecordedHandler(handler)) await handler({ type: event }, ctx);
        }
    };

    try {
        Object.defineProperty(agentPrototype, "prompt", { ...promptDescriptor, value: prompt });
        piKeymap(pi);
        await emit("session_start");
        await emit("session_shutdown");
        await emit("session_start");
        await agentPrototype.prompt("hi", { streamingBehavior: "steer" });
        assert.equal(seen.at(-1), "followUp");
    } finally {
        await emit("session_shutdown");
        restoreProperty(agentPrototype, "prompt", promptDescriptor);
    }
});
