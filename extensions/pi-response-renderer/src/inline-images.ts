import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import {
    Container,
    getCapabilities,
    Image,
    Text,
    MouseRegion,
    visibleWidth,
    type Component,
} from "@earendil-works/pi-tui";
import { registerImageViewer } from "./image-viewer.ts";

const ENTRY_TYPE = "inline-media";
const MAX_IMAGES = 4;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SINGLE_MAX_WIDTH_CELLS = 48;
const SINGLE_MAX_HEIGHT_CELLS = 10;
const MULTI_MAX_HEIGHT_CELLS = 8;
const ENCODED_IMAGE_CACHE_SIZE = 32;
const FENCED_BLOCK = /```[\s\S]*?```|~~~[\s\S]*?~~~/gu;
const FILE_URL = /file:\/\/([^\s)\]>]+)/gu;
const IMAGE_TOKEN =
    /`([^`\n]+\.(?:png|jpe?g|gif|webp))`|(?<![\p{L}\p{N}\p{M}_/.@+~-])((?:~\/|\.{0,2}\/|\/)?[\p{L}\p{N}\p{M}_.@+-]+(?:\/[\p{L}\p{N}\p{M}_.@+-]+)*\.(?:png|jpe?g|gif|webp))(?=$|[\s),.;:!?\]>'"])/giu;

const MIME_BY_EXT = new Map<string, string>([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
]);

export type InlineMediaEntryData = {
    readonly paths: readonly string[];
};

export type InlineMediaTheme = {
    fg(color: "dim", text: string): string;
};

function normalizeFileUrlPath(decoded: string): string {
    if (decoded.startsWith("/")) return decoded;

    return `/${decoded.replace(/^[^/]*\//u, "")}`;
}

function resolveCandidatePath(raw: string, cwd: string, home: string): string {
    if (raw.startsWith("~/")) return resolve(home, raw.slice(2));
    if (isAbsolute(raw)) return resolve(raw);

    return resolve(cwd, raw);
}

export function extractImagePaths(text: string): string[] {
    const stripped = text.replace(FENCED_BLOCK, "");
    const seen = new Set<string>();
    const paths: string[] = [];

    const push = (raw: string): void => {
        const cleaned = raw.trim().replace(/[.,;:!?]+$/u, "");
        if (cleaned === "" || seen.has(cleaned)) return;

        seen.add(cleaned);
        paths.push(cleaned);
    };

    for (const match of stripped.matchAll(FILE_URL)) {
        const encoded = match.at(1);
        if (encoded === undefined || !/\.(?:png|jpe?g|gif|webp)$/iu.test(encoded)) continue;

        try {
            push(normalizeFileUrlPath(decodeURIComponent(encoded)));
        } catch {
            // Skip malformed percent-encoding.
        }
    }

    for (const match of stripped.matchAll(IMAGE_TOKEN)) {
        const candidate = match.at(1) ?? match.at(2);
        if (candidate !== undefined) push(candidate);
    }

    return paths;
}

export function resolveExistingImagePaths(
    text: string,
    cwd: string = process.cwd(),
    home: string = homedir(),
): string[] {
    const resolved: string[] = [];
    const seen = new Set<string>();

    for (const raw of extractImagePaths(text)) {
        if (resolved.length >= MAX_IMAGES) break;

        const absPath = resolveCandidatePath(raw, cwd, home);
        if (seen.has(absPath)) continue;

        const mime = MIME_BY_EXT.get(extname(absPath).toLowerCase());
        if (mime === undefined) continue;

        try {
            const st = statSync(absPath);
            if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) continue;
        } catch {
            continue;
        }

        seen.add(absPath);
        resolved.push(absPath);
    }

    return resolved;
}

export function collectInlineImagePaths(
    message: MessageEndEvent["message"],
    cwd: string,
): string[] {
    if (getCapabilities().images === null || message.role !== "assistant") {
        return [];
    }

    const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
    if (text === "") return [];

    return resolveExistingImagePaths(text, cwd);
}

