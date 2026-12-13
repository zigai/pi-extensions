import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Marked, type Token, type Tokens } from "@earendil-works/pi-tui";

const markdown = new Marked();
const PATH =
    /(?<![\p{L}\p{N}_.~/:@-])(?:~\/|\.{1,2}\/|\/)?[\p{L}\p{N}_.@+-]+(?:\/[\p{L}\p{N}_.@+-]+)*(?::\d+(?::\d+)?)?(?![\p{L}\p{N}_/@-])/gu;

type InlineOrBlock = Tokens.Table | Tokens.List | Tokens.Link | Tokens.Codespan;

function isToken<T extends InlineOrBlock["type"]>(
    token: Token,
    type: T,
): token is Extract<InlineOrBlock, { type: T }> {
    return token.type === type;
}

export function linkFiles(source: string): string {
    if (!source.includes("/") && !source.includes(".")) return source;

    const targets = new Map<string, string | undefined>();

    function target(value: string): string | undefined {
        const path = value.replace(/:\d+(?::\d+)?$/u, "");
        if (!path.includes("/") && !/\.[\p{L}\p{N}]+$/u.test(path)) return undefined;
        if (/^(?:\/\/|[a-z][\w+.-]*:)|\p{Cc}/iu.test(path)) return undefined;
        if (targets.has(path)) return targets.get(path);

        let absolute = resolve(path);
        if (path.startsWith("~/")) absolute = resolve(homedir(), path.slice(2));

        let uri: string | undefined;
        if (existsSync(absolute))
            uri = pathToFileURL(absolute).href.replaceAll("(", "%28").replaceAll(")", "%29");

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

    return rewrite(source, markdown.lexer(source));
}
