import Type from "typebox";
import { Compile } from "typebox/compile";
import { isValidJsonContainer, type JsonArray } from "./json-value.ts";

const stringSchema = Type.String();
const numberSchema = Type.Number();
const booleanSchema = Type.Boolean();
const arraySchema = Type.Unsafe<JsonArray>(Type.Array(Type.Unknown()));
let stringValidator: ReturnType<typeof Compile<typeof stringSchema>> | undefined;
let numberValidator: ReturnType<typeof Compile<typeof numberSchema>> | undefined;
let booleanValidator: ReturnType<typeof Compile<typeof booleanSchema>> | undefined;
let arrayValidator: ReturnType<typeof Compile<typeof arraySchema>> | undefined;

export type { JsonArray };

export const stringParser = {
    parse(value: unknown): string | undefined {
        stringValidator ??= Compile(stringSchema);
        if (stringValidator.Check(value)) return value;
        return undefined;
    },
};

export const numberParser = {
    parse(value: unknown): number | undefined {
        numberValidator ??= Compile(numberSchema);
        if (numberValidator.Check(value)) return value;
        return undefined;
    },
};

export const booleanParser = {
    parse(value: unknown): boolean | undefined {
        booleanValidator ??= Compile(booleanSchema);
        if (booleanValidator.Check(value)) return value;
        return undefined;
    },
};

export const jsonArrayParser = {
    parse(value: unknown): JsonArray | undefined {
        try {
            arrayValidator ??= Compile(arraySchema);
            if (!arrayValidator.Check(value) || !isValidJsonContainer(value)) return undefined;

            return value;
        } catch {
            return undefined;
        }
    },
};
