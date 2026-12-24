import { Type, type Static, type TSchema } from "typebox";
import { Compile } from "typebox/compile";

export type SchemaValidator<Value> = {
    readonly Parse: (value: unknown) => Value;
    readonly decode: (value: unknown) => Value | undefined;
};

function createSchemaValidator<Value>(
    parseValue: SchemaValidator<Value>["Parse"],
): SchemaValidator<Value> {
    return {
        Parse(value: unknown): Value {
            return parseValue(value);
        },
        decode(value: unknown): Value | undefined {
            try {
                return parseValue(value);
            } catch {
                return undefined;
            }
        },
    };
}

export function guardValidator<Value>(
    guard: (value: unknown) => value is Value,
): SchemaValidator<Value> {
    return createSchemaValidator((value): Value => {
        if (!guard(value)) throw new Error("Value does not match the expected shape.");
        return value;
    });
}

export function compileSchema<const T extends TSchema>(schema: T): SchemaValidator<Static<T>> {
    let validator: ReturnType<typeof Compile<T>> | undefined;

    return createSchemaValidator((value): Static<T> => {
        validator ??= Compile(schema);
        if (!validator.Check(value)) throw new Error("Value does not match schema.");

        return value;
    });
}

export function parseWithSchema<Value>(
    validator: SchemaValidator<Value>,
    value: unknown,
): Value | undefined {
    return validator.decode(value);
}

/** Shared scalar decoder for host APIs whose declarations expose an imprecise value type. */
export const StringDecoder = compileSchema(Type.String());

export const NodeErrorCodeDecoder = compileSchema(Type.Object({ code: Type.String() }));
