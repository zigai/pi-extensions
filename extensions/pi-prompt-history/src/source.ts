import type { Dirent } from "node:fs";
import { open, readdir, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
    extract,
    parseTranscript,
    ProjectIdentity,
    parseSessionHeader,
    type Occurrence,
    type Scope,
    type SessionHeader,
} from "./search.ts";

const headerChunkBytes = 4096;

async function readFirstLine(handle: FileHandle): Promise<string> {
    let buffered = Buffer.alloc(0);
    let start = 0;
    for (;;) {
        const newline = buffered.indexOf(0x0a, start);
        if (newline >= 0) {
            const line = buffered.toString("utf8", start, newline);
            if (line.trim()) return line;

            start = newline + 1;
            continue;
        }

        const chunk = Buffer.allocUnsafe(Math.max(headerChunkBytes, buffered.length));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, buffered.length);
        if (bytesRead === 0) return buffered.toString("utf8", start);

        buffered = Buffer.concat([buffered, chunk.subarray(0, bytesRead)]);
    }
}

async function readHeader(path: string): Promise<SessionHeader> {
    const handle = await open(path, "r");
    try {
        return parseSessionHeader(await readFirstLine(handle));
    } finally {
        await handle.close();
    }
}

export interface SearchSnapshot {
    rows: Occurrence[];
    loading: boolean;
    failures: number;
    storageUnavailable: boolean;
}

export interface SearchSourceOptions {
    root: string;
    session: string;
    cwd: string;
    sessionCwd?: string;
    live: () => readonly unknown[];
}

/** A fresh scan per scope/open avoids stale mtime/size caches, including same-size rewrites. */
export class HistorySource {
    private generation = 0;
    private abort: AbortController | undefined;
    private refresh: (() => void) | undefined;
    private progressTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly projects = new ProjectIdentity();
    private readonly options: SearchSourceOptions;

    constructor(options: SearchSourceOptions) {
        this.options = options;
    }

    cancel(): void {
        this.generation++;
        this.abort?.abort();
        clearTimeout(this.progressTimer);
        this.progressTimer = undefined;
        this.refresh = undefined;
    }

    refreshLive(): void {
        this.refresh?.();
    }

    async scan(scope: Scope, update: (snapshot: SearchSnapshot) => void): Promise<void> {
        this.cancel();

        const abort = new AbortController();
        this.abort = abort;

        const generation = this.generation;
        const active = () => generation === this.generation;
        const { session, cwd, live, root } = this.options;
        const sessionCwd = this.options.sessionCwd ?? cwd;
        let includeLive = scope !== "project";
        const liveRows = () => {
            if (!includeLive) return [];
            return extract(live(), session, sessionCwd);
        };
        const state: SearchSnapshot = {
            rows: liveRows(),
            loading: scope !== "session",
            failures: 0,
            storageUnavailable: false,
        };
        let pendingFiles = 0;
        const publish = () => {
            clearTimeout(this.progressTimer);
            this.progressTimer = undefined;
            pendingFiles = 0;

            if (active()) update({ ...state, rows: [...state.rows] });
        };

        // Bound repaint/index work without waiting for the entire scan. Initial, live, and final
        // snapshots remain immediate; cancellation clears the owned timer as well as pending reads.
        const progress = () => {
            if (!active()) return;

            pendingFiles++;
            if (pendingFiles >= 32) publish();
            else this.progressTimer ??= setTimeout(publish, 32);
        };

        this.refresh = () => {
            state.rows = state.rows.filter((row) => row.session !== session).concat(liveRows());
            publish();
        };
        publish();

        if (scope === "session") return;

        let project: string | undefined;
        if (scope === "project") project = await this.projects.resolve(cwd);

        if (scope === "project") {
            includeLive = (await this.projects.resolve(sessionCwd)) === project;

            if (!active()) return;

            this.refreshLive();
        }

        if (!active()) return;

        const visit = async (directory: string, isRoot: boolean): Promise<void> => {
            if (!active()) return;

            let files: Dirent[];
            try {
                files = await readdir(directory, { withFileTypes: true });
            } catch {
                state.failures++;
                if (isRoot) state.storageUnavailable = true;
                progress();

                return;
            }

            // Four workers bound parsing and Git subprocess concurrency; symlinks are not traversed.
            let next = 0;
            const worker = async () => {
                while (active()) {
                    const file = files.at(next++);
                    if (file === undefined) return;

                    const path = join(directory, file.name);

                    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
                    try {
                        // A transcript has one header/cwd: check its project before reading the body.
                        let included = true;
                        if (scope === "project") {
                            const header = await readHeader(path);

                            if (!active()) return;

                            included = (await this.projects.resolve(header.cwd)) === project;

                            if (!active()) return;
                        }

                        if (included) {
                            const rows = parseTranscript(
                                await readFile(path, { encoding: "utf8", signal: abort.signal }),
                            );

                            if (!active()) return;

                            for (const row of rows) {
                                // live getEntries includes all saved branches
                                if (row.session !== session) state.rows.push(row);
                            }
                        }
                    } catch {
                        state.failures++;
                    }

                    progress();
                }
            };

            // Directories are visited serially to keep the bound global rather than per directory.
            if (isRoot) {
                for (const file of files) {
                    if (!active()) return;
                    if (file.isDirectory()) await visit(join(directory, file.name), false);
                }

                files = files.filter((file) => !file.isDirectory());
            }

            await Promise.all(Array.from({ length: 4 }, worker));
        };

        try {
            await visit(root, true);
        } catch {
            state.storageUnavailable = true;
            state.failures++;
        }

        if (!active()) return;

        // Refresh unsaved messages that arrived during discovery, without duplicating saved occurrences.
        state.rows = state.rows.filter((row) => row.session !== session).concat(liveRows());
        state.loading = false;
        publish();
    }
}
