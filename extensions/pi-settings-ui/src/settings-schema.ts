import { IsSchema, Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import {
    isJsonArray,
    isJsonBoolean,
    isJsonNumber,
    isJsonObject,
    isJsonObjectBoundary,
    isJsonPrimitive,
    isJsonString,
    isJsonValue,
    parseJsonText,
    type JsonObject,
    type JsonPrimitive,
    type JsonValue,
} from "./json-value.ts";

export type { JsonObject, JsonPrimitive, JsonValue } from "./json-value.ts";

const SETTINGS_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
const SETTINGS_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";
const NO_DEFAULT = Symbol("no-default");
const SETTINGS_CONTROL_HINTS = [
    "text",
    "textarea",
    "switch",
    "segmented",
    "select",
    "slider",
    "numeric",
    "color",
    "path",
    "combobox",
    "json-editor",
] as const;

const schemaDocumentBoundary = Type.Object(
    {
        $schema: Type.Literal(SETTINGS_SCHEMA_DIALECT),
        $id: Type.String({ minLength: 1 }),
        title: Type.String({ minLength: 1 }),
        description: Type.String({ minLength: 1 }),
        type: Type.Literal("object"),
        additionalProperties: Type.Literal(false),
        properties: Type.Record(Type.String(), Type.Unknown()),
    },
    { additionalProperties: true },
);

type SchemaObject = JsonObject;

type SchemaDocument = JsonObject &
    Static<typeof schemaDocumentBoundary> & { readonly properties: JsonObject };

type SettingsControlHint = (typeof SETTINGS_CONTROL_HINTS)[number];

export type SettingsValueNode = {
    readonly label: string;
    readonly description: string;
    readonly constraints: string;
    readonly required: boolean;
    readonly defaultValue: JsonValue | undefined;
    readonly control: SettingsControl;
};

export type SettingsControl =
    | { readonly _tag: "BooleanControl" }
    | {
          readonly _tag: "ChoiceControl";
          readonly choices: readonly JsonPrimitive[];
          readonly presentation: "combobox" | "segmented" | "select";
      }
    | { readonly _tag: "JsonControl"; readonly expected: string }
    | {
          readonly _tag: "ListControl";
          readonly expected: string;

          readonly presentation:
              | { readonly _tag: "GenericListPresentation" }
              | {
                    readonly _tag: "GroupedStringListPresentation";
                    readonly groupKey: string;
                    readonly valuesKey: string;
                }
              | { readonly _tag: "StringListPresentation" };

          readonly item: SettingsValueNode;
          readonly minItems: number;
          readonly maxItems: number | undefined;
      }
    | {
          readonly _tag: "MapControl";
          readonly value: SettingsValueNode;
          readonly keyPattern: string | undefined;
      }
    | { readonly _tag: "NullControl" }
    | {
          readonly _tag: "NumberControl";
          readonly presentation: "numeric" | "slider";
          readonly integer: boolean;
          readonly minimum: number | undefined;
          readonly exclusiveMinimum: number | undefined;
          readonly maximum: number | undefined;
          readonly exclusiveMaximum: number | undefined;
          readonly multipleOf: number | undefined;
      }
    | {
          readonly _tag: "ObjectControl";

          readonly properties: readonly {
              readonly key: string;
              readonly node: SettingsValueNode;
          }[];
      }
    | {
          readonly _tag: "ReadOnlyControl";
          readonly reason: string;
          readonly fixedValue: JsonPrimitive | undefined;
      }
    | {
          readonly _tag: "TextControl";
          readonly editor: "inline" | "multiline";
          readonly presentation: "color" | "combobox" | "path" | "text" | "textarea";
          readonly suggestions: readonly string[];
          readonly minLength: number;
      }
    | {
          readonly _tag: "UnionControl";

          readonly variants: readonly {
              readonly label: string;
              readonly node: SettingsValueNode;
          }[];
      };

export type SettingsField = {
    readonly path: readonly string[];
    readonly label: string;
    readonly description: string;
    readonly constraints: string;
    readonly required: boolean;
    readonly control: SettingsControl;

    readonly choiceDefaults: readonly {
        readonly choice: JsonPrimitive;
        readonly siblingValues: JsonObject;
    }[];
};

export type ExtensionSettingsSchema = {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly schemaPath: string;
    readonly schemaText: string;
    readonly schemaReference: string;
    readonly schema: TSchema;
    readonly defaultDocument: JsonObject;
    readonly fields: readonly SettingsField[];
};

export type ParseExtensionSchemaOutcome =
    | { readonly _tag: "InvalidSchema"; readonly message: string }
    | { readonly _tag: "ParsedSchema"; readonly schema: ExtensionSettingsSchema };

export type ParseSettingsDocumentOutcome =
    | {
          readonly _tag: "InvalidDocument";
          readonly message: string;
          readonly issues: readonly string[];
      }
    | { readonly _tag: "ParsedDocument"; readonly document: JsonObject };

export type ParseSettingsValueOutcome =
    | { readonly _tag: "InvalidValue"; readonly message: string }
    | { readonly _tag: "ParsedValue"; readonly value: JsonValue };

function parseSchemaObject(value: JsonValue | undefined): SchemaObject | undefined {
    return isJsonObject(value) ? value : undefined;
}

function parseSchemaDocument(value: JsonValue): SchemaDocument | undefined {
    if (!isJsonObject(value)) return undefined;
    try {
        const decoded = Value.Parse(schemaDocumentBoundary, value);
        const properties = parseSchemaObject(value.properties);
        if (properties === undefined) return undefined;

        return { ...value, ...decoded, properties };
    } catch {
        return undefined;
    }
}

function schemaDescription(schema: SchemaObject, fallback: string): string {
    return isJsonString(schema.description) && schema.description.trim() !== ""
        ? schema.description
        : fallback;
}

const SETTING_LABEL_ACRONYMS = new Map([
    ["api", "API"],
    ["cpu", "CPU"],
    ["cwd", "CWD"],
    ["gpu", "GPU"],
    ["html", "HTML"],
    ["http", "HTTP"],
    ["https", "HTTPS"],
    ["id", "ID"],
    ["ids", "IDs"],
    ["json", "JSON"],
    ["llm", "LLM"],
    ["mcp", "MCP"],
    ["npm", "npm"],
    ["oauth", "OAuth"],
    ["rgb", "RGB"],
    ["sdk", "SDK"],
    ["ssh", "SSH"],
    ["ssl", "SSL"],
    ["tls", "TLS"],
    ["tui", "TUI"],
    ["ui", "UI"],
    ["uri", "URI"],
    ["url", "URL"],
    ["urls", "URLs"],
    ["yaml", "YAML"],
]);

export function formatSettingLabel(value: string): string {
    const words = value
        .trim()
        .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replaceAll(/[-_.]+/g, " ")
        .split(/\s+/)
        .filter((word) => word !== "");

    return words
        .map((word, index) => {
            const lower = word.toLowerCase();
            const acronym = SETTING_LABEL_ACRONYMS.get(lower);
            if (acronym !== undefined) return acronym;
            return index === 0 ? `${lower.charAt(0).toUpperCase()}${lower.slice(1)}` : lower;
        })
        .join(" ");
}

function schemaTitle(schema: SchemaObject, key: string): string {
    if (isJsonString(schema.title) && schema.title.trim() !== "") {
        const title = schema.title.trim();
        return title === key || !title.includes(" ") ? formatSettingLabel(title) : title;
    }

    return formatSettingLabel(key);
}

function schemaArray(schema: SchemaObject, key: string): readonly JsonValue[] | undefined {
    const value = schema[key];
    return isJsonArray(value) ? value : undefined;
}

function compactExtensionTitle(title: string): string {
    return title.replace(/^pi[\s_-]+/i, "").trim() || title;
}

function contextualSettingLabel(label: string, extensionName: string): string {
    const prefix = compactExtensionTitle(extensionName);
    if (!label.toLocaleLowerCase().startsWith(`${prefix.toLocaleLowerCase()} `)) return label;
    return formatSettingLabel(label.slice(prefix.length + 1));
}

function schemaHasType(schema: SchemaObject, type: string): boolean {
    return schema.type === type || (Array.isArray(schema.type) && schema.type.includes(type));
}

function numericSchemaValue(schema: SchemaObject, key: string): number | undefined {
    const value = schema[key];
    return isJsonNumber(value) && Number.isFinite(value) ? value : undefined;
}

function settingsControlHint(schema: SchemaObject): SettingsControlHint | undefined {
    const hint = schema["x-control"];
    return SETTINGS_CONTROL_HINTS.find((candidate) => candidate === hint);
}

function textPresentationForSchema(
    schema: SchemaObject,
): "color" | "combobox" | "path" | "text" | "textarea" {
    const hint = settingsControlHint(schema);
    if (
        hint === "text" ||
        hint === "textarea" ||
        hint === "color" ||
        hint === "path" ||
        hint === "combobox"
    ) {
        return hint;
    }

    if (schema.format === "color") return "color";
    if (schema.format === "path") return "path";
    if (isJsonString(schema.default) && schema.default.includes("\n")) return "textarea";

    const examples = schemaArray(schema, "examples") ?? [];
    if (examples.some((example) => isJsonString(example) && example.includes("\n"))) {
        return "textarea";
    }

    return (numericSchemaValue(schema, "maxLength") ?? 0) > 200 ? "textarea" : "text";
}

function textSuggestions(schema: SchemaObject): readonly string[] {
    const suggestions: string[] = [];
    for (const example of schemaArray(schema, "examples") ?? []) {
        if (isJsonString(example) && !suggestions.includes(example)) suggestions.push(example);
    }

    return suggestions;
}

function findSchemaById(value: JsonValue, id: string, depth = 0): JsonValue | undefined {
    if (depth > 64) return undefined;

    if (isJsonArray(value)) {
        for (const child of value) {
            const match = findSchemaById(child, id, depth + 1);
            if (match !== undefined) return match;
        }

        return undefined;
    }

    const object = parseSchemaObject(value);
    if (object === undefined) return undefined;
    if (object.$id === id) return object;

    for (const child of Object.values(object)) {
        const match = findSchemaById(child, id, depth + 1);
        if (match !== undefined) return match;
    }

    return undefined;
}

function constraintSummary(schema: SchemaObject): string {
    const constraints: string[] = [];

    const labels: ReadonlyArray<readonly [string, string]> = [
        ["minimum", "min"],
        ["exclusiveMinimum", ">"],
        ["maximum", "max"],
        ["exclusiveMaximum", "<"],
        ["multipleOf", "step"],
        ["minLength", "min length"],
        ["maxLength", "max length"],
        ["minItems", "min items"],
        ["maxItems", "max items"],
        ["format", "format"],
    ];
    for (const [key, label] of labels) {
        const value = schema[key];
        if (isJsonNumber(value) || isJsonString(value)) {
            constraints.push(`${label}: ${String(value)}`);
        }
    }

    if (isJsonString(schema.pattern)) constraints.push(`pattern: ${schema.pattern}`);
    if (schema.uniqueItems === true) constraints.push("unique items");
    return constraints.join(" • ");
}

class SchemaNormalizer {
    private readonly root: SchemaDocument;

    constructor(root: SchemaDocument) {
        this.root = root;
    }

    defaultDocument(): JsonObject {
        const defaults: Record<string, JsonValue> = {};
        for (const [key, childSchema] of Object.entries(this.root.properties)) {
            const childDefault = this.defaultForSchema(childSchema);
            if (childDefault !== NO_DEFAULT) defaults[key] = childDefault;
        }

        return defaults;
    }

    fields(extensionName: string): readonly SettingsField[] {
        const fields: SettingsField[] = [];
        const rootRequired = new Set(
            (schemaArray(this.root, "required") ?? []).filter(isJsonString),
        );
        this.visitProperties(
            this.root.properties,
            [],
            rootRequired,
            this.root,
            extensionName,
            fields,
        );

        return fields;
    }

    private visitProperties(
        properties: SchemaObject,
        prefix: readonly string[],
        requiredNames: ReadonlySet<string>,
        parentSchema: SchemaObject,
        extensionName: string,
        fields: SettingsField[],
    ): void {
        for (const [key, rawSchema] of Object.entries(properties)) {
            if (prefix.length === 0 && key === "$schema") continue;

            const resolved = this.resolveSchemaNode(rawSchema);
            const schema = parseSchemaObject(resolved) ?? parseSchemaObject(rawSchema);
            const path = [...prefix, key];
            const nestedProperties = this.fixedObjectProperties(rawSchema);
            if (
                nestedProperties !== undefined &&
                settingsControlHint(schema ?? {}) !== "json-editor"
            ) {
                const nestedRequired = new Set(
                    (schemaArray(schema ?? {}, "required") ?? []).filter(isJsonString),
                );
                this.visitProperties(
                    nestedProperties,
                    path,
                    nestedRequired,
                    schema ?? {},
                    extensionName,
                    fields,
                );
                continue;
            }

            const fallbackDescription = "No description was provided by the extension.";
            const label = schema === undefined ? schemaTitle({}, key) : schemaTitle(schema, key);

            fields.push({
                path,
                label: contextualSettingLabel(label, extensionName),
                description:
                    schema === undefined
                        ? fallbackDescription
                        : schemaDescription(schema, fallbackDescription),
                constraints: schema === undefined ? "" : constraintSummary(schema),
                required: requiredNames.has(key),
                control: this.controlForSchema(rawSchema),
                choiceDefaults: this.conditionalChoiceDefaults(parentSchema, key),
            });
        }
    }

    private resolveJsonPointer(reference: string): JsonValue | undefined {
        if (!reference.startsWith("#/")) return undefined;

        let current: JsonValue = this.root;

        for (const encodedSegment of reference.slice(2).split("/")) {
            const segment = encodedSegment.replaceAll("~1", "/").replaceAll("~0", "~");
            const object = parseSchemaObject(current);
            const next = object?.[segment];
            if (next === undefined) return undefined;

            current = next;
        }

        return current;
    }

    private resolveSchemaReference(reference: string): JsonValue | undefined {
        return reference.startsWith("#/")
            ? this.resolveJsonPointer(reference)
            : findSchemaById(this.root, reference);
    }

    private resolveSchemaNode(
        value: JsonValue | undefined,
        references: ReadonlySet<string> = new Set(),
    ): JsonValue | undefined {
        const schema = parseSchemaObject(value);
        if (schema === undefined) return isJsonBoolean(value) ? value : undefined;
        if (!isJsonString(schema.$ref)) return schema;
        if (references.has(schema.$ref)) return undefined;

        const target = this.resolveSchemaReference(schema.$ref);
        if (target === undefined) return undefined;
        return this.resolveSchemaNode(target, new Set([...references, schema.$ref]));
    }

    private resolvedSchemaObject(value: JsonValue | undefined): SchemaObject | undefined {
        return parseSchemaObject(this.resolveSchemaNode(value));
    }

    private choiceValues(
        value: JsonValue | undefined,
        references: ReadonlySet<string> = new Set(),
    ): readonly JsonPrimitive[] | undefined {
        const incoming = parseSchemaObject(value);
        let nextReferences = references;
        if (isJsonString(incoming?.$ref)) {
            if (references.has(incoming.$ref)) return undefined;
            nextReferences = new Set([...references, incoming.$ref]);
        }

        const resolved = this.resolveSchemaNode(value, references);
        const schema = parseSchemaObject(resolved);
        if (schema === undefined) return undefined;
        if (isJsonPrimitive(schema.const)) return [schema.const];

        const enumeration = schemaArray(schema, "enum");
        if (enumeration !== undefined && enumeration.every(isJsonPrimitive)) {
            return enumeration;
        }

        const branches = schemaArray(schema, "anyOf") ?? schemaArray(schema, "oneOf");
        if (branches === undefined || branches.length === 0) return undefined;

        const choices: JsonPrimitive[] = [];
        for (const branch of branches) {
            const branchChoices = this.choiceValues(branch, nextReferences);
            if (branchChoices === undefined) return undefined;

            for (const choice of branchChoices) {
                if (!choices.some((candidate) => Object.is(candidate, choice)))
                    choices.push(choice);
            }
        }

        return choices;
    }

    private isStringValueSchema(value: JsonValue | undefined): boolean {
        if (this.resolvedSchemaObject(value)?.type === "string") return true;

        const choices = this.choiceValues(value);
        return choices !== undefined && choices.length > 0 && choices.every(isJsonString);
    }

    private isStringArraySchema(value: JsonValue | undefined): boolean {
        const schema = this.resolvedSchemaObject(value);
        return schema?.type === "array" && this.isStringValueSchema(schema.items);
    }

    private fixedObjectProperties(value: JsonValue | undefined): SchemaObject | undefined {
        const resolved = this.resolveSchemaNode(value);
        const schema = parseSchemaObject(resolved);
        if (schema === undefined || schema.type !== "object") return undefined;
        if (parseSchemaObject(schema.patternProperties) !== undefined) return undefined;

        return parseSchemaObject(schema.properties);
    }

    private conditionalChoiceDefaults(
        parentSchema: SchemaObject,
        propertyKey: string,
    ): SettingsField["choiceDefaults"] {
        const defaults = new Map<JsonPrimitive, Record<string, JsonValue>>();
        for (const rawBranch of schemaArray(parentSchema, "allOf") ?? []) {
            const branch = this.resolvedSchemaObject(rawBranch);
            const condition = this.resolvedSchemaObject(branch?.if);
            const conditionProperties = parseSchemaObject(condition?.properties);
            const conditionProperty = this.resolvedSchemaObject(conditionProperties?.[propertyKey]);
            if (conditionProperty === undefined || !isJsonPrimitive(conditionProperty.const)) {
                continue;
            }

            const consequence = this.resolvedSchemaObject(branch?.then);
            const consequenceProperties = parseSchemaObject(consequence?.properties);
            if (consequenceProperties === undefined) continue;

            const siblingValues = defaults.get(conditionProperty.const) ?? {};
            for (const [key, rawProperty] of Object.entries(consequenceProperties)) {
                if (key === propertyKey) continue;

                const property = this.resolvedSchemaObject(rawProperty);
                if (property !== undefined && isJsonValue(property.default)) {
                    siblingValues[key] = structuredClone(property.default);
                }
            }

            if (Object.keys(siblingValues).length > 0) {
                defaults.set(conditionProperty.const, siblingValues);
            }
        }

        return [...defaults].map(([choice, siblingValues]) => ({ choice, siblingValues }));
    }

    private listPresentation(
        schema: SchemaObject,
    ): Extract<SettingsControl, { readonly _tag: "ListControl" }>["presentation"] {
        const itemSchema = this.resolvedSchemaObject(schema.items);
        if (itemSchema !== undefined && this.isStringValueSchema(itemSchema)) {
            return { _tag: "StringListPresentation" };
        }

        if (itemSchema?.type !== "object") return { _tag: "GenericListPresentation" };

        const properties = this.fixedObjectProperties(itemSchema);
        if (properties === undefined || Object.keys(properties).length !== 2) {
            return { _tag: "GenericListPresentation" };
        }

        const groupKeys = Object.entries(properties)
            .filter(([, property]) => this.resolvedSchemaObject(property)?.type === "string")
            .map(([key]) => key);
        const valuesKeys = Object.entries(properties)
            .filter(([, property]) => this.isStringArraySchema(property))
            .map(([key]) => key);
        const groupKey = groupKeys[0];
        const valuesKey = valuesKeys[0];

        if (
            groupKeys.length !== 1 ||
            valuesKeys.length !== 1 ||
            groupKey === undefined ||
            valuesKey === undefined
        ) {
            return { _tag: "GenericListPresentation" };
        }

        return { _tag: "GroupedStringListPresentation", groupKey, valuesKey };
    }

    private settingsValueNode(
        value: JsonValue | undefined,
        key: string,
        required: boolean,
        references: ReadonlySet<string>,
    ): SettingsValueNode {
        const schema = this.resolvedSchemaObject(value) ?? parseSchemaObject(value) ?? {};
        const fallbackDescription = "No description was provided by the extension.";
        const nodeDefault = this.defaultForSchema(value);

        return {
            label: schemaTitle(schema, key),
            description: schemaDescription(schema, fallbackDescription),
            constraints: constraintSummary(schema),
            required,
            defaultValue: nodeDefault === NO_DEFAULT ? undefined : nodeDefault,
            control: this.controlForSchema(value, references),
        };
    }

    private objectVariantLabel(value: JsonValue | undefined): string | undefined {
        const properties = this.fixedObjectProperties(value);
        if (properties === undefined) return undefined;

        for (const property of Object.values(properties)) {
            const choices = this.choiceValues(property);
            if (choices?.length !== 1) continue;

            const choice = choices[0];
            if (isJsonString(choice)) return formatSettingLabel(choice);
            if (choice !== undefined) return String(choice);
        }

        const schema = this.resolvedSchemaObject(value);
        const required = (schemaArray(schema ?? {}, "required") ?? []).filter(isJsonString);
        const semanticKeys = required.filter((key) => key !== "args" && key !== "fact");
        const semanticKey = semanticKeys.length === 1 ? semanticKeys[0] : undefined;
        if (semanticKey !== undefined) return formatSettingLabel(semanticKey);

        const onlyKey = required.length === 1 ? required[0] : undefined;
        if (onlyKey !== undefined) return formatSettingLabel(onlyKey);
        return undefined;
    }

    private unionVariantLabel(value: JsonValue | undefined, index: number): string {
        const schema = this.resolvedSchemaObject(value) ?? parseSchemaObject(value);
        if (isJsonString(schema?.title) && schema.title.trim() !== "") {
            return schema.title.trim();
        }

        const objectLabel = this.objectVariantLabel(value);
        if (objectLabel !== undefined) return objectLabel;

        const choices = this.choiceValues(value);
        if (choices?.length === 1) {
            const choice = choices[0];
            if (choice === null) return "None";
            return isJsonString(choice) ? formatSettingLabel(choice) : String(choice);
        }

        if (schema !== undefined) {
            if (schemaHasType(schema, "null")) return "None";
            if (schemaHasType(schema, "array")) return "List";
            if (schemaHasType(schema, "object")) return "Object";
            if (schemaHasType(schema, "boolean")) return "Boolean";
            if (schemaHasType(schema, "integer")) return "Integer";
            if (schemaHasType(schema, "number")) return "Number";
            if (schemaHasType(schema, "string")) return "Text";
        }

        return `Option ${index + 1}`;
    }

    private mapControlForSchema(
        schema: SchemaObject,
        references: ReadonlySet<string>,
    ): Extract<SettingsControl, { readonly _tag: "MapControl" }> | undefined {
        const properties = parseSchemaObject(schema.properties);
        if (properties !== undefined && Object.keys(properties).length > 0) return undefined;

        const patterns = parseSchemaObject(schema.patternProperties);
        if (patterns !== undefined) {
            const entries = Object.entries(patterns);
            const entry = entries[0];
            if (entries.length !== 1 || entry === undefined) return undefined;

            return {
                _tag: "MapControl",
                value: this.settingsValueNode(entry[1], "Value", false, references),
                keyPattern: entry[0],
            };
        }

        const additionalProperties = parseSchemaObject(schema.additionalProperties);
        if (additionalProperties === undefined) return undefined;

        return {
            _tag: "MapControl",
            value: this.settingsValueNode(additionalProperties, "Value", false, references),
            keyPattern: undefined,
        };
    }

    private stringOnlySchema(value: JsonValue | undefined, depth = 0): boolean {
        if (depth > 64) return false;

        const schema = this.resolvedSchemaObject(value);
        if (schema === undefined) return false;
        if (schemaHasType(schema, "string")) return true;

        const choices = this.choiceValues(schema);
        if (choices !== undefined) return choices.every(isJsonString);

        const branches = schemaArray(schema, "anyOf") ?? schemaArray(schema, "oneOf");
        return (
            branches !== undefined &&
            branches.length > 0 &&
            branches.every((branch) => this.stringOnlySchema(branch, depth + 1))
        );
    }

    private stringSuggestionsForSchema(value: JsonValue | undefined): readonly string[] {
        const suggestions: string[] = [];

        const visit = (candidate: JsonValue | undefined, depth: number): void => {
            if (depth > 64) return;

            const schema = this.resolvedSchemaObject(candidate);
            if (schema === undefined) return;

            for (const example of schemaArray(schema, "examples") ?? []) {
                if (isJsonString(example) && !suggestions.includes(example)) {
                    suggestions.push(example);
                }
            }

            const choices = this.choiceValues(schema);
            if (choices !== undefined) {
                for (const choice of choices) {
                    if (isJsonString(choice) && !suggestions.includes(choice)) {
                        suggestions.push(choice);
                    }
                }

                return;
            }

            for (const branch of schemaArray(schema, "anyOf") ??
                schemaArray(schema, "oneOf") ??
                []) {
                visit(branch, depth + 1);
            }
        };

        visit(value, 0);

        return suggestions;
    }

    private controlForSchema(
        value: JsonValue | undefined,
        references: ReadonlySet<string> = new Set(),
    ): SettingsControl {
        if (value === false) {
            return {
                _tag: "ReadOnlyControl",
                reason: "This schema does not accept a value.",
                fixedValue: undefined,
            };
        }

        if (value === true) return { _tag: "JsonControl", expected: "JSON value" };

        const incoming = parseSchemaObject(value);
        if (isJsonString(incoming?.$ref)) {
            if (references.has(incoming.$ref)) {
                return { _tag: "JsonControl", expected: "recursive JSON value" };
            }

            const target = this.resolveSchemaReference(incoming.$ref);
            if (target === undefined) {
                return { _tag: "JsonControl", expected: "JSON value for an unresolved schema" };
            }

            return this.controlForSchema(target, new Set([...references, incoming.$ref]));
        }

        const resolved = this.resolveSchemaNode(value);
        const schema = parseSchemaObject(resolved);
        if (schema === undefined) {
            return { _tag: "JsonControl", expected: "JSON value matching the extension schema" };
        }

        if (schema.readOnly === true) {
            return {
                _tag: "ReadOnlyControl",
                reason: "The extension marks this setting read-only.",
                fixedValue: undefined,
            };
        }

        if (settingsControlHint(schema) === "json-editor") {
            return { _tag: "JsonControl", expected: "JSON value matching the extension schema" };
        }

        const choices = this.choiceValues(resolved);
        if (choices !== undefined) {
            if (choices.length === 1) {
                return {
                    _tag: "ReadOnlyControl",
                    reason: "This setting has one fixed value.",
                    fixedValue: choices[0],
                };
            }

            const hint = settingsControlHint(schema);
            let presentation: "combobox" | "segmented" | "select";
            if (hint === "combobox" || hint === "segmented" || hint === "select") {
                presentation = hint;
            } else {
                presentation = choices.length <= 6 ? "segmented" : "select";
            }

            return { _tag: "ChoiceControl", choices, presentation };
        }

        const branches = schemaArray(schema, "anyOf") ?? schemaArray(schema, "oneOf");
        if (
            branches !== undefined &&
            branches.length > 0 &&
            settingsControlHint(schema) === "combobox" &&
            this.stringOnlySchema(resolved)
        ) {
            return {
                _tag: "TextControl",
                editor: "inline",
                presentation: "combobox",
                suggestions: this.stringSuggestionsForSchema(resolved),
                minLength: 0,
            };
        }

        if (branches !== undefined && branches.length > 0) {
            return {
                _tag: "UnionControl",
                variants: branches.map((branch, index) => {
                    const label = this.unionVariantLabel(branch, index);
                    return {
                        label,
                        node: this.settingsValueNode(branch, label, true, references),
                    };
                }),
            };
        }

        if (schemaHasType(schema, "boolean")) return { _tag: "BooleanControl" };

        if (schemaHasType(schema, "string")) {
            const presentation = textPresentationForSchema(schema);
            return {
                _tag: "TextControl",
                editor: presentation === "textarea" ? "multiline" : "inline",
                presentation,
                suggestions: textSuggestions(schema),
                minLength: numericSchemaValue(schema, "minLength") ?? 0,
            };
        }

        if (schemaHasType(schema, "integer") || schemaHasType(schema, "number")) {
            const minimum = numericSchemaValue(schema, "minimum");
            const exclusiveMinimum = numericSchemaValue(schema, "exclusiveMinimum");
            const maximum = numericSchemaValue(schema, "maximum");
            const exclusiveMaximum = numericSchemaValue(schema, "exclusiveMaximum");
            const hint = settingsControlHint(schema);
            let presentation: "numeric" | "slider";

            if (hint === "numeric" || hint === "slider") presentation = hint;
            else {
                const hasMinimum = minimum !== undefined || exclusiveMinimum !== undefined;
                const hasMaximum = maximum !== undefined || exclusiveMaximum !== undefined;
                presentation = hasMinimum && hasMaximum ? "slider" : "numeric";
            }

            return {
                _tag: "NumberControl",
                presentation,
                integer: schemaHasType(schema, "integer"),
                minimum,
                exclusiveMinimum,
                maximum,
                exclusiveMaximum,
                multipleOf: numericSchemaValue(schema, "multipleOf"),
            };
        }

        if (schemaHasType(schema, "array")) {
            const itemSchema = schema.items;

            return {
                _tag: "ListControl",
                expected: "JSON array",
                presentation: this.listPresentation(schema),
                item: this.settingsValueNode(itemSchema, "Entry", true, references),
                minItems: Math.max(0, numericSchemaValue(schema, "minItems") ?? 0),
                maxItems: numericSchemaValue(schema, "maxItems"),
            };
        }

        if (schemaHasType(schema, "null")) return { _tag: "NullControl" };

        if (schemaHasType(schema, "object") || parseSchemaObject(schema.properties) !== undefined) {
            const mapControl = this.mapControlForSchema(schema, references);
            if (mapControl !== undefined) return mapControl;

            const properties = parseSchemaObject(schema.properties);
            if (properties !== undefined) {
                const required = new Set(
                    (schemaArray(schema, "required") ?? []).filter(isJsonString),
                );

                return {
                    _tag: "ObjectControl",
                    properties: Object.entries(properties).map(([key, property]) => ({
                        key,
                        node: this.settingsValueNode(property, key, required.has(key), references),
                    })),
                };
            }

            return { _tag: "JsonControl", expected: "JSON object" };
        }

        return { _tag: "JsonControl", expected: "JSON value matching the extension schema" };
    }

    private defaultForSchema(
        value: JsonValue | undefined,
        references: ReadonlySet<string> = new Set(),
    ): JsonValue | typeof NO_DEFAULT {
        const incoming = parseSchemaObject(value);
        let nextReferences = references;
        if (isJsonString(incoming?.$ref)) {
            if (references.has(incoming.$ref)) return NO_DEFAULT;
            nextReferences = new Set([...references, incoming.$ref]);
        }

        const resolved = this.resolveSchemaNode(value, references);
        const schema = parseSchemaObject(resolved);
        if (schema === undefined || !("default" in schema) || !isJsonValue(schema.default)) {
            return NO_DEFAULT;
        }

        const rawDefault = structuredClone(schema.default);
        if (!isJsonObject(rawDefault)) return rawDefault;

        const properties = this.fixedObjectProperties(resolved);
        if (properties === undefined) return rawDefault;

        const defaults = { ...rawDefault };
        for (const [key, childSchema] of Object.entries(properties)) {
            if (key in defaults) continue;

            const childDefault = this.defaultForSchema(childSchema, nextReferences);
            if (childDefault !== NO_DEFAULT) defaults[key] = childDefault;
        }

        return defaults;
    }
}

export function materializeSettingsValue(node: SettingsValueNode): JsonValue | undefined {
    if (node.defaultValue !== undefined) return structuredClone(node.defaultValue);

    switch (node.control._tag) {
        case "BooleanControl":
            return false;
        case "ChoiceControl":
            return node.control.choices[0];
        case "JsonControl":
            return undefined;
        case "ListControl": {
            const values: JsonValue[] = [];
            for (let index = 0; index < node.control.minItems; index += 1) {
                const item = materializeSettingsValue(node.control.item);
                if (item === undefined) return undefined;

                values.push(item);
            }

            return values;
        }
        case "MapControl":
            return {};
        case "NullControl":
            return null;
        case "NumberControl": {
            const minimum = node.control.minimum;
            if (minimum !== undefined) return minimum;

            const exclusiveMinimum = node.control.exclusiveMinimum;
            if (exclusiveMinimum === undefined) return 0;
            return node.control.integer ? Math.floor(exclusiveMinimum) + 1 : exclusiveMinimum + 1;
        }
        case "ObjectControl": {
            const value: Record<string, JsonValue> = {};
            for (const property of node.control.properties) {
                if (!property.node.required && property.node.defaultValue === undefined) continue;

                const child = materializeSettingsValue(property.node);
                if (child === undefined) {
                    if (property.node.required) return undefined;
                    continue;
                }

                value[property.key] = child;
            }

            return value;
        }
        case "ReadOnlyControl":
            return node.control.fixedValue;
        case "TextControl":
            return node.control.suggestions[0] ?? "value".padEnd(node.control.minLength, "x");
        case "UnionControl":
            for (const variant of node.control.variants) {
                const value = materializeSettingsValue(variant.node);
                if (value !== undefined) return value;
            }

            return undefined;
    }
}

function extensionTitle(schemaTitleValue: string): string {
    const title = schemaTitleValue.replace(/ settings$/i, "").trim();
    return title === "" ? schemaTitleValue : title;
}

export function parseExtensionSettingsSchema(
    id: string,
    schemaPath: string,
    schemaText: string,
): ParseExtensionSchemaOutcome {
    if (!SETTINGS_ID_PATTERN.test(id)) {
        return {
            _tag: "InvalidSchema",
            message: "The schema filename has an invalid settings ID.",
        };
    }

    const raw = parseJsonText(schemaText);
    const document = raw === undefined ? undefined : parseSchemaDocument(raw);
    if (document === undefined) {
        return {
            _tag: "InvalidSchema",
            message: "The file is not a generated Pi extension settings schema.",
        };
    }

    if (!IsSchema(document)) {
        return { _tag: "InvalidSchema", message: "The schema document is not usable by TypeBox." };
    }

    const metadata = parseSchemaObject(document.properties.$schema);
    const schemaReference = `./schemas/${id}.schema.json`;
    if (
        metadata?.type !== "string" ||
        metadata.default !== schemaReference ||
        metadata.description !== "JSON Schema used by editors for this settings file."
    ) {
        return {
            _tag: "InvalidSchema",
            message: "The schema does not carry the generated extension-settings marker.",
        };
    }

    try {
        const title = extensionTitle(document.title);
        const normalizer = new SchemaNormalizer(document);
        const defaultDocument = normalizer.defaultDocument();
        if (!Value.Check(document, defaultDocument)) {
            return { _tag: "InvalidSchema", message: "The schema defaults are invalid." };
        }

        return {
            _tag: "ParsedSchema",
            schema: {
                id,
                title,
                description: document.description,
                schemaPath,
                schemaText,
                schemaReference,
                schema: document,
                defaultDocument,
                fields: normalizer.fields(title),
            },
        };
    } catch {
        return {
            _tag: "InvalidSchema",
            message: "The schema uses constraints that the settings editor cannot validate.",
        };
    }
}

function safeValidationPath(schema: TSchema, instancePath: string): string {
    if (instancePath === "") return "/";

    let current: unknown = schema;
    const segments: string[] = [];
    for (const segment of instancePath.slice(1).split("/")) {
        const name = segment.replaceAll("~1", "/").replaceAll("~0", "~");
        if (
            isJsonObjectBoundary(current) &&
            isJsonObject(current.properties) &&
            Object.hasOwn(current.properties, name)
        ) {
            segments.push(segment);
            current = current.properties[name];
        } else if (
            isJsonObjectBoundary(current) &&
            current.type === "array" &&
            /^\d+$/.test(name)
        ) {
            segments.push("<index>");
            current = current.items;
        } else {
            segments.push("<key>");
            current = undefined;
        }
    }

    return `/${segments.join("/")}`;
}

export function parseSettingsDocument(
    extensionSchema: ExtensionSettingsSchema,
    text: string,
): ParseSettingsDocumentOutcome {
    const raw = parseJsonText(text);
    if (raw === undefined) {
        return {
            _tag: "InvalidDocument",
            message: "Settings contain malformed JSON.",
            issues: [],
        };
    }

    try {
        if (!Value.Check(extensionSchema.schema, raw)) {
            const issues = [...Value.Errors(extensionSchema.schema, raw)].map(
                (issue) =>
                    `${safeValidationPath(extensionSchema.schema, issue.instancePath)}: Setting failed validation`,
            );
            return {
                _tag: "InvalidDocument",
                message: "Settings do not match the extension schema.",
                issues,
            };
        }

        const decoded: unknown = Value.Decode(extensionSchema.schema, raw);
        const document = isJsonObjectBoundary(decoded) ? decoded : undefined;
        if (document === undefined) {
            return {
                _tag: "InvalidDocument",
                message: "Settings did not decode to a JSON object.",
                issues: [],
            };
        }

        return { _tag: "ParsedDocument", document };
    } catch {
        return {
            _tag: "InvalidDocument",
            message: "Settings could not be validated by TypeBox.",
            issues: [],
        };
    }
}

export function parseSettingsValue(text: string): ParseSettingsValueOutcome {
    const raw = parseJsonText(text);
    if (raw === undefined) {
        return { _tag: "InvalidValue", message: "Enter a valid JSON value." };
    }

    return { _tag: "ParsedValue", value: raw };
}
