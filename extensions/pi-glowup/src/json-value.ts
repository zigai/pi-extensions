import Type from "typebox";
import { Compile } from "typebox/compile";

const MAX_JSON_DEPTH = 256;
const stringSchema = Type.String();
const numberSchema = Type.Number();
const booleanSchema = Type.Boolean();
const arraySchema = Type.Unsafe<JsonArray>(Type.Array(Type.Unknown()));
const objectSchema = Type.Unsafe<JsonObject>(Type.Object({}));

type JsonValidators = {
    readonly string: ReturnType<typeof Compile<typeof stringSchema>>;
    readonly number: ReturnType<typeof Compile<typeof numberSchema>>;
    readonly boolean: ReturnType<typeof Compile<typeof booleanSchema>>;
    readonly array: ReturnType<typeof Compile<typeof arraySchema>>;
    readonly object: ReturnType<typeof Compile<typeof objectSchema>>;
};

// Renderers validate tool arguments and results on every frame; compile lazily on first use.
let cachedValidators: JsonValidators | undefined;

function getValidators(): JsonValidators {
    cachedValidators ??= {
        string: Compile(stringSchema),
        number: Compile(numberSchema),
        boolean: Compile(booleanSchema),
        array: Compile(arraySchema),
        object: Compile(objectSchema),
    };
    return cachedValidators;
}

function isPlainJsonObject(value: JsonObject): boolean {
    const prototype = Reflect.getPrototypeOf(value);
    return (
        (prototype === Object.prototype || prototype === null) &&
        Object.getOwnPropertySymbols(value).length === 0
    );
}

function isDenseJsonArray(value: JsonArray): boolean {
    if (Object.getOwnPropertySymbols(value).length > 0) return false;

    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) return false;
    }

    return Object.keys(value).length === value.length;
}

export const jsonValueSchema = Type.Unsafe<JsonValue>(
    Type.Cyclic(
        {
            JsonValue: Type.Union([
                Type.Null(),
                Type.Boolean(),
                Type.Number(),
                Type.String(),
                Type.Refine(Type.Array(Type.Ref("JsonValue")), isDenseJsonArray),
                Type.Refine(Type.Record(Type.String(), Type.Ref("JsonValue")), isPlainJsonObject),
            ]),
        },
        "JsonValue",
    ),
);

export const jsonObjectSchema = Type.Refine(
    Type.Record(Type.String(), jsonValueSchema),
    isPlainJsonObject,
);

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = ReadonlyArray<JsonValue>;
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export interface JsonObject {
    readonly [key: string]: JsonValue;
}

export function isJsonArray(value: JsonValue | undefined): value is JsonArray {
    return Array.isArray(value);
}

type JsonContainer = JsonArray | JsonObject;

type TraversalFrame = {
    readonly container: JsonContainer;
    readonly depth: number;
    readonly exiting: boolean;
};

// Iterative traversal avoids call-stack exhaustion on deep payloads and rejects cycles/non-plain values.
export function isValidJsonContainer(root: JsonContainer): boolean {
    const validators = getValidators();
    const ancestors = new Set<JsonContainer>();
    const validated = new Set<JsonContainer>();
    const stack: TraversalFrame[] = [{ container: root, depth: 0, exiting: false }];
    while (stack.length > 0) {
        const frame = stack.pop();
        if (frame === undefined) break;

        if (frame.exiting) {
            ancestors.delete(frame.container);
            validated.add(frame.container);
            continue;
        }

        if (ancestors.has(frame.container)) return false;
        if (validated.has(frame.container)) continue;

        let children: readonly unknown[];
        if (validators.array.Check(frame.container)) {
            if (!isDenseJsonArray(frame.container)) return false;

            children = frame.container;
        } else {
            if (!isPlainJsonObject(frame.container)) return false;

            children = Object.values(frame.container);
        }

        ancestors.add(frame.container);
        stack.push({ container: frame.container, depth: frame.depth, exiting: true });

        for (const child of children) {
            if (
                child === null ||
                validators.string.Check(child) ||
                validators.number.Check(child) ||
                validators.boolean.Check(child)
            ) {
                continue;
            }

            if (validators.array.Check(child) || validators.object.Check(child)) {
                if (ancestors.has(child) || frame.depth + 1 > MAX_JSON_DEPTH) return false;

                stack.push({ container: child, depth: frame.depth + 1, exiting: false });
                continue;
            }

            return false;
        }
    }

    return true;
}

export const jsonValueParser = {
    parse(value: unknown): JsonValue | undefined {
        try {
            if (value === undefined || value === null) return undefined;

            const validators = getValidators();
            if (
                validators.string.Check(value) ||
                validators.number.Check(value) ||
                validators.boolean.Check(value)
            ) {
                return value;
            }

            if (validators.array.Check(value)) {
                if (isValidJsonContainer(value)) return value;
                return undefined;
            }

            if (validators.object.Check(value)) {
                if (isValidJsonContainer(value)) return value;
                return undefined;
            }

            return undefined;
        } catch {
            return undefined;
        }
    },
};

export const jsonObjectParser = {
    parse(value: unknown): JsonObject | undefined {
        try {
            const validators = getValidators();
            if (!validators.object.Check(value) || !isValidJsonContainer(value)) return undefined;

            return value;
        } catch {
            return undefined;
        }
    },
};
