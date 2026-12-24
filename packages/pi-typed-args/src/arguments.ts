import {
    ARGUMENT_GROUP,
    type ArgumentDefinition,
    type ArgumentDefinitions,
    type ArgumentGroupDefinition,
    type BooleanArgumentDefinition,
    type EnumArgumentDefinition,
    type FlatArgumentDefinitions,
    type MultiEnumArgumentDefinition,
    type StringListArgumentDefinition,
    type KeyValueArgumentDefinition,
    type NumberArgumentDefinition,
    type StringArgumentDefinition,
} from "./types.ts";

type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown
    ? Omit<Value, Key>
    : never;

type ArgumentOptions<Definition extends ArgumentDefinition> = DistributiveOmit<Definition, "type">;

type EnumArgumentOptions<Values extends readonly string[]> = DistributiveOmit<
    EnumArgumentDefinition<Values>,
    "type" | "values"
>;

type MultiEnumArgumentOptions<Values extends readonly string[]> = DistributiveOmit<
    MultiEnumArgumentDefinition<Values>,
    "type" | "values"
>;

export function stringArgument<const Options extends ArgumentOptions<StringArgumentDefinition>>(
    options: Options,
): StringArgumentDefinition & Options;
export function stringArgument(): StringArgumentDefinition;
export function stringArgument(
    options: ArgumentOptions<StringArgumentDefinition> = {},
): StringArgumentDefinition {
    return { type: "string", ...options };
}

export function numberArgument<const Options extends ArgumentOptions<NumberArgumentDefinition>>(
    options: Options,
): NumberArgumentDefinition & Options;
export function numberArgument(): NumberArgumentDefinition;
export function numberArgument(
    options: ArgumentOptions<NumberArgumentDefinition> = {},
): NumberArgumentDefinition {
    return { type: "number", ...options };
}

export function booleanArgument<const Options extends ArgumentOptions<BooleanArgumentDefinition>>(
    options: Options,
): BooleanArgumentDefinition & Options;
export function booleanArgument(): BooleanArgumentDefinition;
export function booleanArgument(
    options: ArgumentOptions<BooleanArgumentDefinition> = {},
): BooleanArgumentDefinition {
    return { type: "boolean", ...options };
}

export function enumArgument<
    const Values extends readonly string[],
    const Options extends EnumArgumentOptions<Values>,
>(values: Values, options: Options): EnumArgumentDefinition<Values> & Options;
export function enumArgument<const Values extends readonly string[]>(
    values: Values,
): EnumArgumentDefinition<Values>;
export function enumArgument<const Values extends readonly string[]>(
    values: Values,
    options: EnumArgumentOptions<Values> = {},
): EnumArgumentDefinition<Values> {
    return { type: "enum", values, ...options };
}

export function multiEnumArgument<
    const Values extends readonly string[],
    const Options extends MultiEnumArgumentOptions<Values>,
>(values: Values, options: Options): MultiEnumArgumentDefinition<Values> & Options;
export function multiEnumArgument<const Values extends readonly string[]>(
    values: Values,
): MultiEnumArgumentDefinition<Values>;
export function multiEnumArgument<const Values extends readonly string[]>(
    values: Values,
    options: MultiEnumArgumentOptions<Values> = {},
): MultiEnumArgumentDefinition<Values> {
    return { type: "multi-enum", values, ...options };
}

export function stringListArgument<
    const Options extends ArgumentOptions<StringListArgumentDefinition>,
>(options: Options): StringListArgumentDefinition & Options;
export function stringListArgument(): StringListArgumentDefinition;
export function stringListArgument(
    options: ArgumentOptions<StringListArgumentDefinition> = {},
): StringListArgumentDefinition {
    return { type: "string-list", ...options };
}

