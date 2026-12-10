import { Type, type TProperties, type TSchema } from "typebox";
import { Compile, type Validator } from "typebox/compile";

export type JsonValue =
    | null
    | boolean
    | number
    | string
    | readonly JsonValue[]
    | { readonly [key: string]: JsonValue };

export type Candidate = {
    readonly id: string;
    readonly label: string;
    readonly segment: string;
    readonly insertionText?: string;
    readonly description?: string;
    readonly searchText?: string;
    readonly selectable: boolean;
    readonly navigable: boolean;
    readonly replacement?: string;
    readonly data?: JsonValue;
};

const MAX_ID_LENGTH = 4096;
const MAX_TEXT_LENGTH = 16_384;
const MAX_REPLACEMENT_LENGTH = 1_048_576;
const MAX_PATH_LENGTH = 64;
const MAX_DISCOVERY_ITEMS = 10_000;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_COLLECTION_ITEMS = 256;
const MAX_JSON_OBJECT_PROPERTIES = 256;

function jsonValueDefinitionName(depth: number): string {
    return `JsonValueDepth${depth}`;
}

// One definition per depth keeps compiled validators linear in depth; inlining the nested
// schema would duplicate it for arrays and objects at every level.
function createJsonValueSchema(maxDepth: number): TSchema {
    const definitions: Record<string, TSchema> = {};
    for (let depth = 0; depth <= maxDepth; depth += 1) {
        const variants: TSchema[] = [
            Type.Null(),
            Type.Boolean(),
            Type.Number(),
            Type.String({ maxLength: MAX_TEXT_LENGTH }),
        ];
        if (depth > 0) {
            const nested = Type.Ref(jsonValueDefinitionName(depth - 1));

            variants.push(
                Type.Array(nested, { maxItems: MAX_JSON_COLLECTION_ITEMS }),
                Type.Object(
                    {},
                    {
                        additionalProperties: nested,
                        maxProperties: MAX_JSON_OBJECT_PROPERTIES,
                        propertyNames: Type.String({ maxLength: MAX_ID_LENGTH }),
                    },
                ),
            );
        }

        definitions[jsonValueDefinitionName(depth)] = Type.Union(variants);
    }

    return Type.Cyclic(definitions, jsonValueDefinitionName(maxDepth));
}

const jsonValueSchema = Type.Unsafe<JsonValue>(createJsonValueSchema(MAX_JSON_DEPTH));
const candidateFields = {
    id: Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }),
    label: Type.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
    segment: Type.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
    insertionText: Type.Optional(Type.String({ maxLength: MAX_TEXT_LENGTH })),
    description: Type.Optional(Type.String({ maxLength: MAX_TEXT_LENGTH })),
    searchText: Type.Optional(Type.String({ maxLength: MAX_TEXT_LENGTH })),
    replacement: Type.Optional(Type.String({ maxLength: MAX_REPLACEMENT_LENGTH })),
    data: Type.Optional(jsonValueSchema),
};

export const candidateSchema = Type.Union([
    Type.Object(
        {
            ...candidateFields,
            selectable: Type.Literal(true),
            navigable: Type.Boolean(),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...candidateFields,
            selectable: Type.Literal(false),
            navigable: Type.Literal(true),
        },
        { additionalProperties: false },
    ),
]);

export function lazyValidator<Schema extends TSchema>(
    schema: Schema,
): () => Validator<TProperties, Schema> {
    let validator: Validator<TProperties, Schema> | undefined;
    return () => {
        validator ??= Compile(schema);
        return validator;
    };
}

const candidateValidator = lazyValidator(candidateSchema);

export function parseCandidate(value: unknown): Candidate {
    return candidateValidator().Parse(value);
}

export type DiscoveryRequest = {
    readonly sourceId: string;
    readonly cwd: string;
    readonly trusted: boolean;
    readonly query: string;
    readonly path: readonly Candidate[];
    readonly limit: number;
    readonly cursor?: string;
    readonly signal: AbortSignal;
};

export type DiscoveryResponse = {
    readonly items: readonly Candidate[];
    readonly nextCursor?: string;
};

export const discoveryResponseSchema = Type.Object(
    {
        items: Type.Array(candidateSchema, { maxItems: MAX_DISCOVERY_ITEMS }),
        nextCursor: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH })),
    },
    { additionalProperties: false },
);

const discoveryResponseValidator = lazyValidator(discoveryResponseSchema);
const ownedDiscoveryResponses = new WeakSet<DiscoveryResponse>();

export function parseDiscoveryResponse(value: unknown): DiscoveryResponse {
    return discoveryResponseValidator().Parse(value);
}

/** Validates a response the caller created and never mutates, so the source controller can trust it. */
export function parseOwnedDiscoveryResponse(value: unknown): DiscoveryResponse {
    const response = discoveryResponseValidator().Parse(value);
    ownedDiscoveryResponses.add(response);
    return response;
}

export function checkProviderDiscoveryResponse(response: DiscoveryResponse): DiscoveryResponse {
    if (ownedDiscoveryResponses.has(response)) return response;

    return parseDiscoveryResponse(response);
}

export type ResolveRequest = {
    readonly sourceId: string;
    readonly cwd: string;
    readonly trusted: boolean;
    readonly segments: readonly string[];
    readonly signal: AbortSignal;
};

export type Resolution =
    | {
          readonly status: "resolved";
          readonly path: readonly Candidate[];
          readonly replacement?: string;
      }
    | { readonly status: "unresolved"; readonly reason: string };

export const resolutionSchema = Type.Union([
    Type.Object(
        {
            status: Type.Literal("resolved"),
            path: Type.Array(candidateSchema, { minItems: 1, maxItems: MAX_PATH_LENGTH }),
            replacement: Type.Optional(Type.String({ maxLength: MAX_REPLACEMENT_LENGTH })),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            status: Type.Literal("unresolved"),
            reason: Type.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
        },
        { additionalProperties: false },
    ),
]);

const resolutionValidator = lazyValidator(resolutionSchema);
const ownedResolutions = new WeakSet<Resolution>();

function assertNavigableAncestors(resolution: Resolution): Resolution {
    if (resolution.status === "resolved") {
        for (const [index, candidate] of resolution.path.slice(0, -1).entries()) {
            if (!candidate.navigable)
                throw new Error(`resolved path ancestor at index ${index} must be navigable`);
        }
    }

    return resolution;
}

export function parseResolution(value: unknown): Resolution {
    return assertNavigableAncestors(resolutionValidator().Parse(value));
}

/** Validates the schema of a resolution the caller created and never mutates. */
export function parseOwnedResolution(value: unknown): Resolution {
    const resolution = resolutionValidator().Parse(value);
    ownedResolutions.add(resolution);
    return resolution;
}

export function checkProviderResolution(resolution: Resolution): Resolution {
    if (ownedResolutions.has(resolution)) return assertNavigableAncestors(resolution);

    return parseResolution(resolution);
}

export type Provider = {
    readonly filtering: "local" | "provider";
    discover(request: DiscoveryRequest): Promise<DiscoveryResponse>;
    resolve(request: ResolveRequest): Promise<Resolution>;
    dispose?(): void | Promise<void>;
};
