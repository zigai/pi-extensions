import Type, { type Static, type TProperties, type TSchema } from "typebox";
import { Compile, type Validator } from "typebox/compile";
import { Value } from "typebox/value";
import { jsonObjectParser, type JsonObject, type JsonValue } from "./json-value.ts";
import { stringParser } from "./json-scalar.ts";

export function lazyCompile<const Schema extends TSchema>(
    schema: Schema,
): Pick<Validator<TProperties, Schema>, "Check" | "Parse" | "Type"> {
    let compiled: Validator<TProperties, Schema> | undefined;

    return {
        Type(): Schema {
            return schema;
        },
        Check(value): value is Static<Schema> {
            compiled ??= Compile(schema);
            return compiled.Check(value);
        },
        Parse(value): Static<Schema> {
            compiled ??= Compile(schema);
            return compiled.Parse(value);
        },
    };
}

/** Accepts any non-array object, so parse results can be memoized by identity. */
export const objectValidator = lazyCompile(Type.Unsafe<object>(Type.Object({})));

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
    return jsonObjectParser.parse(value) !== undefined;
}

export function stringField(value: JsonValue | undefined, key: string): string | undefined {
    if (!isJsonObject(value)) return undefined;

    const field = value[key];
    return stringParser.parse(field);
}

const diffDetailsSchema = Type.Object({
    diff: Type.String(),
    patch: Type.Optional(Type.String()),
});

/** Other host metadata is opaque and does not affect the diff fallback. */
export const diffDetailsParser = {
    parse(value: unknown): Static<typeof diffDetailsSchema> | undefined {
        try {
            return Value.Parse(diffDetailsSchema, value);
        } catch {
            return undefined;
        }
    },
};
