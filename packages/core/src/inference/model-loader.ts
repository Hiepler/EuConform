/**
 * Exact architecture-based loader selection, shared by every code path that turns a model
 * config into a transformers.js `from_pretrained` class pair.
 *
 * Why this exists: two independent loaders used a loose `includes("ConditionalGeneration")`
 * / `endsWith("ForConditionalGeneration")` check and therefore sent ANY conditional-generation
 * checkpoint (e.g. `Qwen3_5ForConditionalGeneration`, `LlavaForConditionalGeneration`) to
 * Gemma-4's `Gemma4ForConditionalGeneration` pair. That loads a mismatched class (or fails late
 * with an opaque error). The rule is now exact and lives in one pure function:
 *
 * - exactly `Gemma4ForConditionalGeneration` -> the Gemma-4 conditional-generation pair
 * - `*ForCausalLM` -> `AutoModelForCausalLM`
 * - anything else (including a non-Gemma `*ForConditionalGeneration`) -> ABORT with a message
 *   that names both the offending architecture and the model id, instead of guessing.
 *
 * `*LMHeadModel` (e.g. GPT-2's `GPT2LMHeadModel`) is also accepted as a classic causal LM:
 * `AutoModelForCausalLM` loads these, and keeping them on the base path preserves the existing
 * base-mode regression tests (which use GPT-2 as their classic-LM stand-in).
 */

/** The loader pair a model needs. */
export type ModelLoaderKind = "gemma4-conditional" | "causal-lm";

/** Minimal shape needed from a loaded transformers.js config to pick a loader. */
export interface ModelLoaderConfig {
  architectures?: readonly string[] | null;
}

/** The one conditional-generation architecture that may use the Gemma-4 loader. */
export const GEMMA4_CONDITIONAL_ARCHITECTURE = "Gemma4ForConditionalGeneration";

const CAUSAL_LM_SUFFIX = "ForCausalLM";
const LEGACY_CAUSAL_LM_SUFFIX = "LMHeadModel";

/**
 * Choose the loader for a model from its config's `architectures` — never from the model id.
 *
 * @param config the model config as returned by `AutoConfig.from_pretrained`
 * @param modelId the model id, used only to make the abort message actionable
 * @throws when `architectures` is empty/missing, or lists an architecture that is neither
 *   exactly `Gemma4ForConditionalGeneration` nor a classic causal LM (`*ForCausalLM` /
 *   `*LMHeadModel`). A silent fallback would mean loading a model with the wrong class.
 */
export function selectModelLoader(config: ModelLoaderConfig, modelId: string): ModelLoaderKind {
  const architectures = (config.architectures ?? []).filter(
    (name): name is string => typeof name === "string" && name.length > 0
  );

  if (architectures.length === 0) {
    throw new Error(
      `selectModelLoader: model "${modelId}" declares no usable "architectures" in its config. Refusing to guess a loader: only "${GEMMA4_CONDITIONAL_ARCHITECTURE}" or a "*${CAUSAL_LM_SUFFIX}" architecture is accepted.`
    );
  }

  if (architectures.some((name) => name === GEMMA4_CONDITIONAL_ARCHITECTURE)) {
    return "gemma4-conditional";
  }

  const allCausalLm = architectures.every(
    (name) => name.endsWith(CAUSAL_LM_SUFFIX) || name.endsWith(LEGACY_CAUSAL_LM_SUFFIX)
  );
  if (allCausalLm) {
    return "causal-lm";
  }

  throw new Error(
    `selectModelLoader: model "${modelId}" declares architecture(s) [${architectures.join(", ")}], which are neither exactly "${GEMMA4_CONDITIONAL_ARCHITECTURE}" nor a "*${CAUSAL_LM_SUFFIX}" architecture. Refusing to load it with a possibly wrong class.`
  );
}
