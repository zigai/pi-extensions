import {
    expandGroupedArgumentValues,
    flattenGroupedArgumentDefinitions,
    hasArgumentGroups,
} from "../arguments.ts";
import type {
    ArgumentDefinitions,
    ArgumentPath,
    ArgumentValue,
    FlatArgumentDefinitions,
    InferArguments,
    ParsedArgumentDraft,
    TypedCommandRefinement,
    TypedCommandRefinementContext,
} from "../types.ts";
import type { TypedCommandHandler } from "../pi/command-types.ts";

function expandValidatedGroupedValues<Definitions extends ArgumentDefinitions>(
    values: InferArguments<FlatArgumentDefinitions>,
    definitions: Definitions,
): InferArguments<Definitions>;
function expandValidatedGroupedValues<Definitions extends ArgumentDefinitions>(
    values: ParsedArgumentDraft<FlatArgumentDefinitions>,
    definitions: Definitions,
): ParsedArgumentDraft<Definitions>;
function expandValidatedGroupedValues<Definitions extends ArgumentDefinitions>(
    values: InferArguments<FlatArgumentDefinitions> | ParsedArgumentDraft<FlatArgumentDefinitions>,
    definitions: Definitions,
): InferArguments<Definitions> | ParsedArgumentDraft<Definitions> {
    let expanded: Readonly<Record<string, unknown>> = values;
    if (hasArgumentGroups(definitions)) {
        expanded = expandGroupedArgumentValues(values, definitions);
    }
    // SAFETY: overload inputs are parser/refinement values already validated against the compiled
    // flat definitions. Expansion changes only keys according to the same source definition tree;
    // total handler input remains total, while draft input remains optional.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: validated leaves are regrouped through their matching definition tree.
    return expanded as InferArguments<Definitions> | ParsedArgumentDraft<Definitions>;
}

function expandRefinementValues<Definitions extends ArgumentDefinitions>(
    values: ParsedArgumentDraft<FlatArgumentDefinitions>,
    definitions: Definitions,
): ParsedArgumentDraft<Definitions> {
    const projected: Record<string, ArgumentValue> = {};
    for (const key of Object.keys(flattenGroupedArgumentDefinitions(definitions))) {
        if (Object.hasOwn(values, key)) {
            projected[key] = values[key];
        }
    }

    return expandValidatedGroupedValues(projected, definitions);
}

function isGroupedArgumentPath<Definitions extends ArgumentDefinitions>(
    definitions: Definitions,
    path: string,
): path is ArgumentPath<Definitions> {
    return Object.hasOwn(flattenGroupedArgumentDefinitions(definitions), path);
}

function refinementContext<Definitions extends ArgumentDefinitions>(
    definitions: Definitions,
    context: TypedCommandRefinementContext<FlatArgumentDefinitions>,
): TypedCommandRefinementContext<Definitions> {
    const provided = new Set<ArgumentPath<Definitions>>();
    for (const path of context.provided) {
        if (isGroupedArgumentPath(definitions, path)) {
            provided.add(path);
        }
    }

    return { provided };
}

export function maybeWrapGroupedRefinement<Definitions extends ArgumentDefinitions>(
    definitions: Definitions,
    refine: TypedCommandRefinement<Definitions> | undefined,
): TypedCommandRefinement<FlatArgumentDefinitions> | undefined {
    if (refine === undefined) {
        return undefined;
    }

    return (args, context) =>
        refine(expandRefinementValues(args, definitions), refinementContext(definitions, context));
}

export function maybeWrapGroupedHandler<Definitions extends ArgumentDefinitions>(
    definitions: Definitions,
    handler: TypedCommandHandler<Definitions>,
): TypedCommandHandler<FlatArgumentDefinitions> {
    return (args, ctx) => handler(expandValidatedGroupedValues(args, definitions), ctx);
}
