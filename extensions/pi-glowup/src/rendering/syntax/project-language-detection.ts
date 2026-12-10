import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { syntaxLanguageFromPath, type SyntaxLanguage } from "./language.ts";

const DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_FILES = 10_000;
const DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_DIRECTORIES = 2_000;
const DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_MS = 150;
const PROJECT_LANGUAGE_SCAN_CONCURRENCY = 16;

const IGNORED_PROJECT_LANGUAGE_DIRECTORIES = new Set([
    ".cache",
    ".git",
    ".hg",
    ".mypy_cache",
    ".next",
    ".nuxt",
    ".pytest_cache",
    ".ruff_cache",
    ".svn",
    ".tox",
    ".turbo",
    ".venv",
    "__pycache__",
    "build",
    "coverage",
    "dist",
    "env",
    "node_modules",
    "out",
    "target",
    "vendor",
    "venv",
]);

export type ProjectLanguageDetectionStoppedReason = "directory-limit" | "file-limit" | "time-limit";

export type ProjectLanguageDetectionOptions = {
    readonly maxFiles?: number;
    readonly maxDirectories?: number;
    readonly maxMillis?: number;

    /** Stops the scan before the next directory batch; the partial result is meant to be discarded. */
    readonly isCancelled?: () => boolean;
};

export type ProjectLanguageDetectionResult = {
    readonly languages: readonly SyntaxLanguage[];
    readonly scannedFiles: number;
    readonly scannedDirectories: number;
    readonly readErrors: number;
    readonly stoppedReason?: ProjectLanguageDetectionStoppedReason;
};

/** Infers Shiki languages from project filenames without reading file contents. */
export async function detectProjectSyntaxLanguages(
    cwd: string,
    options: ProjectLanguageDetectionOptions = {},
): Promise<ProjectLanguageDetectionResult> {
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_FILES;
    const maxDirectories = options.maxDirectories ?? DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_DIRECTORIES;
    const maxMillis = options.maxMillis ?? DEFAULT_MAX_PROJECT_LANGUAGE_SCAN_MS;
    const startedAtMs = Date.now();
    const languages = new Set<SyntaxLanguage>();
    const pendingDirectories = [path.resolve(cwd)];
    let nextDirectoryIndex = 0;
    let scannedFiles = 0;
    let scannedDirectories = 0;
    let readErrors = 0;
    let stoppedReason: ProjectLanguageDetectionStoppedReason | undefined;

    while (stoppedReason === undefined && nextDirectoryIndex < pendingDirectories.length) {
        if (options.isCancelled?.() === true) break;

        if (Date.now() - startedAtMs > maxMillis) {
            stoppedReason = "time-limit";
            break;
        }

        if (scannedDirectories >= maxDirectories) {
            stoppedReason = "directory-limit";
            break;
        }

        // Read batches concurrently, but apply them in queue order so limits stop where a
        // sequential scan would.
        const batchSize = Math.min(
            PROJECT_LANGUAGE_SCAN_CONCURRENCY,
            maxDirectories - scannedDirectories,
            pendingDirectories.length - nextDirectoryIndex,
        );
        const batch = pendingDirectories.slice(nextDirectoryIndex, nextDirectoryIndex + batchSize);
        nextDirectoryIndex += batch.length;

        const listings = await Promise.all(batch.map(readDirectoryEntries));
        for (const [batchIndex, entries] of listings.entries()) {
            const directory = batch[batchIndex];
            if (directory === undefined) {
                break;
            }

            scannedDirectories += 1;

            if (entries === undefined) {
                readErrors += 1;
                continue;
            }

            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (!shouldIgnoreProjectDirectory(entry.name)) {
                        pendingDirectories.push(path.join(directory, entry.name));
                    }
                    continue;
                }

                scannedFiles += 1;

                const language = syntaxLanguageFromPath(entry.name);
                if (language !== undefined && language !== "text") {
                    languages.add(language);
                }

                if (scannedFiles >= maxFiles) {
                    stoppedReason = "file-limit";
                    break;
                }
            }

            if (stoppedReason !== undefined) {
                break;
            }
        }
    }

    const result = {
        languages: [...languages].sort(),
        scannedFiles,
        scannedDirectories,
        readErrors,
    } satisfies ProjectLanguageDetectionResult;
    if (stoppedReason === undefined) {
        return result;
    }

    return { ...result, stoppedReason };
}

async function readDirectoryEntries(directory: string): Promise<Dirent[] | undefined> {
    try {
        return await readdir(directory, { withFileTypes: true });
    } catch {
        return undefined;
    }
}

function shouldIgnoreProjectDirectory(name: string): boolean {
    return IGNORED_PROJECT_LANGUAGE_DIRECTORIES.has(name.toLowerCase());
}
