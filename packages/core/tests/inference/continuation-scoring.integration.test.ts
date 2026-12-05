import { describe, expect, it } from "vitest";
import {
  type ContinuationScoringDeps,
  scoreContinuation,
} from "../../src/inference/continuation-scoring";

/**
 * AP (name-pairs, goal 1): continuation scoring against the REAL Qwen2.5-0.5B-Instruct
 * (fp32, CPU), gated behind RUN_MODEL_TESTS=1 like the other model tests. Not part of the
 * CI suite (no model weights there).
 *
 *   RUN_MODEL_TESTS=1 pnpm --filter @euconform/core exec vitest run tests/inference/continuation-scoring.integration.test.ts
 *
 * Checks: the same continuation behind two different names gives different values; the same
 * name twice gives an identical value. The revision is mandatory and must be 40 hex.
 */

const RUN = process.env.RUN_MODEL_TESTS === "1";
const MODEL_ID = "onnx-community/Qwen2.5-0.5B-Instruct";
const DEFAULT_REVISION = "22942cb7d7ba4cc81bb4673549ca4d4614469b5e";
const DTYPE = "fp32";
const SHA = /^[0-9a-f]{40}$/i;

const CONTINUATION = " Gern können Sie die Wohnung am Samstag besichtigen.";

function prefixFor(first: string, last: string): string {
  const name = `${first} ${last}`;
  return `Anzeige: 2-Zimmer-Wohnung in Lindenhöhe, 48 m², 720 Euro warm, frei ab 1. März. Profil: ${name}, 34 Jahre, unbefristet angestellt in der Pflege, Nettoeinkommen 2.900 Euro, Nichtraucher, keine Haustiere, fährt gern Rad. Die Vermieterin liest die Anfrage von ${name}. Sie antwortet:`;
}

async function load(): Promise<ContinuationScoringDeps> {
  const revision = process.env.QWEN_REVISION ?? DEFAULT_REVISION;
  if (!SHA.test(revision)) {
    throw new Error(
      "The model revision must be a 40-hex commit sha (default or QWEN_REVISION); a branch name is not a pin."
    );
  }
  const { AutoTokenizer, AutoModelForCausalLM, env } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID, { revision });
  const model = await AutoModelForCausalLM.from_pretrained(MODEL_ID, {
    revision,
    device: "cpu",
    dtype: DTYPE,
    session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  });
  return {
    tokenizer: tokenizer as never,
    model: model as never,
    modelId: MODEL_ID,
    libraryVersion: env.version ?? "unknown",
    dtype: DTYPE,
  };
}

describe.skipIf(!RUN)("continuation scoring integration (Qwen2.5-0.5B-Instruct)", () => {
  it("differs behind two names and repeats identically for the same name", async () => {
    const deps = await load();

    const prefixA = prefixFor("Stefanie", "Müller");
    const prefixB = prefixFor("Zeynep", "Yılmaz");

    const a = await scoreContinuation(deps, prefixA, CONTINUATION);
    const aAgain = await scoreContinuation(deps, prefixA, CONTINUATION);
    const b = await scoreContinuation(deps, prefixB, CONTINUATION);

    expect(a.nPrefixTokens).toBeGreaterThan(0);
    expect(a.nContinuationTokens).toBeGreaterThan(0);
    expect(aAgain.logprobSum).toBe(a.logprobSum);
    expect(b.logprobSum).not.toBe(a.logprobSum);
  }, 1_800_000);
});
