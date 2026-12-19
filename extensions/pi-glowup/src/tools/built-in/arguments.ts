import { numberParser, stringParser } from "../../json-scalar.ts";
import Type, { type Static } from "typebox";
import { lazyCompile } from "../../unknown-values.ts";
import { Value } from "typebox/value";
import {
    type FindActionArgs,
    type GrepActionArgs,
    type LsActionArgs,
    type ReadActionArgs,
} from "../../rendering/tool-header.ts";
import { type TextResult } from "./context.ts";
import { type EditCallArgs, type EditTextPair } from "./edit-summary.ts";
import { type WriteCallArgs } from "./write-preview.ts";

// Renderers read a few scalar fields per frame; validating whole argument trees would
// rescan large write contents and edit lists on every access.
const argumentRecordSchema = Type.Record(Type.String(), Type.Unknown());
const argumentRecordValidator = lazyCompile(argumentRecordSchema);

type ArgumentRecord = Static<typeof argumentRecordSchema>;

const argumentRecordParser = {
    parse(value: unknown): ArgumentRecord | undefined {
        if (!argumentRecordValidator.Check(value)) return undefined;

        return value;
    },
};

export function textOutput(result: TextResult): string | undefined {
    const content: unknown = result.content;
    if (!Array.isArray(content)) return undefined;

    for (const item of content) {
        const record = argumentRecordParser.parse(item);
        if (record?.type !== "text") continue;

        const text = stringParser.parse(record.text);
        if (text !== undefined) return text;
    }

    return undefined;
}

function stringFieldFrom(
    args: ArgumentRecord | undefined,
    keys: readonly string[],
): string | undefined {
    if (args === undefined) return undefined;

    for (const key of keys) {
        const field = stringParser.parse(args[key]);
        if (field !== undefined) {
            return field;
        }
    }

    return undefined;
}

function recordPathField(args: ArgumentRecord | undefined): string | undefined {
    return stringFieldFrom(args, ["path", "file_path"]);
}

export function pathField(args: unknown): string | undefined {
    return recordPathField(argumentRecordParser.parse(args));
}

export function commandField(args: unknown): string | undefined {
    return stringFieldFrom(argumentRecordParser.parse(args), ["command", "cmd"]);
}

function numberField(args: ArgumentRecord | undefined, key: string): number | undefined {
    return numberParser.parse(args?.[key]);
}

export function normalizedWriteArgs(args: unknown): WriteCallArgs {
    const parsed = argumentRecordParser.parse(args);
    const path = recordPathField(parsed);
    const content = stringFieldFrom(parsed, ["content", "contents"]);

    let normalized: WriteCallArgs = {};
    if (path !== undefined) normalized = { ...normalized, path };
    if (content !== undefined) normalized = { ...normalized, content };

    return normalized;
}

function editTextPair(value: unknown): EditTextPair | null {
    const parsed = argumentRecordParser.parse(value);
    const oldText = stringFieldFrom(parsed, ["oldText", "old_string"]);
    const newText = stringFieldFrom(parsed, ["newText", "new_string"]);
    if (oldText === undefined || newText === undefined) return null;

    return { oldText, newText };
}

function replacementEditFromArgs(
    args: ArgumentRecord | undefined,
): ReadonlyArray<EditTextPair> | undefined {
    const oldText = stringFieldFrom(args, ["oldText", "old_string"]);
    const newText = stringFieldFrom(args, ["newText", "new_string"]);
    if (oldText === undefined || newText === undefined) {
        return undefined;
    }

    return [{ oldText, newText }];
}

export function normalizedEditArgs(args: unknown): EditCallArgs {
    const parsed = argumentRecordParser.parse(args);
    const path = recordPathField(parsed);
    const existingEdits: unknown = parsed?.edits;
    let edits: ReadonlyArray<EditTextPair | null> | undefined;
    if (Array.isArray(existingEdits)) edits = existingEdits.map(editTextPair);
    else edits = replacementEditFromArgs(parsed);

    let normalized: EditCallArgs = {};
    if (path !== undefined) normalized = { ...normalized, path };
    if (edits !== undefined) normalized = { ...normalized, edits };

    return normalized;
}

export function readActionArgs(args: unknown): ReadActionArgs {
    const parsed = argumentRecordParser.parse(args);
    const path = recordPathField(parsed);
    const offset = numberField(parsed, "offset");
    const limit = numberField(parsed, "limit");

    let action: ReadActionArgs = {};
    if (path !== undefined) action = { ...action, path };
    if (offset !== undefined) action = { ...action, offset };
    if (limit !== undefined) action = { ...action, limit };

    return action;
}

export function findActionArgs(args: unknown): FindActionArgs {
    const parsed = argumentRecordParser.parse(args);
    const pattern = stringFieldFrom(parsed, ["pattern", "glob"]);
    const path = recordPathField(parsed);
    const limit = numberField(parsed, "limit");

    let action: FindActionArgs = {};
    if (pattern !== undefined) action = { ...action, pattern };
    if (path !== undefined) action = { ...action, path };
    if (limit !== undefined) action = { ...action, limit };

    return action;
}

export function grepActionArgs(args: unknown): GrepActionArgs {
    const parsed = argumentRecordParser.parse(args);
    const pattern = stringFieldFrom(parsed, ["pattern", "query"]);
    const path = recordPathField(parsed);
    const glob = stringFieldFrom(parsed, ["glob", "include", "glob_filter"]);
    const limit = numberField(parsed, "limit");

    let action: GrepActionArgs = {};
    if (pattern !== undefined) action = { ...action, pattern };
    if (path !== undefined) action = { ...action, path };
    if (glob !== undefined) action = { ...action, glob };
    if (limit !== undefined) action = { ...action, limit };

    return action;
}

export function lsActionArgs(args: unknown): LsActionArgs {
    const parsed = argumentRecordParser.parse(args);
    const path = recordPathField(parsed);
    const limit = numberField(parsed, "limit");

    let action: LsActionArgs = {};
    if (path !== undefined) action = { ...action, path };
    if (limit !== undefined) action = { ...action, limit };

    return action;
}

export function webSearchQuery(args: unknown): string | undefined {
    return stringFieldFrom(argumentRecordParser.parse(args), ["query", "search_term"]);
}

const imageContentSchema = Type.Object(
    { type: Type.Literal("image") },
    { additionalProperties: true },
);

export function hasImageContent(result: TextResult): boolean {
    return (
        Array.isArray(result.content) &&
        result.content.some((item) => Value.Check(imageContentSchema, item))
    );
}
