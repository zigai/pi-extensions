import type { TLocalizedValidationError } from "typebox/error";
import Schema from "../typebox-schema.ts";
import { validateArgumentDefinitions, validateArgumentValue } from "../schema.ts";
import { createSafeRecord } from "./guards.ts";
import {
    BooleanSkillArgumentYamlSchema,
    EnumSkillArgumentYamlSchema,
    MultiEnumSkillArgumentYamlSchema,
    StringListSkillArgumentYamlSchema,
    KeyValueSkillArgumentYamlSchema,
    NumberSkillArgumentYamlSchema,
    StringSkillArgumentYamlSchema,
    UnknownRecordYamlSchema,
    type BooleanSkillArgumentYaml,
    type EnumSkillArgumentYaml,
    type MultiEnumSkillArgumentYaml,
    type StringListSkillArgumentYaml,
    type KeyValueSkillArgumentYaml,
    type NumberSkillArgumentYaml,
    type SkillArgumentUiYaml,
    type SkillArgumentYaml,
    type StringSkillArgumentYaml,
} from "./schema.ts";
import { createDefinitionDiagnostic } from "../diagnostics.ts";
import { skillArgumentDiagnostics } from "./diagnostics.ts";
import type { DefinitionDiagnostic } from "../types.ts";
import type {
    ArgumentDefinition,
    ArgumentUi,
    BooleanArgumentDefinition,
    EnumArgumentDefinition,
    MultiEnumArgumentDefinition,
    StringListArgumentDefinition,
    KeyValueArgumentDefinition,
    NumberArgumentDefinition,
    RawSkillArguments,
    SkillArgumentDiagnostic,
    SkillArgumentNormalizationResult,
    StringArgumentDefinition,
} from "./types.ts";

type SupportedSkillArgumentType = ArgumentDefinition["type"];

type SkillArgumentSchema =
    | typeof StringSkillArgumentYamlSchema
    | typeof NumberSkillArgumentYamlSchema
    | typeof BooleanSkillArgumentYamlSchema
    | typeof EnumSkillArgumentYamlSchema
    | typeof MultiEnumSkillArgumentYamlSchema
    | typeof StringListSkillArgumentYamlSchema
    | typeof KeyValueSkillArgumentYamlSchema;

const SUPPORTED_WIDGETS: ReadonlySet<string> = new Set([
    "text",
    "textarea",
    "number",
    "toggle",
    "select",
    "radio",
    "multiselect",
    "path",
    "file",
    "directory",
    "command",
    "secret",
    "list",
    "key-value",
    "duration",
    "date",
    "time",
    "datetime",
    "url",
    "email",
    "json",
    "code",
    "stepper",
    "readonly",
    "computed",
    "confirm",
]);

type SkillDiagnosticInput = string | DefinitionDiagnostic;

