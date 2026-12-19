import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Tool } from "@earendil-works/pi-mcp";
import { Type, type StaticDecode } from "typebox";
import { Compile } from "typebox/compile";

import type { McpServerConfig } from "./config.ts";
import { parsedJsonObjectSchema, parsedJsonValueSchema, type JsonValue } from "./json.ts";

const toolSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    title: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    inputSchema: parsedJsonObjectSchema,
    outputSchema: Type.Optional(parsedJsonObjectSchema),
    annotations: Type.Optional(parsedJsonObjectSchema),
    execution: Type.Optional(parsedJsonObjectSchema),
});

export const catalogSchema = Type.Object({
    instructions: Type.Optional(Type.String()),
    tools: Type.Array(toolSchema),
});

export type Catalog = StaticDecode<typeof catalogSchema>;
export type CatalogTool = Catalog["tools"][number];

const catalogsFileSchema = Type.Record(Type.String(), parsedJsonValueSchema);
let compiledToolSchema: ReturnType<typeof Compile<typeof toolSchema>> | undefined;
let toolFieldValidators: Map<string, ReturnType<typeof Compile>> | undefined;
let catalogsFileValidator: ReturnType<typeof Compile<typeof catalogsFileSchema>> | undefined;
let compiledCatalogSchema: ReturnType<typeof Compile<typeof catalogSchema>> | undefined;
const CATALOGS_FILE = "lazy-mcp-catalogs.json";

function getToolFieldValidators(): Map<string, ReturnType<typeof Compile>> {
    toolFieldValidators ??= new Map(
        Object.entries(toolSchema.properties).map(([field, schema]) => [field, Compile(schema)]),
    );
    return toolFieldValidators;
}

export function catalogsPath(agentDir: string): string {
    return join(agentDir, CATALOGS_FILE);
}

export function catalogKey(name: string, config: McpServerConfig): string {
    let identity: readonly unknown[];
    if ("url" in config) identity = [null, [], config.url];
    else identity = [config.command, config.args ?? [], null];

    const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
    return `${name}:${hash}`;
}

function hasUniqueNames(tools: readonly CatalogTool[]): boolean {
    return new Set(tools.map((tool) => tool.name)).size === tools.length;
}

function toCatalogTool(tool: Tool): CatalogTool {
    const validators = getToolFieldValidators();
    const kept = Object.entries(tool).filter(([field, value]) => {
        const validator = validators.get(field);
        return validator?.Check(value) === true;
    });
    const parsed = Object.fromEntries(kept);

    compiledToolSchema ??= Compile(toolSchema);
    if (!compiledToolSchema.Check(parsed))
        throw new Error(`MCP tool "${tool.name}" has an invalid definition`);

    return parsed;
}

export function toCatalog(instructions: string | undefined, tools: readonly Tool[]): Catalog {
    const catalog: Catalog = { tools: tools.map(toCatalogTool) };
    if (!hasUniqueNames(catalog.tools)) throw new Error("MCP tool list has duplicate names");

    const trimmed = instructions?.trim();
    if (trimmed !== undefined && trimmed !== "") catalog.instructions = trimmed;

    return catalog;
}

function isCatalog(value: JsonValue): value is Catalog {
    compiledCatalogSchema ??= Compile(catalogSchema);
    return compiledCatalogSchema.Check(value) && hasUniqueNames(value.tools);
}

function readCatalogEntries(path: string): Map<string, JsonValue> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return new Map();
    }

    catalogsFileValidator ??= Compile(catalogsFileSchema);
    if (!catalogsFileValidator.Check(parsed)) return new Map();

    return new Map(Object.entries(parsed));
}

export function readCatalogs(path: string, keys?: ReadonlySet<string>): Map<string, Catalog> {
    const catalogs = new Map<string, Catalog>();
    for (const [key, entry] of readCatalogEntries(path)) {
        if (keys !== undefined && !keys.has(key)) continue;

        if (isCatalog(entry)) catalogs.set(key, entry);
    }

    return catalogs;
}

export function saveCatalog(path: string, key: string, catalog: Catalog): void {
    // Other sessions write this file too. Synchronous steps keep the window small; an update lost to a
    // simultaneous writer only means that server is discovered again. Other entries are kept as
    // read; readCatalogs validates each one when it is used.
    const merged = new Map<string, JsonValue | Catalog>(readCatalogEntries(path));
    merged.set(key, catalog);

    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;

    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(temporary, JSON.stringify(Object.fromEntries(merged)), {
            mode: 0o600,
            flag: "wx",
        });

        renameSync(temporary, path);
    } catch (cause) {
        rmSync(temporary, { force: true });
        throw cause;
    }
}
