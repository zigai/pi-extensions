import Type from "typebox";
import { Compile } from "typebox/compile";

export const jsonValueSchema = Type.Cyclic(
    {
        JsonValue: Type.Union([
            Type.Null(),
            Type.Boolean(),
            Type.Number(),
            Type.String(),
            Type.Array(Type.Ref("JsonValue")),
            Type.Record(Type.String(), Type.Ref("JsonValue")),
        ]),
    },
    "JsonValue",
);

export const jsonObjectSchema = Type.Record(Type.String(), jsonValueSchema);

// Renderers validate tool arguments and results on every frame; compile lazily on first use.
let jsonValueValidator: ReturnType<typeof Compile<typeof jsonValueSchema>> | undefined;
let jsonObjectValidator: ReturnType<typeof Compile<typeof jsonObjectSchema>> | undefined;

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = ReadonlyArray<JsonValue>;
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export interface JsonObject {
    readonly [key: string]: JsonValue;
}

export function isJsonArray(value: JsonValue | undefined): value is JsonArray {
    return Array.isArray(value);
}

export const jsonValueParser = {
    parse(value: unknown): JsonValue | undefined {
        try {
            if (value === undefined || value === null) return undefined;

            jsonValueValidator ??= Compile(jsonValueSchema);
            if (!jsonValueValidator.Check(value)) return undefined;

            return value;
        } catch {
            return undefined;
        }
    },
};

export const jsonObjectParser = {
    parse(value: unknown): JsonObject | undefined {
        if (value === undefined || value === null) return undefined;

        jsonObjectValidator ??= Compile(jsonObjectSchema);
        if (!jsonObjectValidator.Check(value)) return undefined;

        return value;
    },
};