function pointerSegments(pointer: string): string[] {
    if (pointer.length === 0) {
        return [];
    }

    return pointer
        .slice(1)
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function pathLabel(name: string, segments: readonly string[]): string {
    if (segments.length === 0) {
        return name;
    }

    return `${name}.${segments.join(".")}`;
}

function valueAtPath(value: unknown, segments: readonly string[]): unknown {
    let current = value;

    for (const segment of segments) {
        if (!Schema.Check(UnknownRecordYamlSchema, current)) {
            return undefined;
        }

        current = current[segment];
    }

    return current;
}

function normalizeArgumentType(type: unknown): SupportedSkillArgumentType | undefined {
    if (type === "string" || type === "number" || type === "boolean" || type === "enum") {
        return type;
    }

    if (type === "multi_enum" || type === "multi-enum") {
        return "multi-enum";
    }

    if (type === "string_list" || type === "string-list") {
        return "string-list";
    }

    if (type === "key_value" || type === "key-value") {
        return "key-value";
    }

    return undefined;
}

function schemaForArgumentType(type: SupportedSkillArgumentType): SkillArgumentSchema {
    switch (type) {
        case "string":
            return StringSkillArgumentYamlSchema;
        case "number":
            return NumberSkillArgumentYamlSchema;
        case "boolean":
            return BooleanSkillArgumentYamlSchema;
        case "enum":
            return EnumSkillArgumentYamlSchema;
        case "multi-enum":
            return MultiEnumSkillArgumentYamlSchema;
        case "string-list":
            return StringListSkillArgumentYamlSchema;
        case "key-value":
            return KeyValueSkillArgumentYamlSchema;
    }
}

function hasTypeKey(raw: Record<string, unknown>): boolean {
    return Object.hasOwn(raw, "type");
}

function unsupportedFieldMessage(name: string, segments: readonly string[]): string {
    const label = pathLabel(name, segments);
    const field = segments.join(".");
    if (field === "aliases") {
        return `${label} is not supported`;
    }

    if (field === "ui.custom") {
        return `${label} is not supported in skill YAML`;
    }

    return `${label} is not a supported typed skill argument field`;
}

function fieldTypeMessage(
    name: string,
    type: SupportedSkillArgumentType,
    raw: Record<string, unknown>,
    segments: readonly string[],
): string {
    const field = segments.join(".");
    const label = pathLabel(name, segments);
    const value = valueAtPath(raw, segments);

    if (field === "type") {
        return `${name}.type must be one of: string, number, boolean, enum, multi_enum`;
    }

    if (field === "description" || field === "title" || field === "placeholder") {
        return `${label} must be a string`;
    }

    if (field === "required" || field === "integer" || field === "rest") {
        if (field === "rest" && value === true && type !== "string" && type !== "multi-enum") {
            return `${label} is only valid for string or multi-enum arguments`;
        }

        return `${label} must be a boolean`;
    }

    if (field === "position" || field === "min_length" || field === "max_length") {
        return `${label} must be a non-negative integer`;
    }

    if (field === "min_items" || field === "max_items") {
        return `${label} must be a non-negative integer`;
    }

    if (field === "min" || field === "max") {
        return `${label} must be a finite number`;
    }

    if (field === "occurrence") {
        if (value === "append" && type !== "multi-enum") {
            return `${label} append is only valid for multi-enum arguments`;
        }

        return `${label} must be one of: error, first, last, append`;
    }

    if (field === "ui") {
        return `${label} must be an object`;
    }

    if (field === "ui.widget") {
        if (value === "custom") {
            return `${label} custom is not supported in skill YAML`;
        }

        return `${label} must be one of: ${[...SUPPORTED_WIDGETS].join(", ")}`;
    }

    if (field === "ui.rows") {
        return `${label} must be a positive integer`;
    }

    if (field === "ui.title") {
        return `${label} must be a string`;
    }

    if (field === "values") {
        return `${label} must be a non-empty list of strings`;
    }

    if (field.startsWith("values.")) {
        return `${name}.values must be a non-empty list of strings`;
    }

    if (field === "option_descriptions") {
        return `${label} must be an object of enum values to non-empty descriptions`;
    }

    if (field.startsWith("option_descriptions.")) {
        return `${name}.option_descriptions values must be non-empty strings`;
    }

    if (field === "default") {
        if (type === "number") {
            return `${label} must be a finite number`;
        }

        if (type === "boolean") {
            return `${label} must be a boolean`;
        }

        if (type === "multi-enum") {
            return `${label} must be a list of strings`;
        }

        return `${label} must be a string`;
    }

    if (field.startsWith("default.")) {
        if (type === "multi-enum") {
            return `${name}.default must be a list of strings`;
        }

        return `${name}.default must be a string`;
    }

    return `${label} is invalid`;
}

function schemaErrorMessages(
    name: string,
    type: SupportedSkillArgumentType,
    raw: Record<string, unknown>,
    error: TLocalizedValidationError,
): string[] {
    const baseSegments = pointerSegments(error.instancePath);

    if (error.keyword === "additionalProperties") {
        return error.params.additionalProperties.map((property) =>
            unsupportedFieldMessage(name, [...baseSegments, property]),
        );
    }

    if (error.keyword === "not") {
        return [`${name}: required arguments may not define a default`];
    }

    return [fieldTypeMessage(name, type, raw, baseSegments)];
}

function normalizeUi(raw: SkillArgumentUiYaml | undefined): ArgumentUi | undefined {
    if (raw === undefined) {
        return undefined;
    }

    const ui: ArgumentUi = {};
    if (raw.widget !== undefined) {
        ui.widget = raw.widget;
    }

    if (raw.rows !== undefined) {
        ui.rows = raw.rows;
    }

    if (raw.title !== undefined) {
        ui.title = raw.title;
    }

    if (raw.disabled !== undefined) {
        ui.disabled = raw.disabled;
    }

    if (raw.visible_when !== undefined) {
        ui.visibleWhen = raw.visible_when;
    }

    if (raw.enabled_when !== undefined) {
        ui.enabledWhen = raw.enabled_when;
    }

    if (raw.required_when !== undefined) {
        ui.requiredWhen = raw.required_when;
    }

    if (raw.section !== undefined) {
        ui.section = raw.section;
    }

    if (raw.advanced !== undefined) {
        ui.advanced = raw.advanced;
    }

    if (raw.copy_from !== undefined) {
        ui.copyFrom = raw.copy_from;
    }

    if (Object.keys(ui).length > 0) {
        return ui;
    }

    return undefined;
}

function applySharedFields<Definition extends ArgumentDefinition>(
    definition: Definition,
    raw: SkillArgumentYaml,
): Definition {
    if (raw.description !== undefined) {
        definition.description = raw.description;
    }

    if (raw.examples !== undefined) {
        definition.examples = raw.examples;
    }

    if (raw.title !== undefined) {
        definition.title = raw.title;
    }

    if (raw.required !== undefined) {
        definition.required = raw.required;
    }

    if (raw.placeholder !== undefined) {
        definition.placeholder = raw.placeholder;
    }

    if (raw.occurrence !== undefined) {
        definition.occurrence = raw.occurrence;
    }

    if (raw.position !== undefined) {
        definition.position = raw.position;
    }

    if (raw.rest !== undefined) {
        definition.rest = raw.rest;
    }

    const ui = normalizeUi(raw.ui);
    if (ui !== undefined) {
        definition.ui = ui;
    }

    return definition;
}

class SkillArgumentNormalizer {
    private readonly diagnostics: SkillArgumentDiagnostic[] = [];

    private push(...items: SkillDiagnosticInput[]): void {
        for (const item of items) {
            if (typeof item === "string") {
                this.diagnostics.push(
                    createDefinitionDiagnostic({
                        code: "skill.argument.invalid",
                        message: item,
                    }),
                );
            } else {
                this.diagnostics.push(...skillArgumentDiagnostics([item]));
            }
        }
    }

    private parseSkillArgumentYaml(
        name: string,
        raw: Record<string, unknown>,
    ): SkillArgumentYaml | undefined {
        const type = normalizeArgumentType(raw.type);
        if (type === undefined) {
            this.push(`${name}.type must be one of: string, number, boolean, enum, multi_enum`);
            return undefined;
        }

        const schema = schemaForArgumentType(type);
        if (Schema.Check(schema, raw)) {
            return raw;
        }

        const [, errors] = Schema.Errors(schema, raw);
        for (const error of errors) {
            this.push(...schemaErrorMessages(name, type, raw, error));
        }

        return undefined;
    }

    private validateDefault(name: string, definition: ArgumentDefinition): void {
        if (definition.default === undefined) {
            return;
        }

        const validation = validateArgumentValue(name, definition, definition.default);
        if (!validation.ok) {
            this.push(`${name}.default ${validation.message}`);
        }
    }

    private assignStringConstraints(
        name: string,
        definition: StringArgumentDefinition,
        raw: StringSkillArgumentYaml,
    ): void {
        if (raw.min_length !== undefined) {
            definition.minLength = raw.min_length;
        }

        if (raw.max_length !== undefined) {
            definition.maxLength = raw.max_length;
        }

        if (
            definition.minLength !== undefined &&
            definition.maxLength !== undefined &&
            definition.minLength > definition.maxLength
        ) {
            this.push(`${name}.min_length must be less than or equal to max_length`);
        }

        if (raw.pattern !== undefined) {
            try {
                new RegExp(raw.pattern);
                definition.pattern = raw.pattern;
            } catch {
                this.push(`${name}.pattern must be a valid regular expression`);
            }
        }

        if (raw.format !== undefined) {
            definition.format = raw.format;
        }

        if (raw.sensitive !== undefined) {
            definition.sensitive = raw.sensitive;
        }
    }

    private assignMultiEnumConstraints(
        name: string,
        definition: MultiEnumArgumentDefinition,
        raw: MultiEnumSkillArgumentYaml,
    ): void {
        if (raw.min_items !== undefined) {
            definition.minItems = raw.min_items;
        }

        if (raw.max_items !== undefined) {
            definition.maxItems = raw.max_items;
        }

        if (
            definition.minItems !== undefined &&
            definition.maxItems !== undefined &&
            definition.minItems > definition.maxItems
        ) {
            this.push(`${name}.min_items must be less than or equal to max_items`);
        }
    }

    private normalizeStringArgument(
        name: string,
        raw: StringSkillArgumentYaml,
    ): StringArgumentDefinition {
        const definition: StringArgumentDefinition = applySharedFields({ type: "string" }, raw);
        this.assignStringConstraints(name, definition, raw);

        if (raw.default !== undefined) {
            definition.default = raw.default;
        }

        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeBooleanArgument(
        name: string,
        raw: BooleanSkillArgumentYaml,
    ): BooleanArgumentDefinition {
        const definition: BooleanArgumentDefinition = applySharedFields({ type: "boolean" }, raw);
        if (raw.default !== undefined) {
            definition.default = raw.default;
        }

        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeNumberArgument(
        name: string,
        raw: NumberSkillArgumentYaml,
    ): NumberArgumentDefinition {
        const definition: NumberArgumentDefinition = applySharedFields({ type: "number" }, raw);
        if (raw.integer !== undefined) {
            definition.integer = raw.integer;
        }

        if (raw.min !== undefined) {
            definition.min = raw.min;
        }

        if (raw.max !== undefined) {
            definition.max = raw.max;
        }

        if (raw.step !== undefined) {
            definition.step = raw.step;
        }

        if (raw.unit !== undefined) {
            definition.unit = raw.unit;
        }

        if (
            definition.min !== undefined &&
            definition.max !== undefined &&
            definition.min > definition.max
        ) {
            this.push(`${name}.min must be less than or equal to max`);
        }

        if (raw.default !== undefined) {
            definition.default = raw.default;
        }

        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeEnumArgument(
        name: string,
        raw: EnumSkillArgumentYaml,
    ): EnumArgumentDefinition {
        const definition: EnumArgumentDefinition = applySharedFields(
            { type: "enum", values: raw.values },
            raw,
        );
        if (raw.option_descriptions !== undefined) {
            definition.optionDescriptions = raw.option_descriptions;
        }

        if (raw.default !== undefined) {
            definition.default = raw.default;
        }

        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeMultiEnumArgument(
        name: string,
        raw: MultiEnumSkillArgumentYaml,
    ): MultiEnumArgumentDefinition {
        const definition: MultiEnumArgumentDefinition = applySharedFields(
            { type: "multi-enum", values: raw.values },
            raw,
        );
        this.assignMultiEnumConstraints(name, definition, raw);

        if (raw.default !== undefined) {
            definition.default = raw.default;
        }

        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeStringListArgument(
        name: string,
        raw: StringListSkillArgumentYaml,
    ): StringListArgumentDefinition {
        const definition: StringListArgumentDefinition = applySharedFields(
            { type: "string-list" },
            raw,
        );
        if (raw.min_items !== undefined) definition.minItems = raw.min_items;
        if (raw.max_items !== undefined) definition.maxItems = raw.max_items;
        if (raw.default !== undefined) definition.default = raw.default;
        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeKeyValueArgument(
        name: string,
        raw: KeyValueSkillArgumentYaml,
    ): KeyValueArgumentDefinition {
        const definition: KeyValueArgumentDefinition = applySharedFields(
            { type: "key-value" },
            raw,
        );
        if (raw.min_items !== undefined) definition.minItems = raw.min_items;
        if (raw.max_items !== undefined) definition.maxItems = raw.max_items;
        if (raw.default !== undefined) definition.default = raw.default;
        this.validateDefault(name, definition);

        return definition;
    }

    private normalizeParsedArgument(name: string, raw: SkillArgumentYaml): ArgumentDefinition {
        switch (raw.type) {
            case "string":
                return this.normalizeStringArgument(name, raw);
            case "boolean":
                return this.normalizeBooleanArgument(name, raw);
            case "number":
                return this.normalizeNumberArgument(name, raw);
            case "enum":
                return this.normalizeEnumArgument(name, raw);
            case "multi_enum":
            case "multi-enum":
                return this.normalizeMultiEnumArgument(name, raw);
            case "string_list":
            case "string-list":
                return this.normalizeStringListArgument(name, raw);
            case "key_value":
            case "key-value":
                return this.normalizeKeyValueArgument(name, raw);
        }
    }

    private flattenRawArguments(
        rawArguments: RawSkillArguments,
        prefix = "",
    ): Array<[string, Record<string, unknown>]> {
        const entries: Array<[string, Record<string, unknown>]> = [];
        for (const [key, value] of Object.entries(rawArguments)) {
            let name = key;
            if (prefix.length > 0) {
                name = `${prefix}.${key}`;
            }

            if (!Schema.Check(UnknownRecordYamlSchema, value)) {
                this.push(`${name}: argument definition must be an object`);
                continue;
            }

            if (hasTypeKey(value)) {
                entries.push([name, value]);
                continue;
            }

            entries.push(...this.flattenRawArguments(value, name));
        }

        return entries;
    }

    normalize(rawArguments: unknown): SkillArgumentNormalizationResult {
        if (!Schema.Check(UnknownRecordYamlSchema, rawArguments)) {
            const messages = ["arguments must be an object"];

            return {
                args: createSafeRecord<ArgumentDefinition>(),
                diagnostics: messages.map((message) =>
                    createDefinitionDiagnostic({ code: "skill.argument.invalid", message }),
                ),
            };
        }

        const normalizedEntries: Array<readonly [string, ArgumentDefinition]> = [];
        for (const [name, raw] of this.flattenRawArguments(rawArguments)) {
            const parsed = this.parseSkillArgumentYaml(name, raw);
            if (parsed === undefined) {
                continue;
            }

            normalizedEntries.push([name, this.normalizeParsedArgument(name, parsed)]);
        }

        const args = createSafeRecord<ArgumentDefinition>();
        for (const [name, definition] of normalizedEntries) {
            args[name] = definition;
        }

        this.push(...validateArgumentDefinitions(args));

        return { args, diagnostics: this.diagnostics };
    }
}

/**
 * Normalize a skill frontmatter `arguments` object into typed command argument definitions.
 *
 * Invalid entries are skipped and described in structured diagnostics so callers can surface a
 * single descriptive schema error for the skill.
 */
export function normalizeSkillArguments(rawArguments: unknown): SkillArgumentNormalizationResult {
    return new SkillArgumentNormalizer().normalize(rawArguments);
}
