import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    DEFAULT_MAX_BYTES,
    DEFAULT_MAX_LINES,
    getAgentDir,
    truncateHead,
} from "@earendil-works/pi-coding-agent";
import { toLlmContent, type CallToolResult } from "@earendil-works/pi-mcp";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { Value } from "typebox/value";

import {
    isJsonObject,
    isJsonString,
    parsedJsonValueSchema,
    type JsonObject,
    type JsonValue,
} from "./json.ts";

const schemaDataKeywords = new Set(["const", "enum", "default", "examples"]);

const schemaMapKeywords = new Set([
    "properties",
    "patternProperties",
    "dependentSchemas",
    "dependencies",
    "$defs",
    "definitions",
]);

function relocateSchema(value: JsonObject, relocatePointers?: boolean): JsonObject;
function relocateSchema(value: JsonValue, relocatePointers?: boolean): JsonValue;
function relocateSchema(value: JsonValue, relocatePointers = true): JsonValue {
    if (Array.isArray(value))
        return value.map((schema) => relocateSchema(schema, relocatePointers));

    if (!isJsonObject(value)) return value;

    const id = value.$id;
    if (id !== undefined && isJsonString(id) && id !== "") relocatePointers = false;

    const relocated: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
        if (
            key === "$ref" &&
            relocatePointers &&
            isJsonString(child) &&
            (child === "#" || child.startsWith("#/"))
        ) {
            relocated[key] = `#/properties/structuredContent${child.slice(1)}`;
        } else if (schemaDataKeywords.has(key)) {
            relocated[key] = structuredClone(child);
        } else if (schemaMapKeywords.has(key) && isJsonObject(child)) {
            relocated[key] = Object.fromEntries(
                Object.entries(child).map(([name, schema]) => [
                    name,
                    relocateSchema(schema, relocatePointers),
                ]),
            );
        } else {
            relocated[key] = relocateSchema(child, relocatePointers);
        }
    }

    return relocated;
}

const mcpContentSchema = Type.Array(
    Type.Object(
        {
            type: Type.Enum(["text", "image", "audio", "resource_link", "resource"]),
            text: Type.Optional(Type.String()),
            data: Type.Optional(Type.String()),
            mimeType: Type.Optional(Type.String()),
        },
        { additionalProperties: true },
    ),
);

const mcpIsErrorSchema = Type.Optional(Type.Boolean());

const defaultMcpResultSchema = Type.Object(
    {
        content: mcpContentSchema,
        structuredContent: Type.Optional(Type.Unsafe<JsonObject>({})),
        isError: mcpIsErrorSchema,
    },
    { additionalProperties: true },
);

export function mcpResultSchema(structuredContentSchema?: JsonObject) {
    if (structuredContentSchema === undefined) return defaultMcpResultSchema;

    return Type.Object(
        {
            content: mcpContentSchema,
            structuredContent: Type.Optional(
                Type.Unsafe<JsonObject>(relocateSchema(structuredContentSchema)),
            ),
            isError: mcpIsErrorSchema,
        },
        { additionalProperties: true },
    );
}

export async function toolResult(
    result: CallToolResult,
    source: { server: string; tool: string },
): Promise<AgentToolResult<CallToolResult>> {
    let content = toLlmContent(result);
    const hasText = content.some((block) => block.type === "text" && block.text !== "");
    if (result.isError === true && !hasText)
        content.push({
            type: "text",
            text: `MCP tool ${source.server}/${source.tool} returned an error`,
        });

    const text = content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n\n");
    if (truncateHead(text).truncated) {
        const directory = join(getAgentDir(), "tool-output", "pi-lazy-mcp");
        await mkdir(directory, { recursive: true });

        const path = join(directory, `${randomUUID()}.txt`);
        await writeFile(path, text, { mode: 0o600, flag: "wx" });

        let remainingLines = DEFAULT_MAX_LINES;
        let remainingBytes = DEFAULT_MAX_BYTES;

        content = content.filter((block) => {
            if (block.type !== "text") return true;
            if (remainingLines <= 0 || remainingBytes <= 0) return false;

            const preview = truncateHead(block.text, {
                maxLines: remainingLines,
                maxBytes: remainingBytes,
            });
            remainingLines -= preview.outputLines + 2;
            remainingBytes -= preview.outputBytes + 2;
            block.text = preview.content;
            return block.text !== "";
        });
        content.push({ type: "text", text: `MCP text truncated. Full text: ${path}` });
    }

    const { _meta, ...scriptResult } = result;
    return {
        content,
        details: result,
        isError: result.isError === true,
        structuredContent: Value.Parse(parsedJsonValueSchema, scriptResult),
    };
}
