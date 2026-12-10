import { Typebox } from "./typebox-runtime.ts";

const {
    Array: ArrayType,
    Boolean: BooleanType,
    Cyclic,
    Null,
    Number: NumberType,
    Record: RecordType,
    Ref,
    Refine,
    String: StringType,
    Union,
    Unsafe,
} = Typebox;

export type JsonPrimitive = boolean | null | number | string;
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export interface JsonArray extends ReadonlyArray<JsonValue> {
    readonly [index: number]: JsonValue;
}

export interface JsonObject {
    readonly [key: string]: JsonValue;
}

function isPlainObject(value: unknown): value is object {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;

    const prototype = Reflect.getPrototypeOf(value);
    return (
        (prototype === Object.prototype || prototype === null) &&
        Object.getOwnPropertySymbols(value).length === 0
    );
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
    return isPlainObject(value);
}

// Iterative so deeply nested documents cannot overflow the call stack.
function isJsonValueTree(value: unknown): value is JsonValue {
    const stack: unknown[] = [value];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === null || typeof current === "boolean" || typeof current === "string")
            continue;

        if (typeof current === "number") {
            if (!Number.isFinite(current)) return false;
            continue;
        }

        if (Array.isArray(current)) {
            const items: readonly unknown[] = current;
            for (const item of items) stack.push(item);
            continue;
        }

        if (!isPlainObject(current)) return false;

        const children: readonly unknown[] = Object.values(current);
        for (const child of children) stack.push(child);
    }

    return true;
}

// SAFETY: TypeBox widens deeply recursive Cyclic static types. This schema exactly mirrors the
// JsonValue recursion, rejects non-plain and symbol-keyed objects, and Value.Parse validates every
// nested value before it receives the JsonValue type.
export const JsonValueSchema = Unsafe<JsonValue>(
    Cyclic(
        {
            JsonValue: Union([
                Null(),
                BooleanType(),
                NumberType(),
                StringType(),
                ArrayType(Ref("JsonValue")),
                Refine(RecordType(StringType(), Ref("JsonValue")), isPlainJsonObject),
            ]),
        },
        "JsonValue",
    ),
);

export function isJsonBoolean(value: JsonValue | undefined): value is boolean {
    return typeof value === "boolean";
}

export function isJsonNumber(value: JsonValue | undefined): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

export function isJsonString(value: JsonValue | undefined): value is string {
    return typeof value === "string";
}

export function isJsonArray(value: JsonValue | undefined): value is JsonArray {
    return Array.isArray(value);
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
    return value !== undefined && isPlainJsonObject(value);
}

export function cloneJson<Value extends JsonValue>(value: Value): Value {
    return structuredClone(value);
}

export function parseJson(text: string): JsonValue | undefined {
    try {
        const parsed: unknown = JSON.parse(text);
        if (!isJsonValueTree(parsed)) return undefined;
        return parsed;
    } catch {
        return undefined;
    }
}

export function formatJson(value: JsonValue): string {
    return `${JSON.stringify(value, undefined, 2)}\n`;
}
