import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Marked, type Token, type Tokens } from "@earendil-works/pi-tui";

const markdown = new Marked();
const PATH =
    /(?<![\p{L}\p{N}_.~/:\\@-])(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)?[\p{L}\p{N}_.@+-]+(?:[\\/][\p{L}\p{N}_.@+-]+)*(?::\d+(?::\d+)?)?(?![\p{L}\p{N}_/\\@-])/gu;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const CACHE_TTL_MS = 2_000;
const MAX_EXISTS_CACHE_ENTRIES = 512;
const MAX_RESULT_CACHE_ENTRIES = 64;

type CachedExists = {
    readonly uri: string | undefined;
    readonly expiresAt: number;
};

type CachedResult = {
    readonly output: string;
    readonly expiresAt: number;
};

const existsCache = new Map<string, CachedExists>();
const resultCache = new Map<string, CachedResult>();

function setBounded<Key, Value>(cache: Map<Key, Value>, key: Key, value: Value, max: number): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);

    while (cache.size > max) {
        const oldest = cache.keys().next();
        if (oldest.done === true) break;

        cache.delete(oldest.value);
    }
}

function cachedFileUri(absolute: string, now: number): string | undefined {
    const cached = existsCache.get(absolute);
    if (cached !== undefined && cached.expiresAt > now) {
        return cached.uri;
    }

    let uri: string | undefined;
    if (existsSync(absolute)) {
        uri = pathToFileURL(absolute).href.replaceAll("(", "%28").replaceAll(")", "%29");
    }

    setBounded(
        existsCache,
        absolute,
        { uri, expiresAt: now + CACHE_TTL_MS },
        MAX_EXISTS_CACHE_ENTRIES,
    );

    return uri;
}

type InlineOrBlock = Tokens.Table | Tokens.List | Tokens.Link | Tokens.Codespan;

function isToken<T extends InlineOrBlock["type"]>(
    token: Token,
    type: T,
): token is Extract<InlineOrBlock, { type: T }> {
    return token.type === type;
}

export function linkFiles(source: string): string {
    if (!source.includes("/") && !source.includes("\\") && !source.includes(".")) return source;

    const now = Date.now();
    const cwd = process.cwd();
    const cacheKey = `${cwd}\0${source}`;
    const cachedResult = resultCache.get(cacheKey);
    if (cachedResult !== undefined && cachedResult.expiresAt > now) {
        return cachedResult.output;
    }

    const targets = new Map<string, string | undefined>();
    let cachedHomedir: string | undefined;

    function target(value: string): string | undefined {
        const path = value.replace(/:\d+(?::\d+)?$/u, "");
        const hasSeparator = path.includes("/") || path.includes("\\");
        if (!hasSeparator && !/\.[\p{L}\p{N}]+$/u.test(path)) return undefined;
        if (!WINDOWS_DRIVE_PATH.test(path) && /^(?:\/\/|[a-z][\w+.-]*:)|\p{Cc}/iu.test(path))
            return undefined;
        if (targets.has(path)) return targets.get(path);

        let absolute: string;
        if (path.startsWith("~/") || path.startsWith("~\\")) {
            cachedHomedir ??= homedir();
            absolute = resolve(cachedHomedir, path.slice(2));
        } else {
            absolute = resolve(cwd, path);
        }

        const uri = cachedFileUri(absolute, now);
        targets.set(path, uri);

        return uri;
    }

    function rewrite(raw: string, tokens: readonly Token[]): string {
        function render(token: Token): string {
            const { raw } = token;
            if (isToken(token, "table"))
                return rewrite(
                    raw,
                    [token.header, ...token.rows].flatMap((row) =>
                        row.flatMap((cell) => cell.tokens),
                    ),
                );

            if (isToken(token, "list")) return rewrite(raw, token.items);

            if (isToken(token, "link")) {
                const href = token.href;
                if (!raw.endsWith(`](${href})`)) return raw;

                const uri = target(href);
                if (uri === undefined) return raw;
                return raw.slice(0, -href.length - 1) + uri + ")";
            }

            if (token.type === "image" || token.type === "html") return raw;
            if ("tokens" in token && token.tokens) return rewrite(raw, token.tokens);

            if (isToken(token, "codespan")) {
                const uri = target(token.text);
                if (uri !== undefined) return `[${raw}](${uri})`;
            }

            if (token.type !== "text") return raw;
            return raw.replace(PATH, (match) => {
                const label = match.replace(/[.,]+$/u, "");
                const uri = target(label);
                if (uri === undefined) return match;
                return `[${label.replaceAll("_", "\\_")}](${uri})${match.slice(label.length)}`;
            });
        }

        let start = 0;
        let result = "";
        for (const token of tokens) {
            const index = raw.indexOf(token.raw, start);
            if (index < 0) return raw;

            result += raw.slice(start, index) + render(token);
            start = index + token.raw.length;
        }

        return result + raw.slice(start);
    }

    const output = rewrite(source, markdown.lexer(source));
    setBounded(
        resultCache,
        cacheKey,
        { output, expiresAt: now + CACHE_TTL_MS },
        MAX_RESULT_CACHE_ENTRIES,
    );

    return output;
}
