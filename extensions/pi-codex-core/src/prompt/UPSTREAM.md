# Upstream Codex Prompts

Model prompts come from `codex-rs/models-manager/models.json` at OpenAI Codex tag `rust-v0.178.0`, commit `1009efd55b938f3e7c7e04d2ca19e4e54b2d389d`. In this workspace, run `npm run upstream` to check the pin, or `npm run upstream -- --tag rust-vX.Y.Z` to review a newer release. After reviewing source changes and updating `scripts/upstream.json` and model profiles, `npm run upstream -- --write` restores verbatim assets from the pinned commit.

`codex-fallback-prompt.md` is the extension's Pi-adapted fallback for GPT model ids without a bundled model-specific prompt; it is not an upstream model prompt.

- `codex-gpt-6.1-sol.md`: `gpt-6.1-sol` `model_messages.instructions_template`, source-text SHA-256 `d12e6dbdfd4a4ddb26a1f6048b69a32b8b32f74e4add9791d1dff7f4cac0b032`
- `codex-gpt-6.2-astra.md`: `gpt-6.2-astra`, `gpt-6.2-sol` `model_messages.instructions_template`, source-text SHA-256 `aa47d2dee261594c4944241b646088730d74d87afa4da8d2da0554540a5e7623`
- `codex-gpt-6.3-astra.md`: `gpt-6.3-astra` `model_messages.instructions_template`, source-text SHA-256 `6e6fec53f844610a8e2283eb363f6796ac96ae04a6ac9cdbaab04edc1b968655`
- `codex-gpt-6-astra.md`: `gpt-6-astra`, `gpt-6.1-terra` `model_messages.instructions_template`, source-text SHA-256 `4ddce5803b638f01342f657002289d1307634c677df840eeefdd4bc5b451276d`
- `codex-gpt-6-luna.md`: `gpt-6-luna` `model_messages.instructions_template`, source-text SHA-256 `e52174f354e3970ad8de5935fff8d04ddf2890a35659283d163befb56490198c`
- `codex-gpt-6-sol.md`: `gpt-6-sol` `model_messages.instructions_template`, source-text SHA-256 `a8567d97e0fb03f19942650430e0905fd2e092f102e8d98c03fc1b89995619c2`
- `codex-gpt-5.6-sol.md`: shared `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna` `model_messages.instructions_template`, source-text SHA-256 `a91357a1cd2727a0be06d461248d6e3a7274746e38108f548a3adf2cc2430415`
- `codex-gpt-5.6-terra-luna.md`: the same shared GPT-5.6 `model_messages.instructions_template`, source-text SHA-256 `a91357a1cd2727a0be06d461248d6e3a7274746e38108f548a3adf2cc2430415`
- `codex-gpt-5.5.md`: `gpt-5.5` `model_messages.instructions_template`, source-text SHA-256 `2351631dfc5644dc5a45eaaca4139475bd02810ee6cb792d058b551559b3242e`
- `codex-gpt-5.5-personality-friendly.md`: `personality_friendly`, source-text SHA-256 `534873b3132a3e1db9782ffe8de56e64b2c74eb7e190aa2d0e7a0335fac09d50`
- `codex-gpt-5.5-personality-pragmatic.md`: `personality_pragmatic`, source-text SHA-256 `5ef72df6e1e414b4373b05c7db0340fa2e8254859b4551ae4441043da7ceac81`

Codex v0.178.0 embeds GPT-5.5's friendly personality in its template. The runtime adapter replaces it with the selected personality, retaining Pi's existing options; the separate personality assets are from tag `rust-v0.153.4`. It replaces Codex-only tool names and skill-loading mechanics, then appends Pi's active tool catalog, prompt guidelines, documentation paths, custom instructions, project context, skills, date, and working directory. GPT-6 and GPT-5.6 have fixed personalities, so the personality setting applies only to GPT-5.5.

Astra's runtime adaptation replaces `functions.exec`/Promise batching with capability-conditional Pi parallel-tool guidance. When `request_user_input_async` is active, the adapter uses its flat Pi name; otherwise it uses the synchronous `ask_user_question` contract if active, or ordinary conversation. It never infers asynchronous question support from the synchronous tool and preserves the rule that elapsed time is not an answer or approval. Only bundled instructions are transformed; appended Pi/custom instructions remain untouched.

`src/codex/models.ts` tracks the listed models' request metadata. GPT-6 and GPT-5.6 use Responses Lite and compaction hash `3000`. Astra, GPT-6.1 and GPT-6.2 models use low default reasoning and map `ultra` to `xhigh` via `multi_agent_reasoning_effort`. Other models select a supported `max`, the last supported non-ultra effort, or `medium` when metadata is unavailable, matching `codex-rs/core/src/client.rs`. Fast-mode UI wording avoids a universal speed multiplier because the catalogue varies by model.

Pi chains `before_agent_start` handlers through mutable structured prompt options. Returned prompt strings become `forceSystemPrompt`; structured edits alone never constitute a replacement conflict. The adapter preserves active tools' `toolGuidelines` alongside `promptGuidelines`, and honors nonempty custom `sections`, including overrides of standard sections. Pi's native renderer is not a public package export, so production code retains its Pi-specific context rendering; regression tests exercise the installed Pi renderer directly.

For an earlier forced prompt, the adapter recognizes the original preamble and XML-wrapped working-directory/custom-section boundaries, preserving the suffix after the final boundary once. This is boundary recognition, not a byte-for-byte comparison of the full original prompt. An unrecognizable replacement or prepend leaves Codex prompt mode authoritative and emits one conflict warning per session. The old plain-text working-directory marker is no longer used for conflict detection.
