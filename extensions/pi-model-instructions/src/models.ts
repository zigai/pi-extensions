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

export function resolveModelsManifestPath(env: NodeJS.ProcessEnv = process.env): string {
    const xdgDataHome = env.XDG_DATA_HOME;
    let dataHome: string;
    if (xdgDataHome !== undefined && xdgDataHome.trim() !== "") {
        dataHome = xdgDataHome;
    } else {
        dataHome = path.join(homedir(), ".local", "share");
    }

    return path.join(dataHome, "skills", "instructions", "models.json");
}

export function matchGlob(pattern: string, value: string): boolean {
    const escaped = pattern.toLowerCase().replaceAll(/[.+^${}()|[\]\\]/g, "\\$&");
    const regexSource = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
    return new RegExp(regexSource).test(value.toLowerCase());
}

export function resolveOverlaysForModel(
    overlays: readonly ModelOverlay[],
    model: ModelRef,
): string | undefined {
    const candidates: string[] = [model.id];
    if (model.provider !== undefined && model.provider !== "") {
        candidates.push(`${model.provider}/${model.id}`);
    }

    const matched: string[] = [];

    for (const overlay of overlays) {
        const hits = overlay.match.some((pattern) =>
            candidates.some((candidate) => matchGlob(pattern, candidate)),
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
    let mtimeMs: number;
    try {
        mtimeMs = statSync(manifestPath).mtimeMs;
    } catch {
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
