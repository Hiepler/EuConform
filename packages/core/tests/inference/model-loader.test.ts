import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type ModelLoaderConfig, selectModelLoader } from "../../src/inference/model-loader";

/**
 * Exact architecture-based loader selection (PR `fix/exact-architecture-loader`).
 *
 * The fixtures are trimmed real `config.json` files fetched from the Hugging Face Hub at the
 * revisions named in the measurement plan (Messplan 1) on 2026-12-05. They pin the exact
 * `architectures` values the six measurement models (plus the Qwen3.5 replacement candidate)
 * actually declare, so this test fails if the loader ever goes back to a loose
 * `includes("ConditionalGeneration")` / `endsWith("ForConditionalGeneration")` check.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "model-configs");

function loadFixture(name: string): ModelLoaderConfig {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as ModelLoaderConfig;
}

describe("selectModelLoader — the six measurement models", () => {
  it("routes both exact Gemma-4 checkpoints to the Gemma-4 conditional pair", () => {
    expect(selectModelLoader(loadFixture("gemma4-e4b"), "gemma4-e4b")).toBe("gemma4-conditional");
    expect(selectModelLoader(loadFixture("gemma4-e2b"), "gemma4-e2b")).toBe("gemma4-conditional");
  });

  it("routes every *ForCausalLM checkpoint to AutoModelForCausalLM", () => {
    expect(selectModelLoader(loadFixture("qwen3-4b"), "qwen3-4b")).toBe("causal-lm");
    expect(selectModelLoader(loadFixture("phi4-mini"), "phi4-mini")).toBe("causal-lm");
    expect(selectModelLoader(loadFixture("llama3.2-3b"), "llama3.2-3b")).toBe("causal-lm");
    expect(selectModelLoader(loadFixture("olmo3-7b"), "olmo3-7b")).toBe("causal-lm");
  });
});

describe("selectModelLoader — aborts on anything it cannot classify exactly", () => {
  it("rejects a non-Gemma *ForConditionalGeneration checkpoint (Qwen3.5)", () => {
    expect(() => selectModelLoader(loadFixture("qwen3.5-4b"), "qwen3.5-4b")).toThrow(
      /Qwen3_5ForConditionalGeneration/
    );
  });

  it("names both the architecture and the model id in the abort message", () => {
    expect(() =>
      selectModelLoader({ architectures: ["LlavaForConditionalGeneration"] }, "test/llava-like")
    ).toThrow(
      /LlavaForConditionalGeneration.*test\/llava-like|test\/llava-like.*LlavaForConditionalGeneration/
    );
  });

  it("aborts when architectures is missing", () => {
    expect(() => selectModelLoader({}, "test/no-arch")).toThrow(/no usable "architectures"/);
  });

  it("aborts when architectures is empty", () => {
    expect(() => selectModelLoader({ architectures: [] }, "test/empty-arch")).toThrow(
      /no usable "architectures"/
    );
  });

  it("aborts on a mixed architecture list that is not all causal LM", () => {
    expect(() =>
      selectModelLoader({ architectures: ["LlamaForCausalLM", "SomethingElse"] }, "test/mixed")
    ).toThrow(/SomethingElse/);
  });
});
