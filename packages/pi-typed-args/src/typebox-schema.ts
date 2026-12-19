import type { Static, TSchema } from "typebox";
import type { TLocalizedValidationError } from "typebox/error";
import { Value } from "typebox/value";

const TypeBoxSchema = {
    Check<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
        return Value.Check(schema, value);
    },
    Errors(schema: TSchema, value: unknown): [boolean, TLocalizedValidationError[]] {
        const errors = [...Value.Errors(schema, value)];
        return [errors.length === 0, errors];
    },
    Parse<T extends TSchema>(schema: T, value: unknown): Static<T> {
        return Value.Parse(schema, value);
    },
};

export default TypeBoxSchema;
