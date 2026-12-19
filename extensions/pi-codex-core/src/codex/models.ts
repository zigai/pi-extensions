export type CodexModelRequestProfile = {
    readonly useResponsesLite: boolean;
    readonly defaultReasoningEffort?: string | undefined;
    readonly compHash?: string | undefined;
    readonly supportsPriorityServiceTier: boolean;
    readonly supportsImageDetailOriginal: boolean;
    readonly supportsLiteratureSearch: boolean;
    readonly supportedReasoningEfforts: readonly string[];
    readonly multiAgentReasoningEffort?: string | undefined;
};

const lite = {
    useResponsesLite: true,
    defaultReasoningEffort: "medium",
    compHash: "3000",
    supportsPriorityServiceTier: true,
    supportsImageDetailOriginal: true,
    supportsLiteratureSearch: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
} as const;
const luna = { ...lite, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] };
const low = { ...lite, defaultReasoningEffort: "low" };
const multiAgent = { ...low, multiAgentReasoningEffort: "xhigh" };
const literature = { ...multiAgent, supportsLiteratureSearch: true };
const standard = {
    ...lite,
    useResponsesLite: false,
    compHash: "2911",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
};

const profiles = new Map<string, CodexModelRequestProfile>([
    [
        "gpt-6.3-astra",
        {
            ...literature,
            supportedReasoningEfforts: [...lite.supportedReasoningEfforts, "persistent"],
        },
    ],
    ["gpt-6.2-sol", literature],
    ["gpt-6.2-astra", literature],
    ["gpt-6-astra", multiAgent],
    ["gpt-6.1-sol", multiAgent],
    ["gpt-6.1-terra", multiAgent],
    ["gpt-6-sol", lite],
    ["gpt-6-luna", luna],
    ["gpt-5.6-sol", low],
    ["gpt-5.6-terra", lite],
    ["gpt-5.6-luna", luna],
    ["gpt-5.5", standard],
]);

export const CODEX_TEXT_MODEL_CHOICES: readonly string[] = [...profiles.keys()];

profiles.set("gpt-5.4", standard);
profiles.set("gpt-5.4-mini", { ...standard, supportsPriorityServiceTier: false });

export function codexPromptAsset(modelId: string): string | undefined {
    if (!CODEX_TEXT_MODEL_CHOICES.includes(modelId)) return undefined;
    if (modelId === "gpt-5.6-terra" || modelId === "gpt-5.6-luna")
        return "codex-gpt-5.6-terra-luna.md";
    if (modelId === "gpt-6.2-sol") return "codex-gpt-6.2-astra.md";
    if (modelId === "gpt-6.1-terra") return "codex-gpt-6-astra.md";
    return `codex-${modelId}.md`;
}

/** Returns the checked-in request contract for a known Codex model. */
export function codexModelRequestProfile(
    modelId: string | undefined,
): CodexModelRequestProfile | undefined {
    return profiles.get(modelId?.trim().toLowerCase() ?? "");
}

/** Maps Codex client-only reasoning modes to the value accepted by Responses. */
export function codexReasoningEffortForRequest(effort: string, modelId: string): string {
    if (effort.trim().toLowerCase() !== "ultra") return effort.trim();

    const profile = codexModelRequestProfile(modelId);
    const supported = profile?.supportedReasoningEfforts ?? [];
    const multiAgentEffort = profile?.multiAgentReasoningEffort;
    if (multiAgentEffort && multiAgentEffort !== "ultra" && supported.includes(multiAgentEffort)) {
        return multiAgentEffort;
    }

    if (supported.includes("max")) return "max";
    return (
        [...supported].reverse().find((supportedEffort) => supportedEffort !== "ultra") ?? "medium"
    );
}
