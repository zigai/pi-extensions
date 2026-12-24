import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { compileTypedCommandDefinition } from "../compiler.ts";
import { normalizeSkillArguments } from "./argument-normalizer.ts";
import { createDefinitionDiagnostic } from "../diagnostics.ts";
import { typedSkillDiagnostics } from "./diagnostics.ts";
import { parseSkillMarkdown, tryParseSimpleFlatFrontmatter } from "./frontmatter.ts";
import { PLACEHOLDER_PATTERN } from "./prompt.ts";
import type {
    FlatArgumentDefinitions,
    ReadTypedSkillMetadataOptions,
    ReadTypedSkillMetadataResult,
    SkillArgumentDiagnostic,
    TypedSkillMetadata,
} from "./types.ts";

function validateSkillPlaceholders(
    body: string,
    args: FlatArgumentDefinitions,
): SkillArgumentDiagnostic[] {
    const diagnostics: SkillArgumentDiagnostic[] = [];
    const names = Object.keys(args);
    PLACEHOLDER_PATTERN.lastIndex = 0;
    for (const match of body.matchAll(PLACEHOLDER_PATTERN)) {
        const path = match[1];
        if (path === undefined) {
            continue;
        }

        const valid =
            Object.hasOwn(args, path) || names.some((name) => name.startsWith(`${path}.`));
        if (!valid) {
            diagnostics.push(
                createDefinitionDiagnostic({
                    code: "skill.body.placeholder.unknown",
                    message: `body: unknown argument placeholder {args.${path}}`,
                    path: ["body", "args", path],
                }),
            );
        }
    }

    return diagnostics;
}

function fileReadErrorCode(cause: unknown): string | undefined {
    if (typeof cause !== "object" || cause === null || !("code" in cause)) {
        return undefined;
    }

    if (typeof cause.code === "string") {
        return cause.code;
    }

    return undefined;
}

function fileReadErrorMessage(cause: unknown): string {
    const code = fileReadErrorCode(cause);
    if (code !== undefined) {
        return `failed to read typed arguments (${code})`;
    }

    return "failed to read typed arguments";
}

type CachedSkillMetadata = {
    readonly version: string;
    readonly result: ReadTypedSkillMetadataResult;
};

const MAX_METADATA_CACHE_ENTRIES = 256;
const metadataCache = new Map<string, CachedSkillMetadata>();

function setCachedMetadata(key: string, entry: CachedSkillMetadata): void {
    if (metadataCache.has(key)) metadataCache.delete(key);
    metadataCache.set(key, entry);

    while (metadataCache.size > MAX_METADATA_CACHE_ENTRIES) {
        const oldest = metadataCache.keys().next();
        if (oldest.done === true) break;

        metadataCache.delete(oldest.value);
    }
}

const HEADER_PROBE_BYTES = 4096;
const HEADER_FRONTMATTER_PATTERN = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/;

function readFrontmatterHeaderChunk(filePath: string) {
    const fd = openSync(filePath, "r");

    try {
        const buffer = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
        const bytesRead = readSync(fd, buffer, 0, HEADER_PROBE_BYTES, 0);
        return {
            chunk: buffer.toString("utf8", 0, bytesRead),
            complete: bytesRead < HEADER_PROBE_BYTES,
        };
    } finally {
        closeSync(fd);
    }
}

function readTypedSkillMetadataUncached(
    filePath: string,
    options: ReadTypedSkillMetadataOptions,
): ReadTypedSkillMetadataResult {
    let content: string;

    try {
        const header = readFrontmatterHeaderChunk(filePath);
        if (!header.chunk.startsWith("---")) {
            return { status: "absent" };
        }

        const headerMatch = HEADER_FRONTMATTER_PATTERN.exec(header.chunk);
        if (headerMatch !== null) {
            const yamlText = headerMatch[1] ?? "";
            if (tryParseSimpleFlatFrontmatter(yamlText) !== undefined) {
                return { status: "absent" };
            }
        }

        if (header.complete) {
            content = header.chunk;
        } else {
            content = readFileSync(filePath, "utf8");
        }
    } catch (cause: unknown) {
        return {
            status: "invalid",
            diagnostics: typedSkillDiagnostics(options.fallbackName ?? "unknown", filePath, [
                createDefinitionDiagnostic({
                    code: "skill.arguments.read_failed",
                    message: fileReadErrorMessage(cause),
                    path: [],
                }),
            ]),
        };
    }

    const parsedSkill = parseSkillMarkdown(content);
    if (parsedSkill.status === "invalid") {
        const diagnosticName = options.fallbackName ?? "unknown";
        return {
            status: "invalid",
            diagnostics: typedSkillDiagnostics(diagnosticName, filePath, parsedSkill.diagnostics),
        };
    }

    const { frontmatter, body } = parsedSkill;
    if (frontmatter.name === undefined || frontmatter.description === undefined) {
        return { status: "absent" };
    }

    const rawArguments = frontmatter.arguments;
    if (rawArguments === undefined) {
        return { status: "absent" };
    }

    const { args, diagnostics } = normalizeSkillArguments(rawArguments);
    const allDiagnostics = [...diagnostics, ...validateSkillPlaceholders(body, args)];
    if (allDiagnostics.length > 0) {
        return {
            status: "invalid",
            diagnostics: typedSkillDiagnostics(frontmatter.name, filePath, allDiagnostics),
        };
    }

    if (Object.keys(args).length === 0) {
        return {
            status: "invalid",
            diagnostics: typedSkillDiagnostics(frontmatter.name, filePath, [
                createDefinitionDiagnostic({
                    code: "skill.arguments.empty",
                    message: "arguments must define at least one argument",
                    path: ["arguments"],
                }),
            ]),
        };
    }

    const compiled = compileTypedCommandDefinition({
        name: `skill:${frontmatter.name}`,
        description: frontmatter.description,
        args,
    });
    if (!compiled.ok) {
        return {
            status: "invalid",
            diagnostics: typedSkillDiagnostics(frontmatter.name, filePath, compiled.diagnostics),
        };
    }

    const formTitle = frontmatter.formTitle;
    const metadata: TypedSkillMetadata = {
        name: frontmatter.name,
        description: frontmatter.description,
        filePath,
        baseDir: dirname(filePath),
        body,
        args: compiled.command.args,
    };
    if (formTitle !== undefined) {
        metadata.formTitle = formTitle;
    }

    if (frontmatter.metadata?.ghostText !== undefined) {
        metadata.ghostText = frontmatter.metadata.ghostText;
    }

    return { status: "ok", metadata };
}

export function readTypedSkillMetadataResult(
    filePath: string,
    options: ReadTypedSkillMetadataOptions = {},
): ReadTypedSkillMetadataResult {
    const cacheKey = `${filePath}\0${options.fallbackName ?? ""}`;
    let fileVersion: string | undefined;

    try {
        const stats = statSync(filePath);
        fileVersion = `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;

        const cached = metadataCache.get(cacheKey);
        if (cached?.version === fileVersion) {
            return cached.result;
        }
    } catch {
        metadataCache.delete(cacheKey);
    }

    const result = readTypedSkillMetadataUncached(filePath, options);
    if (fileVersion !== undefined) {
        setCachedMetadata(cacheKey, { version: fileVersion, result });
    }

    return result;
}
