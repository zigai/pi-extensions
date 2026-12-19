import { Type, type Static, type TSchema } from "typebox";
import { Compile } from "typebox/compile";

export type SchemaValidator<TValue> = {
    readonly Parse: (value: unknown) => TValue;
    readonly decode: (value: unknown) => TValue | undefined;
};

function createSchemaValidator<TValue>(
    parseValue: SchemaValidator<TValue>["Parse"],
): SchemaValidator<TValue> {
    return {
        Parse(value: unknown): TValue {
            return parseValue(value);
        },
        decode(value: unknown): TValue | undefined {
            try {
                return parseValue(value);
            } catch {
                return undefined;
            }
        },
    };
}

export function guardValidator<TValue>(
    guard: (value: unknown) => value is TValue,
): SchemaValidator<TValue> {
    return createSchemaValidator((value): TValue => {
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

export function parseWithSchema<TValue>(
    validator: SchemaValidator<TValue>,
    value: unknown,
): TValue | undefined {
    return validator.decode(value);
}

/** Shared scalar decoder for host APIs whose declarations expose an imprecise value type. */
export const StringDecoder = compileSchema(Type.String());

export const NodeErrorCodeDecoder = compileSchema(Type.Object({ code: Type.String() }));
