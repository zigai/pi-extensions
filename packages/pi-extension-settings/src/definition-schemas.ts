import type { StaticDecode, TObject } from "typebox";

import type { ExtensionSettingsDefinition } from "./definition.ts";
import { formatJson, type JsonObject } from "./json-value.ts";
import { createSettingsFileSchema } from "./schema-document.ts";
import { Value } from "./typebox-runtime.ts";

export type DefinitionSchemas = {
    readonly layerSchema: JsonObject;

    /** Exact generated content expected for the bundled and installed schema files. */
    readonly layerSchemaText: string;

    readonly decodeSchema: TObject;
};

const schemasByDefinition = new WeakMap<object, DefinitionSchemas>();

/** Derive once per deeply frozen definition; loads and transactions reuse the result. */
export function definitionSchemas<Schema extends TObject>(
    definition: ExtensionSettingsDefinition<Schema>,
): DefinitionSchemas {
    const cached = schemasByDefinition.get(definition);
    if (cached !== undefined) return cached;

    const layerSchema = createSettingsFileSchema(definition);
    const schemas: DefinitionSchemas = {
        layerSchema,
        layerSchemaText: formatJson(layerSchema),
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
    // SAFETY: decodeSchema is Value.Clone(definition.schema), cached under that same definition.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: the cached clone has the definition's own schema type.
    const schema = definitionSchemas(definition).decodeSchema as Schema;
    return Value.Decode(schema, value);
}
