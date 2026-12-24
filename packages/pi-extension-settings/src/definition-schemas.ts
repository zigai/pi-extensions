import type { StaticDecode, TObject } from "typebox";

import type { ExtensionSettingsDefinition } from "./definition.ts";
import { cloneJson, formatJson, isJsonObject, type JsonObject } from "./json-value.ts";
import { createSettingsFileSchema } from "./schema-document.ts";
import { Value } from "./typebox-runtime.ts";

export type DefinitionSchemas = {
    readonly layerSchema: JsonObject;

    /** Exact generated content expected for the bundled and installed schema files. */
    readonly layerSchemaText: string;

    readonly hasCodec: boolean;
    readonly allowsDirectMerge: boolean;
    readonly decodeSchema: TObject;
};

const schemasByDefinition = new WeakMap<object, DefinitionSchemas>();
const LEGACY_TRANSFORM_SYMBOL = Symbol.for("TypeBox.Transform");
const CROSS_FIELD_OBJECT_KEYWORDS = [
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "dependentRequired",
    "dependentSchemas",
    "minProperties",
    "maxProperties",
    "patternProperties",
    "unevaluatedProperties",
] as const;

function isSchemaObjectNode(value: unknown): value is object {
    // oxlint-disable-next-line antislop/no-runtime-typeof -- Inspecting TypeBox schema AST nodes for codec markers.
    return typeof value === "object" && value !== null;
}

function schemaAllowsDirectMerge(schemaNode: JsonObject, defaultNode: JsonObject): boolean {
    for (const keyword of CROSS_FIELD_OBJECT_KEYWORDS) {
        if (keyword in schemaNode) return false;
    }

    if (schemaNode.type !== "object" || !isJsonObject(schemaNode.properties)) return false;

    for (const [key, propertySchema] of Object.entries(schemaNode.properties)) {
        if (key === "$schema") continue;
        if (!isJsonObject(propertySchema)) return false;

        if ("anyOf" in propertySchema || "oneOf" in propertySchema || "allOf" in propertySchema) {
            return false;
        }

        if (propertySchema.type === "object") {
            for (const keyword of CROSS_FIELD_OBJECT_KEYWORDS) {
                if (keyword in propertySchema) return false;
            }

            if (isJsonObject(propertySchema.properties)) {
                const defaultChild = defaultNode[key];
                if (defaultChild === undefined || !isJsonObject(defaultChild)) return false;
                if (!schemaAllowsDirectMerge(propertySchema, defaultChild)) return false;
            }
        }
    }

    return true;
}

function schemaHasCodec(root: TObject): boolean {
    const pending: unknown[] = [root];
    const visited = new Set<object>();

    while (pending.length > 0) {
        const current = pending.pop();
        if (!isSchemaObjectNode(current) || visited.has(current)) continue;
        visited.add(current);

        if ("~codec" in current || LEGACY_TRANSFORM_SYMBOL in current) return true;

        if (Array.isArray(current)) {
            for (const item of current) pending.push(item);
            continue;
        }

        for (const value of Object.values(current)) {
            if (isSchemaObjectNode(value)) pending.push(value);
        }
    }

    return false;
}

/** Derive once per deeply frozen definition; loads and transactions reuse the result. */
export function definitionSchemas<Schema extends TObject>(
    definition: ExtensionSettingsDefinition<Schema>,
): DefinitionSchemas {
    const cached = schemasByDefinition.get(definition);
    if (cached !== undefined) return cached;

    const layerSchema = createSettingsFileSchema(definition);
    const hasCodec = schemaHasCodec(definition.schema);
    const allowsDirectMerge = schemaAllowsDirectMerge(layerSchema, definition.defaultSettings);
    const schemas: DefinitionSchemas = {
        layerSchema,
        layerSchemaText: formatJson(layerSchema),
        hasCodec,
        allowsDirectMerge,
        // Older TypeBox hosts mutate schemas while decoding, which fails on frozen definitions.
        decodeSchema: Value.Clone(definition.schema),
    };
    schemasByDefinition.set(definition, schemas);

    return schemas;
}

export function decodeSettings<Schema extends TObject>(
    definition: ExtensionSettingsDefinition<Schema>,
    value: JsonObject,
): StaticDecode<Schema> {
    const schemas = definitionSchemas(definition);
    if (!schemas.hasCodec) {
        // SAFETY: Callers validate `value` against `definition.schema` before decoding. When the
        // schema contains no TypeBox codecs, decoding validated JSON only fills nested defaults.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: validated JSON with no codecs has identical encoded and decoded representation.
        return Value.Default(schemas.decodeSchema, cloneJson(value)) as StaticDecode<Schema>;
    }

    // SAFETY: decodeSchema is Value.Clone(definition.schema), cached under that same definition.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the cached clone has the definition's own schema type.
    const schema = schemas.decodeSchema as Schema;
    return Value.Decode(schema, value);
}
