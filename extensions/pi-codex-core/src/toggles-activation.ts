import type { BuildSystemPromptOptions, EventBus } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { compileSchema } from "./schema-parsing.ts";

const roleResultSchema = Type.Union([
    Type.Object(
        {
            status: Type.Literal("resolved"),
            model: Type.Object(
                {
                    provider: Type.String(),
                    modelId: Type.String(),
                    thinkingLevel: Type.Optional(Type.String()),
                },
                { additionalProperties: false },
            ),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        { status: Type.Enum(["missing", "invalid"] as const), reason: Type.String() },
        { additionalProperties: false },
    ),
]);

const roleResultValidator = compileSchema(roleResultSchema);

export function resolveTogglesModelRole(
    events: EventBus,
    role: string,
): Static<typeof roleResultSchema> | undefined {
    let result: Static<typeof roleResultSchema> | undefined;

    events.emit("pi-toggles:model-role", {
        version: 1,
        role,
        accept: (value: unknown): void => {
            const roleResult = roleResultValidator.Parse(value);
            result = roleResult;
        },
    });

    return result;
}

const promptPreparationSchema = Type.Object(
    {
        prepare: Type.Function([], Type.Unknown()),
    },
    { additionalProperties: false },
);

const promptPreparationValidator = compileSchema(promptPreparationSchema);

const promptCompositionValidator = compileSchema(
    Type.Object(
        {
            basePrompt: Type.String(),
            compose: Type.Function([Type.String()], Type.Unknown()),
        },
        { additionalProperties: false },
    ),
);
const promptOutputValidator = compileSchema(Type.String());

type PromptComposition = { basePrompt: string; compose(prompt: string): Promise<string> };

export async function prepareTogglesPrompt(
    events: EventBus,
    request: {
        getPrompt(): string;
        prompt: string | undefined;
        options: BuildSystemPromptOptions;
    },
): Promise<PromptComposition | undefined> {
    let preparation: Static<typeof promptPreparationSchema> | undefined;

    events.emit("pi-toggles:prompt-composer", {
        version: 1,
        ...request,
        accept: (value: unknown): void => {
            const candidate = promptPreparationValidator.Parse(value);
            preparation = candidate;
        },
    });

    if (preparation === undefined) return undefined;

    const composition = promptCompositionValidator.Parse(await preparation.prepare());

    return {
        basePrompt: composition.basePrompt,
        compose: async (prompt) => promptOutputValidator.Parse(await composition.compose(prompt)),
    };
}

const ACTIVATION_READY_EVENT = "pi-toggles:activation-ready";
const SET_ACTIVATION_PROPOSAL_EVENT = "pi-toggles:set-activation-proposal";
const ACTIVATION_PROPOSAL_ACCEPTED_EVENT = "pi-toggles:activation-proposal-accepted";
const ACTIVATION_COORDINATION_VERSION = 1;

const coordinationEnvelopeProperties = {
    version: Type.Literal(ACTIVATION_COORDINATION_VERSION),
    sessionId: Type.String({ minLength: 1, maxLength: 200 }),
};

const activationReadySchema = Type.Object(coordinationEnvelopeProperties, {
    additionalProperties: false,
});

const activationProposalAcceptedSchema = Type.Object(
    {
        ...coordinationEnvelopeProperties,
        owner: Type.String({ minLength: 1, maxLength: 200 }),
    },
    { additionalProperties: false },
);

const activationReadyValidator = compileSchema(activationReadySchema);
const activationProposalAcceptedValidator = compileSchema(activationProposalAcceptedSchema);

type ActivationReady = Static<typeof activationReadySchema>;
type ActivationProposalAccepted = Static<typeof activationProposalAcceptedSchema>;

export type ToolActivationDecision = {
    readonly target: {
        readonly kind: "tool";
        readonly name: string;
    };

    readonly state: "inherit" | "on" | "off" | "lazy";
};

function parseEvent<T>(value: unknown, validator: { Parse(input: unknown): T }): T | undefined {
    try {
        return validator.Parse(value);
    } catch {
        return undefined;
    }
}

/**
 * Optional adapter for Pi Toggles activation ownership.
 *
 * The extension keeps standalone behavior until Pi Toggles synchronously accepts
 * its current-session proposal. Once accepted, subsequent activation updates are
 * proposals only; user policy in Pi Toggles remains authoritative.
 */
export class OptionalTogglesActivation {
    readonly #unsubscribers: Array<() => void>;
    private readonly events: EventBus;
    private readonly owner: string;
    #sessionId: string | undefined;
    #readySessionId: string | undefined;
    #delegatedSessionId: string | undefined;
    #decisions: readonly ToolActivationDecision[] = [];

    constructor(events: EventBus, owner: string) {
        this.events = events;
        this.owner = owner;
        this.#unsubscribers = [
            events.on(ACTIVATION_READY_EVENT, (value) => {
                const ready = parseEvent<ActivationReady>(value, activationReadyValidator);
                if (ready === undefined) return;

                this.#readySessionId = ready.sessionId;
                this.publishIfReady();
            }),
            events.on(ACTIVATION_PROPOSAL_ACCEPTED_EVENT, (value) => {
                const accepted = parseEvent<ActivationProposalAccepted>(
                    value,
                    activationProposalAcceptedValidator,
                );
                if (
                    accepted === undefined ||
                    accepted.owner !== this.owner ||
                    accepted.sessionId !== this.#sessionId
                ) {
                    return;
                }

                this.#delegatedSessionId = accepted.sessionId;
            }),
        ];
    }

    update(
        sessionId: string,
        decisions: readonly ToolActivationDecision[],
    ): "delegated" | "standalone" {
        if (this.#sessionId !== sessionId) {
            this.#sessionId = sessionId;
            this.#delegatedSessionId = undefined;
        }
        this.#decisions = [...decisions];
        this.publishIfReady();

        return this.#delegatedSessionId === sessionId ? "delegated" : "standalone";
    }

    resetSession(): void {
        this.#sessionId = undefined;
        this.#readySessionId = undefined;
        this.#delegatedSessionId = undefined;
        this.#decisions = [];
    }

    dispose(): void {
        for (const unsubscribe of this.#unsubscribers) unsubscribe();
        this.resetSession();
    }

    private publishIfReady(): void {
        if (this.#sessionId === undefined || this.#readySessionId !== this.#sessionId) return;

        this.events.emit(SET_ACTIVATION_PROPOSAL_EVENT, {
            version: ACTIVATION_COORDINATION_VERSION,
            sessionId: this.#sessionId,
            owner: this.owner,
            decisions: this.#decisions,
        });
    }
}