export function keyValueArgument<const Options extends ArgumentOptions<KeyValueArgumentDefinition>>(
    options: Options,
): KeyValueArgumentDefinition & Options;
export function keyValueArgument(): KeyValueArgumentDefinition;
export function keyValueArgument(
    options: ArgumentOptions<KeyValueArgumentDefinition> = {},
): KeyValueArgumentDefinition {
    return { type: "key-value", ...options };
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function group<const Definitions extends ArgumentDefinitions>(
    args: Definitions,
    options: Pick<ArgumentGroupDefinition<Definitions>, "title" | "description"> = {},
): ArgumentGroupDefinition<Definitions> {
    return {
        ...options,
        args,
        [ARGUMENT_GROUP]: args,
    };
}

export function isArgumentGroupDefinition(
    definition: unknown,
): definition is ArgumentGroupDefinition {
    return isRecord(definition) && ARGUMENT_GROUP in definition && isRecord(definition.args);
}

export function hasArgumentGroups(definitions: ArgumentDefinitions): boolean {
    return Object.values(definitions).some(isArgumentGroupDefinition);
}

function groupedKey(prefix: string, name: string): string {
    if (prefix.length === 0) {
        return name;
    }

    return `${prefix}.${name}`;
}

export type UnknownGroupedArgumentDefinitionEntry = {
    readonly key: string;
    readonly definition: unknown;
    readonly sourcePath: readonly string[];
};

/** Collect parser-facing paths without erasing duplicate canonical keys. */
export function collectUnknownGroupedArgumentDefinitions(
    definitions: Readonly<Record<string, unknown>>,
    prefix = "",
    sourcePrefix: readonly string[] = [],
): readonly UnknownGroupedArgumentDefinitionEntry[] {
    const entries: UnknownGroupedArgumentDefinitionEntry[] = [];
    for (const [name, definition] of Object.entries(definitions)) {
        const key = groupedKey(prefix, name);
        const sourcePath = [...sourcePrefix, name];
        if (isRecord(definition) && ARGUMENT_GROUP in definition && isRecord(definition.args)) {
            entries.push(
                ...collectUnknownGroupedArgumentDefinitions(definition.args, key, sourcePath),
            );
            continue;
        }

        entries.push({ key, definition, sourcePath });
    }

    return entries;
}

function assignUniqueDefinition(
    flattened: Record<string, ArgumentDefinition>,
    key: string,
    definition: ArgumentDefinition,
): void {
    if (Object.hasOwn(flattened, key)) {
        throw new TypeError(`Duplicate canonical argument path ${key}`);
    }

    Object.defineProperty(flattened, key, {
        configurable: true,
        enumerable: true,
        value: definition,
        writable: true,
    });
}

function flattenGroupedArgumentDefinitionsInto(
    flattened: Record<string, ArgumentDefinition>,
    definitions: ArgumentDefinitions,
    prefix: string,
    section?: string,
): void {
    for (const [name, definition] of Object.entries(definitions)) {
        const key = groupedKey(prefix, name);
        if (isArgumentGroupDefinition(definition)) {
            const ownSection = definition.title ?? key;
            let nextSection = ownSection;
            if (section !== undefined) {
                nextSection = `${section} › ${ownSection}`;
            }

            flattenGroupedArgumentDefinitionsInto(flattened, definition.args, key, nextSection);
            continue;
        }

        if (section !== undefined && definition.ui?.section === undefined) {
            assignUniqueDefinition(flattened, key, {
                ...definition,
                ui: { ...definition.ui, section },
            });
            continue;
        }

        assignUniqueDefinition(flattened, key, definition);
    }
}

export function flattenGroupedArgumentDefinitions(
    definitions: ArgumentDefinitions,
    prefix = "",
): FlatArgumentDefinitions {
    const flattened: Record<string, ArgumentDefinition> = {};
    flattenGroupedArgumentDefinitionsInto(flattened, definitions, prefix);
    return flattened;
}

function flattenGroupedArgumentValuesUnchecked(
    values: Readonly<Record<string, unknown>>,
    definitions: ArgumentDefinitions,
    prefix: string,
): Record<string, unknown> {
    const flattened: Record<string, unknown> = {};
    for (const [name, definition] of Object.entries(definitions)) {
        const key = groupedKey(prefix, name);
        if (isArgumentGroupDefinition(definition)) {
            const nested = values[name];
            if (isRecord(nested)) {
                const nestedValues = flattenGroupedArgumentValuesUnchecked(
                    nested,
                    definition.args,
                    key,
                );
                for (const [nestedName, nestedValue] of Object.entries(nestedValues)) {
                    Object.defineProperty(flattened, nestedName, {
                        configurable: true,
                        enumerable: true,
                        value: nestedValue,
                        writable: true,
                    });
                }
            }
            continue;
        }

        let value: unknown;
        if (Object.hasOwn(values, name)) {
            value = values[name];
        }

        Object.defineProperty(flattened, key, {
            configurable: true,
            enumerable: true,
            value,
            writable: true,
        });
    }

    return flattened;
}

export function flattenGroupedArgumentValues(
    values: Readonly<Record<string, unknown>>,
    definitions: ArgumentDefinitions,
    prefix = "",
): Record<string, unknown> {
    flattenGroupedArgumentDefinitions(definitions, prefix);
    return flattenGroupedArgumentValuesUnchecked(values, definitions, prefix);
}

function expandGroupedArgumentValuesUnchecked(
    values: Readonly<Record<string, unknown>>,
    definitions: ArgumentDefinitions,
    prefix: string,
): Record<string, unknown> {
    const expanded: Record<string, unknown> = {};
    for (const [name, definition] of Object.entries(definitions)) {
        const key = groupedKey(prefix, name);
        let value: unknown;
        if (Object.hasOwn(values, key)) {
            value = values[key];
        }

        if (isArgumentGroupDefinition(definition)) {
            value = expandGroupedArgumentValuesUnchecked(values, definition.args, key);
        }

        Object.defineProperty(expanded, name, {
            configurable: true,
            enumerable: true,
            value,
            writable: true,
        });
    }

    return expanded;
}

export function expandGroupedArgumentValues(
    values: Readonly<Record<string, unknown>>,
    definitions: ArgumentDefinitions,
    prefix = "",
): Record<string, unknown> {
    flattenGroupedArgumentDefinitions(definitions, prefix);
    return expandGroupedArgumentValuesUnchecked(values, definitions, prefix);
}
