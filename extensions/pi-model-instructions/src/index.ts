import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadModelOverlays, resolveModelsManifestPath, resolveOverlaysForModel } from "./models.ts";

const SECTION_NAME = "model_instructions";

type BeforeAgentStartEventLike = {
    readonly systemPromptOptions: {
        readonly sections: Record<string, string>;
    };
};

type BeforeAgentStartContextLike = {
    readonly model?: {
        readonly provider: string;
        readonly id: string;
    };
};

export type ModelInstructionsHost = {
    on(
        event: "before_agent_start",
        handler: (event: BeforeAgentStartEventLike, ctx: BeforeAgentStartContextLike) => void,
    ): void;
};

export function registerModelInstructions(pi: ModelInstructionsHost): void {
    pi.on("before_agent_start", (event, ctx) => {
        const { model } = ctx;
        if (model === undefined) {
            delete event.systemPromptOptions.sections[SECTION_NAME];
            return;
        }

        const overlays = loadModelOverlays(resolveModelsManifestPath());
        const text = resolveOverlaysForModel(overlays, {
            provider: model.provider,
            id: model.id,
        });

        if (text === undefined) {
            delete event.systemPromptOptions.sections[SECTION_NAME];
            return;
        }

        event.systemPromptOptions.sections[SECTION_NAME] = text;
    });
}

export default function modelInstructionsExtension(pi: ExtensionAPI): void {
    registerModelInstructions(pi);
}
