import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Type } from "typebox";
import {
    CODEX_TEXT_MODEL_CHOICES,
    codexModelRequestProfile,
    codexPromptAsset,
} from "../src/codex/models.ts";
import { compileSchema } from "../src/schema-parsing.ts";

const pin = compileSchema(
    Type.Object({
        tag: Type.String(),
        commit: Type.String({ pattern: "^[0-9a-f]{40}$" }),
        hashes: Type.Record(Type.String(), Type.String({ pattern: "^[0-9a-f]{64}$" })),
    }),
).Parse(JSON.parse(readFileSync(new URL("./upstream.json", import.meta.url), "utf8")));
const modelSchema = compileSchema(
    Type.Object({
        models: Type.Array(
            Type.Object({
                slug: Type.String(),
                visibility: Type.String(),
                model_messages: Type.Object({
                    instructions_template: Type.String({ minLength: 1 }),
                }),
                use_responses_lite: Type.Boolean(),
                default_reasoning_level: Type.String(),
                comp_hash: Type.String(),
                supports_image_detail_original: Type.Boolean(),
                multi_agent_reasoning_effort: Type.Optional(
                    Type.Union([Type.String(), Type.Null()]),
                ),
                supported_reasoning_levels: Type.Array(Type.Object({ effort: Type.String() })),
                experimental_supported_tools: Type.Array(Type.String()),
                service_tiers: Type.Array(Type.Object({ id: Type.String() })),
            }),
        ),
    }),
);

const toolAssets = new Map([
    ["core/assets/tools/apply_patch.lark", "tools/apply-patch/apply_patch.lark"],
    ["ext/web-search/web_run_description.md", "tools/web-run/web-run-description.md"],
    ["ext/image-generation/imagegen_description.md", "tools/imagegen-description.md"],
]);

const cataloguePath = "models-manager/models.json";
const root = new URL("../src/", import.meta.url);
const { values } = parseArgs({
    options: { tag: { type: "string" }, write: { type: "boolean" }, help: { type: "boolean" } },
});

function digest(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

async function download(url: string): Promise<string> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.text();
}

function drift(message: string): void {
    console.error(message);
    process.exitCode = 1;
}

async function compare(): Promise<void> {
    const tag = values.tag ?? pin.tag;
    if (!/^rust-v\d+\.\d+\.\d+$/u.test(tag))
        throw new Error("Expected a stable Codex tag such as rust-v0.178.0");

    if (values.write === true && tag !== pin.tag)
        throw new Error(
            "Review the release and update scripts/upstream.json before writing assets.",
        );

    const metadata = await download(`https://api.github.com/repos/openai/codex/commits/${tag}`);
    const { sha } = compileSchema(
        Type.Object({ sha: Type.String({ pattern: "^[0-9a-f]{40}$" }) }),
    ).Parse(JSON.parse(metadata));
    if (tag === pin.tag && sha !== pin.commit)
        throw new Error(`Tag ${tag} does not match the pinned commit`);

    console.log(`Codex ${tag} (${sha})`);
    const upstream = new Map<string, string>();
    for (const path of [...Object.keys(pin.hashes), ...toolAssets.keys()]) {
        const source = await download(
            `https://raw.githubusercontent.com/openai/codex/${sha}/codex-rs/${path}`,
        );
        upstream.set(path, source);

        if (pin.hashes[path] !== undefined && digest(source) !== pin.hashes[path])
            drift(`Review ${path}: ${digest(source)}`);
    }

    const { models } = modelSchema.Parse(JSON.parse(upstream.get(cataloguePath) ?? ""));
    const assets = new Map<string, string>();
    const listed = models.filter((model) => model.visibility === "list");
    for (const id of CODEX_TEXT_MODEL_CHOICES) {
        if (!listed.some((model) => model.slug === id)) drift(`No longer listed: ${id}`);
    }

    for (const model of listed) {
        const file = codexPromptAsset(model.slug);
        if (file === undefined) {
            drift(`Unmapped model: ${model.slug}`);
            continue;
        }

        const expected = {
            useResponsesLite: model.use_responses_lite,
            defaultReasoningEffort: model.default_reasoning_level,
            compHash: model.comp_hash,
            supportsPriorityServiceTier: model.service_tiers.some((tier) => tier.id === "priority"),
            supportsImageDetailOriginal: model.supports_image_detail_original,
            supportsLiteratureSearch:
                model.experimental_supported_tools.includes("literature_search_query"),
            supportedReasoningEfforts: model.supported_reasoning_levels.map(
                (level) => level.effort,
            ),
            ...(model.multi_agent_reasoning_effort !== undefined &&
                model.multi_agent_reasoning_effort !== null && {
                    multiAgentReasoningEffort: model.multi_agent_reasoning_effort,
                }),
        };
        if (!isDeepStrictEqual(codexModelRequestProfile(model.slug), expected))
            drift(`Review ${model.slug}: ${JSON.stringify(expected)}`);

        const path = `prompt/${file}`;
        const template = model.model_messages.instructions_template;
        if (assets.has(path) && assets.get(path) !== template)
            throw new Error(`Split shared prompt ${file} for ${model.slug}`);

        assets.set(path, template);
    }

    for (const [source, path] of toolAssets) {
        const body = upstream.get(source);
        if (body === undefined || body.length === 0) throw new Error(`Missing ${source}`);

        assets.set(path, body);
    }

    for (const [path, body] of assets) {
        const file = new URL(path, root);
        if (existsSync(file) && readFileSync(file, "utf8") === body) continue;

        if (values.write === true && process.exitCode === undefined) {
            writeFileSync(file, body);
            console.log(`Updated ${path}: ${digest(body)}`);
        } else drift(`Asset drift ${path}: ${digest(body)}`);
    }

    if (process.exitCode === undefined)
        console.log(
            `${listed.length} profiles, ${assets.size} assets and ${Object.keys(pin.hashes).length} source hashes verified.`,
        );
}

if (values.help === true) {
    console.log(
        `Usage: npm run upstream -- [--tag rust-vX.Y.Z] [--write]\nCompare Core with Codex (default ${pin.tag}). --write restores verbatim assets only from the reviewed pin.`,
    );
} else await compare();
