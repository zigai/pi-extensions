import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    ModelSelectorComponent,
    type SessionShutdownEvent,
    type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { SelectList, SettingsList, TuiAltScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, test } from "vitest";

import piMouseExtension, { type PiMouseContext } from "../src/index.ts";

type StartHandler = (event: SessionStartEvent, ctx: PiMouseContext) => void | Promise<void>;

type ShutdownHandler = (event: SessionShutdownEvent, ctx: PiMouseContext) => void | Promise<void>;

let testDirectory: string;
let previousAgentDir: string | undefined;

beforeEach(async () => {
    testDirectory = await mkdtemp(path.join(tmpdir(), "pi-mouse-lifecycle-"));
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(testDirectory, "agent");
});

afterEach(async () => {
    if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
    } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }

    await rm(testDirectory, { recursive: true, force: true });
});

async function writeSettings(settings: Record<string, boolean>): Promise<void> {
    const directory = path.join(testDirectory, "agent", "extension-settings");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "pi-mouse.json"), JSON.stringify(settings), "utf8");
}

function createSession() {
    const startHandlers: StartHandler[] = [];
    const shutdownHandlers: ShutdownHandler[] = [];

    function on(event: "session_start", handler: StartHandler): void;
    function on(event: "session_shutdown", handler: ShutdownHandler): void;
    function on(
        ...args: ["session_start", StartHandler] | ["session_shutdown", ShutdownHandler]
    ): void {
        if (args[0] === "session_start") {
            startHandlers.push(args[1]);
        } else {
            shutdownHandlers.push(args[1]);
        }
    }

    const notifications: string[] = [];
    const context: PiMouseContext = {
        cwd: testDirectory,
        hasUI: true,
        isProjectTrusted: () => true,
        ui: {
            notify(message: string): void {
                notifications.push(message);
            },
            setWidget(): void {},
        },
    };
    piMouseExtension({ on });

    return {
        notifications,
        async start(): Promise<void> {
            const event: SessionStartEvent = { type: "session_start", reason: "startup" };
            for (const handler of startHandlers) await handler(event, context);
        },
        async shutdown(): Promise<void> {
            const event: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
            for (const handler of shutdownHandlers) await handler(event, context);
        },
    };
}

function menuMethods() {
    return [
        Object.getOwnPropertyDescriptor(SelectList.prototype, "render"),
        Object.getOwnPropertyDescriptor(SettingsList.prototype, "render"),
        Object.getOwnPropertyDescriptor(ModelSelectorComponent.prototype, "handleMouse"),
    ];
}

function multiplexerMethod() {
    return Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "beforeTerminalStart");
}

function assertAllPatched(original: ReturnType<typeof menuMethods>): void {
    for (const [index, method] of menuMethods().entries()) {
        assert.notDeepEqual(method, original[index]);
    }
}

test("patches on session start and restores Pi on shutdown", async () => {
    const menus = menuMethods();
    const multiplexer = multiplexerMethod();
    const session = createSession();
    assert.deepEqual(menuMethods(), menus);
    await session.start();
    try {
        assertAllPatched(menus);
        assert.notDeepEqual(multiplexerMethod(), multiplexer);
    } finally {
        await session.shutdown();
    }

    assert.deepEqual(menuMethods(), menus);
    assert.deepEqual(multiplexerMethod(), multiplexer);
    assert.deepEqual(session.notifications, []);
});

test("each feature setting controls only its own patches", async () => {
    const menus = menuMethods();
    const multiplexer = multiplexerMethod();
    const session = createSession();

    try {
        await writeSettings({ interactiveMenus: false });
        await session.start();
        assert.deepEqual(menuMethods(), menus);
        assert.notDeepEqual(multiplexerMethod(), multiplexer);
        await writeSettings({ multiplexerAllMotionMouse: false });
        await session.start();
        assertAllPatched(menus);
        assert.deepEqual(multiplexerMethod(), multiplexer);
    } finally {
        await session.shutdown();
    }
});

test("a restart with the extension disabled removes earlier patches", async () => {
    const menus = menuMethods();
    const multiplexer = multiplexerMethod();
    const session = createSession();

    try {
        await session.start();
        await writeSettings({ enabled: false });
        await session.start();
        assert.deepEqual(menuMethods(), menus);
        assert.deepEqual(multiplexerMethod(), multiplexer);
    } finally {
        await session.shutdown();
    }
});
