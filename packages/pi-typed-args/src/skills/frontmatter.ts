import { createRequire } from "node:module";
import type { TLocalizedValidationError } from "typebox/error";
import Schema from "../typebox-schema.ts";
import { createDefinitionDiagnostic } from "../diagnostics.ts";
import { SkillFrontmatterYamlSchema } from "./schema.ts";
import type {
    ParseSkillMarkdownResult,
    SkillArgumentDiagnostic,
    SkillFrontmatter,
} from "./types.ts";

const localRequire = createRequire(import.meta.url);
let cachedYamlModule: typeof import("yaml") | undefined;

function loadYamlModule(): typeof import("yaml") {
    // SAFETY: yaml is a declared dependency of pi-typed-args with typed exports.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: yaml is a declared dependency with typed exports.
    cachedYamlModule ??= localRequire("yaml") as typeof import("yaml");
    return cachedYamlModule;
}

const FRONTMATTER_PATTERN = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)([\s\S]*)$/;
const SIMPLE_YAML_LINE_PATTERN = /^([A-Za-z0-9_-]+):[ \t]+(.+?)[ \t]*$/;
const YAML_NON_STRING_SCALAR_PATTERN =
    /^(?:true|false|yes|no|on|off|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|[+-]?\.inf|\.nan)$/i;
