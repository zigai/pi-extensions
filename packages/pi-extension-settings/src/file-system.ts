import { randomUUID } from "node:crypto";
import {
    chmodSync,
    closeSync,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { chmod, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

type WriteStatus = "created" | "unchanged" | "updated";

function hasErrorCode(cause: Error): cause is Error & { readonly code: string } {
    return "code" in cause && typeof cause.code === "string";
}

function errorCode(cause: Error): string | undefined {
    if (hasErrorCode(cause)) return cause.code;
    return undefined;
}

export function readTextIfPresentSync(path: string): string | undefined {
    try {
        return readFileSync(path, "utf8");
    } catch (cause: unknown) {
        if (cause instanceof Error && errorCode(cause) === "ENOENT") return undefined;
        throw cause;
    }
}

export async function readTextIfPresent(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, "utf8");
    } catch (cause: unknown) {
        if (cause instanceof Error && errorCode(cause) === "ENOENT") return undefined;
        throw cause;
    }
}

/** Produce content only for a missing destination, then atomically publish without clobbering. */
export function writeTextIfMissing(
    path: string,
    produceContent: () => string,
    mode = 0o600,
): WriteStatus {
    // Avoid directory writes for existing entries, including dangling symlinks. The hard link
    // below still provides no-clobber publication if another writer wins after this check.
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return "unchanged";

    const directory = dirname(path);
    const temporaryPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);

    try {
        mkdirSync(directory, { recursive: true });
        writeFileSync(temporaryPath, produceContent(), { encoding: "utf8", flag: "wx", mode });

        try {
            linkSync(temporaryPath, path);
            return "created";
        } catch (cause: unknown) {
            if (cause instanceof Error && errorCode(cause) === "EEXIST") return "unchanged";
            throw cause;
        }
    } finally {
        try {
            rmSync(temporaryPath, { force: true });
        } catch {
            // Cleanup must not mask the write result.
        }
    }
}

export function writeTextAtomicallySync(
    path: string,
    content: string,
    defaultMode = 0o644,
): WriteStatus {
    const current = readTextIfPresentSync(path);
    if (current === content) return "unchanged";

    let mode = defaultMode;
    try {
        mode = statSync(path).mode & 0o777;
    } catch (cause: unknown) {
        if (!(cause instanceof Error) || errorCode(cause) !== "ENOENT") throw cause;
    }

    const directory = dirname(path);
    const temporaryPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);

    try {
        mkdirSync(directory, { recursive: true });
        const fd = openSync(temporaryPath, "wx", mode);
        try {
            writeFileSync(fd, content, { encoding: "utf8" });
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }

        chmodSync(temporaryPath, mode);
        renameSync(temporaryPath, path);

        return current === undefined ? "created" : "updated";
    } finally {
        try {
            rmSync(temporaryPath, { force: true });
        } catch {
            // Cleanup must not mask the write result.
        }
    }
}

export async function resolveFileIdentity(path: string): Promise<string> {
    const resolved = resolve(path);

    try {
        return await realpath(resolved);
    } catch (cause: unknown) {
        const code = cause instanceof Error ? errorCode(cause) : undefined;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw cause;

        try {
            return join(await realpath(dirname(resolved)), basename(resolved));
        } catch (parentCause: unknown) {
            const parentCode = parentCause instanceof Error ? errorCode(parentCause) : undefined;
            if (parentCode === "ENOENT" || parentCode === "ENOTDIR") return resolved;
            throw parentCause;
        }
    }
}

/** Atomically replace complete content while preserving an existing file's permission mode. */
export async function writeTextAtomically(
    path: string,
    content: string,
    defaultMode = 0o600,
    assertBeforeCommit?: () => void,
): Promise<void> {
    let mode = defaultMode;

    try {
        mode = (await stat(path)).mode & 0o777;
    } catch (cause: unknown) {
        if (!(cause instanceof Error) || errorCode(cause) !== "ENOENT") throw cause;
    }

    const directory = dirname(path);
    const temporaryPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);

    await mkdir(directory, { recursive: true });

    try {
        const handle = await open(temporaryPath, "wx", mode);
        try {
            await handle.writeFile(content, { encoding: "utf8" });
            await handle.sync();
        } finally {
            await handle.close();
        }

        await chmod(temporaryPath, mode);
        assertBeforeCommit?.();
        await rename(temporaryPath, path);
    } finally {
        try {
            await rm(temporaryPath, { force: true });
        } catch {
            // Cleanup must not mask the write result.
        }
    }
}