const encodedImages = new Map<string, string>();

// Entry renderers rebuild on every invalidate (e.g. Ctrl+O); avoid re-reading unchanged files.
function readEncodedImage(imgPath: string, mtimeMs: number, sizeBytes: number): string {
    const key = `${imgPath}\0${mtimeMs}\0${sizeBytes}`;
    const cached = encodedImages.get(key);
    if (cached !== undefined) {
        encodedImages.delete(key);
        encodedImages.set(key, cached);
        return cached;
    }

    const base64 = readFileSync(imgPath).toString("base64");
    encodedImages.set(key, base64);

    if (encodedImages.size > ENCODED_IMAGE_CACHE_SIZE) {
        const oldest = encodedImages.keys().next();
        if (oldest.done !== true) encodedImages.delete(oldest.value);
    }

    return base64;
}

function clickable(component: Image | Text, open: () => void): Component {
    return new MouseRegion(component, (event) => {
        if (event.button !== "left" || event.shift || event.ctrl || event.alt) return undefined;
        if (event.type !== "click" && event.type !== "press") return undefined;

        const lines = component.render(event.width);
        let width: number;
        if (component instanceof Image) {
            // Kitty puts the placement on the first row, iTerm2 on the last. Both specify cell width.
            const header = lines.find((line) => line.length > 0);
            const columns = header?.match(/[,;](?:c|width)=(\d+)/u)?.[1];
            if (columns === undefined) return undefined;

            width = Number(columns);
        } else {
            width = visibleWidth((lines[event.y] ?? "").trimEnd());
        }

        if (event.x < 0 || event.x >= width) return undefined;
        if (event.type === "click") open();
        return { handled: true, render: false };
    });
}

export function renderInlineMediaEntry(
    data: InlineMediaEntryData | undefined,
    theme: InlineMediaTheme,
    open?: (paths: readonly string[], index: number) => void,
): Container | undefined {
    if (getCapabilities().images === null || data === undefined || data.paths.length === 0) {
        return undefined;
    }

    const container = new Container();
    let maxHeightCells = MULTI_MAX_HEIGHT_CELLS;
    if (data.paths.length === 1) maxHeightCells = SINGLE_MAX_HEIGHT_CELLS;

    const paths: string[] = [];
    for (const imgPath of data.paths) {
        if (!isAbsolute(imgPath)) continue;

        const mime = MIME_BY_EXT.get(extname(imgPath).toLowerCase());
        if (mime === undefined) continue;

        let base64: string;

        try {
            const st = statSync(imgPath);
            if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) continue;
            base64 = readEncodedImage(imgPath, st.mtimeMs, st.size);
        } catch {
            continue;
        }

        const label = basename(imgPath);

        const image = new Image(
            base64,
            mime,
            { fallbackColor: (text) => theme.fg("dim", text) },
            {
                maxWidthCells: SINGLE_MAX_WIDTH_CELLS,
                maxHeightCells,
                filename: label,
            },
        );
        const caption = new Text(theme.fg("dim", ` ${label}`), 0, 0);
        if (!open) {
            container.addChild(image);
            container.addChild(caption);
            continue;
        }

        const index = paths.length;
        paths.push(imgPath);

        const show = () => open(paths, index);
        container.addChild(clickable(image, show));
        container.addChild(clickable(caption, show));
    }

    return container;
}

export function registerInlineImages(pi: ExtensionAPI): void {
    const open = registerImageViewer(pi);

    pi.registerEntryRenderer<InlineMediaEntryData>(ENTRY_TYPE, (entry, _options, theme) =>
        renderInlineMediaEntry(entry.data, theme, open),
    );

    pi.on("message_end", (event, ctx) => {
        if (!ctx.hasUI) return;

        const paths = collectInlineImagePaths(event.message, ctx.cwd);
        if (paths.length === 0) return;

        pi.appendEntry<InlineMediaEntryData>(ENTRY_TYPE, { paths });
    });
}
