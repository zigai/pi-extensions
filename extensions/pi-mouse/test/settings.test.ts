import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "vitest";

import { loadPiMouseSettings } from "../src/settings.ts";

const DEFAULTS = { enabled: true, multiplexerAllMotionMouse: true, interactiveMenus: true };

let testDirectory: string;
let cwd: string;
let globalPath: string;
let projectPath: string;
let previousAgentDir: string | undefined;

beforeEach(async () => {
    testDirectory = await mkdtemp(path.join(tmpdir(), "pi-mouse-settings-"));
    cwd = path.join(testDirectory, "project");
    const agentDir = path.join(testDirectory, "agent");
    globalPath = path.join(agentDir, "extension-settings", "pi-mouse.json");
    projectPath = path.join(cwd, ".pi", "extension-settings", "pi-mouse.json");
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
    if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
    } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }

    await rm(testDirectory, { recursive: true, force: true });
});

async function writeSettings(file: string, content: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
}

function load(projectTrusted: boolean) {
    return loadPiMouseSettings({ cwd, isProjectTrusted: () => projectTrusted });
}

test("resolves every feature as enabled when no settings file exists", () => {
    const loaded = load(true);
    assert.deepEqual(loaded.settings, DEFAULTS);
    assert.deepEqual(loaded.diagnostics, []);
});

test("applies global settings and then only trusted project overrides", async () => {
    await writeSettings(globalPath, JSON.stringify({ interactiveMenus: false }));
    await writeSettings(projectPath, JSON.stringify({ multiplexerAllMotionMouse: false }));
    assert.deepEqual(load(false).settings, { ...DEFAULTS, interactiveMenus: false });
    assert.deepEqual(load(true).settings, {
        ...DEFAULTS,
        interactiveMenus: false,
        multiplexerAllMotionMouse: false,
    });
});

test("reports an invalid layer without its values and leaves the file untouched", async () => {
    const invalid = JSON.stringify({ interactiveMenus: "secret-value" });
    await writeSettings(globalPath, invalid);

    const loaded = load(false);
    assert.deepEqual(loaded.settings, DEFAULTS);
    assert.equal(loaded.diagnostics.length > 0, true);
    assert.equal(
        loaded.diagnostics.some((diagnostic) => diagnostic.message.includes("secret-value")),
        false,
    );
    assert.equal(await readFile(globalPath, "utf8"), invalid);
});
