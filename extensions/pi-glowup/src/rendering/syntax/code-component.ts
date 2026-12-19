import type { Component } from "@earendil-works/pi-tui";
import { observeHighlightComponentRender } from "../../diagnostics/highlight-requests.ts";
import { normalizeSyntaxLanguage, syntaxLanguageFromFile } from "./language.ts";
import {
    cachedSyntaxCode,
    highlightSyntaxCode,
    highlightSyntaxCodeAsync,
    observeSyntaxHighlightSource,
    scheduleSyntaxLanguageLoad,
    type SyntaxHighlightOptions,
} from "./highlighter.ts";

export type CodeOutputSyntax = {
    readonly language?: string;
    readonly path?: string;
    readonly cache?: boolean | undefined;
    readonly persist?: boolean | undefined;
    readonly invalidate?: (() => void) | undefined;
};

const MAX_STRUCTURED_OUTPUT_DETECTION_CHARS = 64 * 1024;

export function renderSyntaxComponent(
    component: Component,
    invalidate: () => void,
    width: number,
): readonly string[] {
    return observeHighlightComponentRender(component, invalidate, width);
}

/** Highlights code-like output when a language or path is known; otherwise returns normalized plain lines. */
export function highlightCodeOutput(text: string, syntax: CodeOutputSyntax | undefined): string[] {
    const language = syntax?.language ?? syntaxLanguageFromFile(syntax?.path, text);
    return highlightSyntaxCode(text, language, {
        cache: syntax?.cache,
        persist: syntax?.persist,
        invalidate: syntax?.invalidate,
    });
}

export function cachedCodeOutput(text: string, syntax: CodeOutputSyntax): string[] | undefined {
    const language = syntax.language ?? syntaxLanguageFromFile(syntax.path, text);
    return cachedSyntaxCode(text, language, { cache: syntax.cache, invalidate: syntax.invalidate });
}

export function scheduleCodeOutputSyntaxLoad(
    syntax: CodeOutputSyntax | undefined,
    invalidate: (() => void) | undefined,
    content?: string,
    current?: () => boolean,
    options?: Pick<SyntaxHighlightOptions, "invalidateOnComplete">,
): void {
    if (invalidate === undefined) {
        return;
    }

    let isCurrent = current;
    if (isCurrent === undefined && content !== undefined)
        isCurrent = observeSyntaxHighlightSource(content, invalidate);

    const language = syntax?.language ?? syntaxLanguageFromFile(syntax?.path, content);
    const normalizedLanguage = normalizeSyntaxLanguage(language);
    if (normalizedLanguage === undefined || normalizedLanguage === "text") {
        return;
    }

    if (isCurrent !== undefined && !isCurrent()) return;

    scheduleSyntaxLanguageLoad(normalizedLanguage, invalidate, content, {
        cache: syntax?.cache,
        persist: syntax?.persist,
        ...options,
    });

    if (content !== undefined)
        void highlightSyntaxCodeAsync(content, normalizedLanguage, {
            invalidate,
            cache: syntax?.cache,
            persist: syntax?.persist,
            ...options,
        });
}

/** Detects small structured third-party output that is safe and useful to syntax-highlight. */
export function detectStructuredOutputLanguage(text: string | undefined): string | undefined {
    if (text === undefined || text.length > MAX_STRUCTURED_OUTPUT_DETECTION_CHARS) {
        return undefined;
    }

    const trimmed = text.trim();
    if (trimmed.length === 0) {
        return undefined;
    }

    if (looksLikeJson(trimmed)) {
        return "json";
    }

    if (looksLikeXml(trimmed)) {
        return trimmed.startsWith("<html") || trimmed.includes("<body") ? "html" : "xml";
    }

    if (looksLikeShellSnippet(trimmed)) {
        return "bash";
    }

    return undefined;
}

function looksLikeJson(text: string): boolean {
    if (
        !(
            (text.startsWith("{") && text.endsWith("}")) ||
            (text.startsWith("[") && text.endsWith("]"))
        )
    ) {
        return false;
    }

    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

function looksLikeXml(text: string): boolean {
    return /^<\??[A-Za-z][\s\S]*>$/.test(text) && /<\/?[A-Za-z][^>]*>/.test(text);
}

const NON_SHELL_LOG_LINE =
    /^\s*(?:npm\s+(?:notice|warn|info|http|sill|verb|error|timing)\b|ERR!|fatal:|warning:|node\s+v\d|[A-Za-z][\w.-]*:(?:\s|$))/iu;

function looksLikeShellSnippet(text: string): boolean {
    const firstLine = text.split("\n", 1)[0] ?? "";
    if (NON_SHELL_LOG_LINE.test(firstLine)) return false;
    return /^\s*(?:[$#]\s+)?(?:npm|pnpm|yarn|bun|node|python|python3|git|rg|grep|find|sed|awk|curl|mkdir|rm|cp|mv|cat|ls|cd)(?=$|[\t ]+(?![\t ]|ERR!(?:\s|$)|error\b))/u.test(
        firstLine,
    );
}
