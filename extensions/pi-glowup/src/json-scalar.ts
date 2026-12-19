import Type, { type Static } from "typebox";
import { Compile } from "typebox/compile";
import { jsonValueSchema } from "./json-value.ts";

const stringSchema = Type.String();
const numberSchema = Type.Number();
const booleanSchema = Type.Boolean();
const jsonArraySchema = Type.Array(jsonValueSchema);
let stringValidator: ReturnType<typeof Compile<typeof stringSchema>> | undefined;
let numberValidator: ReturnType<typeof Compile<typeof numberSchema>> | undefined;
let booleanValidator: ReturnType<typeof Compile<typeof booleanSchema>> | undefined;
let jsonArrayValidator: ReturnType<typeof Compile<typeof jsonArraySchema>> | undefined;

export type JsonArray = Static<typeof jsonArraySchema>;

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
            jsonArrayValidator ??= Compile(jsonArraySchema);
            if (jsonArrayValidator.Check(value)) return value;
            return undefined;
        } catch {
            return undefined;
        }
    },
};
