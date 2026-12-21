import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const ModelOverlaySchema = Type.Object({
    name: Type.String(),
    match: Type.Array(Type.String()),
    content: Type.String(),
});

const ModelsManifestSchema = Type.Object({
    version: Type.Literal(1),
    models: Type.Array(ModelOverlaySchema),
});

export type ModelOverlay = Static<typeof ModelOverlaySchema>;

export type ModelRef = {
    readonly provider?: string;
    readonly id: string;
};

type ManifestCache = {
    path: string;
    mtimeMs: number;
    overlays: readonly ModelOverlay[];
};

let cache: ManifestCache | undefined;
const compiledMatchers = new WeakMap<ModelOverlay, readonly RegExp[]>();

export function resolveModelsManifestPath(env: NodeJS.ProcessEnv = process.env): string {
    const xdgDataHome = env.XDG_DATA_HOME;
    let dataHome: string;
    if (xdgDataHome !== undefined && path.isAbsolute(xdgDataHome)) {
        dataHome = xdgDataHome;
    } else {
        dataHome = path.join(homedir(), ".local", "share");
    }

    return path.join(dataHome, "skills", "instructions", "models.json");
}

function compileGlob(pattern: string): RegExp {
    const escaped = pattern.toLowerCase().replaceAll(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`);
}

function overlayMatchers(overlay: ModelOverlay): readonly RegExp[] {
    let matchers = compiledMatchers.get(overlay);
    if (matchers === undefined) {
        matchers = overlay.match.map(compileGlob);
        compiledMatchers.set(overlay, matchers);
    }

    return matchers;
}

export function matchGlob(pattern: string, value: string): boolean {
    return compileGlob(pattern).test(value.toLowerCase());
}

export function resolveOverlaysForModel(
    overlays: readonly ModelOverlay[],
    model: ModelRef,
): string | undefined {
    const candidates: string[] = [model.id.toLowerCase()];
    if (model.provider !== undefined && model.provider !== "") {
        candidates.push(`${model.provider}/${model.id}`.toLowerCase());
    }

    const matched: string[] = [];

    for (const overlay of overlays) {
        const hits = overlayMatchers(overlay).some((matcher) =>
            candidates.some((candidate) => matcher.test(candidate)),
        );
        if (hits && overlay.content.trim() !== "") {
            matched.push(overlay.content.trim());
        }
    }

    if (matched.length === 0) {
        return undefined;
    }

    return matched.join("\n\n");
}

export function loadModelOverlays(
    manifestPath: string = resolveModelsManifestPath(),
): readonly ModelOverlay[] {
    let mtimeMs: number | undefined;
    try {
        mtimeMs = statSync(manifestPath, { throwIfNoEntry: false })?.mtimeMs;
    } catch {
        mtimeMs = undefined;
    }

    if (mtimeMs === undefined) {
        cache = undefined;
        return [];
    }

    if (cache?.path === manifestPath && cache.mtimeMs === mtimeMs) {
        return cache.overlays;
    }

    try {
        const parsed = Value.Parse(
            ModelsManifestSchema,
            JSON.parse(readFileSync(manifestPath, "utf8")),
        );
        for (const overlay of parsed.models) overlayMatchers(overlay);
        cache = { path: manifestPath, mtimeMs, overlays: parsed.models };
        return parsed.models;
    } catch {
        cache = undefined;
        return [];
    }
}

export function resetModelOverlayCache(): void {
    cache = undefined;
}