const YAML_SPECIAL_PLAIN_VALUE_PATTERN = /^[[{!&*>|%@`,?]|:[ \t]|#/;

function parseSimpleYamlScalar(rawValue: string): string | undefined {
    if (rawValue.length === 0) return undefined;

    if (rawValue.startsWith('"')) {
        if (!rawValue.endsWith('"') || rawValue.length < 2) return undefined;
        try {
            const parsed: unknown = JSON.parse(rawValue);
            if (typeof parsed === "string") return parsed;
            return undefined;
        } catch {
            return undefined;
        }
    }

    if (rawValue.startsWith("'")) {
        if (!rawValue.endsWith("'") || rawValue.length < 2) return undefined;

        const inner = rawValue.slice(1, -1);
        if (inner.includes("'")) return undefined;
        return inner;
    }

    if (YAML_SPECIAL_PLAIN_VALUE_PATTERN.test(rawValue)) return undefined;
    if (YAML_NON_STRING_SCALAR_PATTERN.test(rawValue)) return undefined;

    return rawValue;
}

/**
 * Strictly parses flat single-line YAML frontmatter without `arguments`, `metadata`, or
 * `form_title`, avoiding `yaml` and `typebox/schema` loads for ordinary skills. Returns
 * `undefined` on any complex or potentially invalid YAML so the full parser handles it.
 */
export function tryParseSimpleFlatFrontmatter(yamlText: string): SkillFrontmatter | undefined {
    const lines = yamlText.split(/\r?\n/);
    const seenKeys = new Set<string>();

    const frontmatter: SkillFrontmatter = {};
    let keyCount = 0;

    for (const line of lines) {
        if (line.trim().length === 0 || line.startsWith("#")) continue;

        const match = SIMPLE_YAML_LINE_PATTERN.exec(line);
        if (match === null) return undefined;

        const key = match[1];
        const rawValue = match[2];
        if (key === undefined || rawValue === undefined) return undefined;

        if (
            seenKeys.has(key) ||
            key === "arguments" ||
            key === "metadata" ||
            key === "form_title"
        ) {
            return undefined;
        }

        seenKeys.add(key);
        keyCount += 1;

        if (key === "name") {
            const parsed = parseSimpleYamlScalar(rawValue);
            if (parsed === undefined) return undefined;

            frontmatter.name = parsed;
        } else if (key === "description") {
            const parsed = parseSimpleYamlScalar(rawValue);
            if (parsed === undefined) return undefined;

            frontmatter.description = parsed;
        } else if (
            !YAML_NON_STRING_SCALAR_PATTERN.test(rawValue) &&
            parseSimpleYamlScalar(rawValue) === undefined
        ) {
            return undefined;
        }
    }

    if (keyCount === 0) return undefined;

    return frontmatter;
}

function pointerSegments(pointer: string): string[] {
    if (pointer.length === 0) {
        return [];
    }

    return pointer
        .slice(1)
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function frontmatterFieldError(error: TLocalizedValidationError): SkillArgumentDiagnostic {
    const segments = pointerSegments(error.instancePath);
    const field = segments[0];
    if (field === "name" || field === "description" || field === "form_title") {
        return createDefinitionDiagnostic({
            code: `skill.frontmatter.${field}.invalid`,
            message: `frontmatter.${field} must be a string`,
            path: ["frontmatter", field],
        });
    }

    if (field === "metadata") {
        const metadataField = segments[1];
        if (metadataField === "ghostText") {
            return createDefinitionDiagnostic({
                code: "skill.frontmatter.metadata.ghostText.invalid",
                message: "frontmatter.metadata.ghostText must be a string",
                path: ["frontmatter", "metadata", "ghostText"],
            });
        }

        return createDefinitionDiagnostic({
            code: "skill.frontmatter.metadata.invalid",
            message: "frontmatter.metadata must be an object",
            path: ["frontmatter", "metadata"],
        });
    }

    return createDefinitionDiagnostic({
        code: "skill.frontmatter.invalid",
        message: "frontmatter must be an object",
        path: ["frontmatter"],
    });
}

function parseFrontmatterFields(
    parsed: unknown,
):
    | { status: "ok"; frontmatter: SkillFrontmatter }
    | { status: "invalid"; diagnostics: SkillArgumentDiagnostic[] } {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {
            status: "invalid",
            diagnostics: [
                createDefinitionDiagnostic({
                    code: "skill.frontmatter.invalid",
                    message: "frontmatter must be an object",
                    path: ["frontmatter"],
                }),
            ],
        };
    }

    if (!Schema.Check(SkillFrontmatterYamlSchema, parsed)) {
        const [, errors] = Schema.Errors(SkillFrontmatterYamlSchema, parsed);
        return { status: "invalid", diagnostics: errors.map(frontmatterFieldError) };
    }

    const yaml = parsed;

    const frontmatter: SkillFrontmatter = {};
    if (yaml.name !== undefined) {
        frontmatter.name = yaml.name;
    }

    if (yaml.description !== undefined) {
        frontmatter.description = yaml.description;
    }

    if (yaml.form_title !== undefined) {
        frontmatter.formTitle = yaml.form_title;
    }

    if (yaml.metadata !== undefined) {
        frontmatter.metadata = { ...yaml.metadata };
    }

    if (yaml.arguments !== undefined) {
        frontmatter.arguments = yaml.arguments;
    }

    return { status: "ok", frontmatter };
}

export function parseSkillMarkdown(content: string): ParseSkillMarkdownResult {
    const match = FRONTMATTER_PATTERN.exec(content);
    if (match === null) {
        return { status: "ok", frontmatter: {}, body: content.trim() };
    }

    const yamlText = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const fastFrontmatter = tryParseSimpleFlatFrontmatter(yamlText);
    if (fastFrontmatter !== undefined) {
        return { status: "ok", frontmatter: fastFrontmatter, body };
    }

    let parsed: unknown;
    try {
        parsed = loadYamlModule().parse(yamlText);
    } catch {
        return {
            status: "invalid",
            body,
            diagnostics: [
                createDefinitionDiagnostic({
                    code: "skill.frontmatter.yaml.invalid",
                    message: "frontmatter: invalid YAML",
                    path: ["frontmatter"],
                }),
            ],
        };
    }

    const frontmatterResult = parseFrontmatterFields(parsed);
    if (frontmatterResult.status === "invalid") {
        return { status: "invalid", body, diagnostics: frontmatterResult.diagnostics };
    }

    return { status: "ok", frontmatter: frontmatterResult.frontmatter, body };
}
