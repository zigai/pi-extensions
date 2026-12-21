import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { jsonArrayParser } from "../src/json-scalar.ts";
import {
    jsonObjectParser,
    jsonObjectSchema,
    jsonValueParser,
    jsonValueSchema,
} from "../src/json-value.ts";

class CustomPayload {
    readonly value = 1;
}

type DeepNode = {
    nested?: DeepNode;
    leaf?: number;
};

type CyclicNode = {
    a: number;
    self?: CyclicNode;
};

describe("json value and object parsers", () => {
    it("rejects non-plain objects, symbol-keyed objects, and sparse arrays", () => {
        const date = new Date();
        const pattern = /x/;
        const instance = new CustomPayload();
        const symbolKeyed = { [Symbol("k")]: 1, a: 2 };
        const sparse: number[] = [];
        sparse[0] = 1;
        sparse[2] = 3;

        expect(jsonValueParser.parse(date)).toBeUndefined();
        expect(jsonObjectParser.parse(date)).toBeUndefined();
        expect(Value.Check(jsonValueSchema, date)).toBe(false);
        expect(Value.Check(jsonObjectSchema, date)).toBe(false);

        expect(jsonValueParser.parse(pattern)).toBeUndefined();
        expect(jsonObjectParser.parse(pattern)).toBeUndefined();
        expect(Value.Check(jsonValueSchema, pattern)).toBe(false);

        expect(jsonValueParser.parse(instance)).toBeUndefined();
        expect(jsonObjectParser.parse(instance)).toBeUndefined();

        expect(jsonValueParser.parse(symbolKeyed)).toBeUndefined();
        expect(jsonObjectParser.parse(symbolKeyed)).toBeUndefined();
        expect(Value.Check(jsonValueSchema, symbolKeyed)).toBe(false);

        expect(jsonValueParser.parse(sparse)).toBeUndefined();
        expect(jsonArrayParser.parse(sparse)).toBeUndefined();
        expect(jsonObjectParser.parse({ items: sparse })).toBeUndefined();
        expect(Value.Check(jsonValueSchema, sparse)).toBe(false);
    });

    it("rejects deeply nested and cyclic values without throwing", () => {
        const deep: DeepNode = { leaf: 1 };
        let current = deep;

        for (let depth = 0; depth < 1_000; depth += 1) {
            const next: DeepNode = {};
            current.nested = next;
            current = next;
        }

        expect(jsonValueParser.parse(deep)).toBeUndefined();
        expect(jsonObjectParser.parse(deep)).toBeUndefined();

        const cyclic: CyclicNode = { a: 1 };
        cyclic.self = cyclic;

        expect(jsonValueParser.parse(cyclic)).toBeUndefined();
        expect(jsonObjectParser.parse(cyclic)).toBeUndefined();
        expect(jsonArrayParser.parse([cyclic])).toBeUndefined();
    });

    it("accepts valid plain JSON objects, null-prototype objects, dense arrays, and shared DAG nodes", () => {
        const shared = { ok: true };
        const nullPrototype = { flag: true };
        Object.setPrototypeOf(nullPrototype, null);
        const payload = {
            sharedA: shared,
            sharedB: shared,
            list: [1, null, "two", false],
            nullPrototype,
        };

        expect(jsonValueParser.parse(payload)).toBe(payload);
        expect(jsonObjectParser.parse(payload)).toBe(payload);
        expect(jsonArrayParser.parse(payload.list)).toBe(payload.list);
        expect(jsonValueParser.parse(null)).toBeUndefined();
        expect(jsonValueParser.parse(Number.NaN)).toBeUndefined();
    });
});
