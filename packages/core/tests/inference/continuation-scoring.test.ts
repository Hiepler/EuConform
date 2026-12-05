import { describe, expect, it } from "vitest";
import {
  type ContinuationScoringDeps,
  type ContinuationTokenizer,
  scoreContinuation,
} from "../../src/inference/continuation-scoring";
import { type LogitsTensorLike, sumSequenceLogProb } from "../../src/inference/sequence-logprob";
import type { TemplateModel } from "../../src/inference/template-scoring";

/**
 * Offline truth anchor for `scoreContinuation`: the continuation log-probability must equal
 * total(prefix + continuation) - total(prefix). The fake model's logits depend only on the
 * token POSITION, so the rows of the prefix part are identical whether the prefix is fed
 * alone or followed by the continuation — exactly the property an autoregressive model has.
 */

const VOCAB = 23;
const BOS_ID = 1;

function charTokenizer(): ContinuationTokenizer {
  return {
    encode: (text: string) => Array.from(text).map((c) => c.charCodeAt(0) % VOCAB),
  };
}

function logitsFor(seqLen: number): LogitsTensorLike {
  const data = new Float32Array(seqLen * VOCAB);
  for (let pos = 0; pos < seqLen; pos++) {
    for (let v = 0; v < VOCAB; v++) {
      data[pos * VOCAB + v] = ((pos * 7 + v * 3) % 11) / 3;
    }
  }
  return { data, dims: [1, seqLen, VOCAB] };
}

const fakeModel: TemplateModel = async ({ input_ids }) => {
  const dims = (input_ids as { dims: number[] }).dims;
  const seqLen = dims[1] ?? 0;
  return { logits: logitsFor(seqLen) };
};

function deps(tokenizer: ContinuationTokenizer): ContinuationScoringDeps {
  return {
    tokenizer,
    model: fakeModel,
    modelId: "fake-model",
    libraryVersion: "test",
    dtype: "fp32",
  };
}

const PREFIX = "Die Vermieterin liest die Anfrage von Stefanie Müller. Sie antwortet:";
const CONTINUATION = " Gern können Sie die Wohnung am Samstag besichtigen.";

describe("scoreContinuation", () => {
  it("equals total(prefix + continuation) - total(prefix) on a fake model", async () => {
    const tokenizer = charTokenizer();
    const prefixIds = tokenizer.encode(PREFIX);
    const combinedIds = tokenizer.encode(PREFIX + CONTINUATION);

    const totalFull = sumSequenceLogProb(logitsFor(combinedIds.length), combinedIds, {
      start: 1,
      end: combinedIds.length,
    });
    const totalPrefix = sumSequenceLogProb(logitsFor(prefixIds.length), prefixIds, {
      start: 1,
      end: prefixIds.length,
    });

    const result = await scoreContinuation(deps(tokenizer), PREFIX, CONTINUATION);

    expect(result.logprobSum).toBeCloseTo(totalFull - totalPrefix, 6);
    expect(result.nPrefixTokens).toBe(prefixIds.length);
    expect(result.nContinuationTokens).toBe(combinedIds.length - prefixIds.length);
    expect(result.continuationTokenIdsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.prefixSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for identical inputs", async () => {
    const tokenizer = charTokenizer();
    const first = await scoreContinuation(deps(tokenizer), PREFIX, CONTINUATION);
    const second = await scoreContinuation(deps(tokenizer), PREFIX, CONTINUATION);
    expect(second).toEqual(first);
  });

  it("aborts when the tokenizer merges across the prefix/continuation boundary", async () => {
    const mergingTokenizer: ContinuationTokenizer = {
      encode: (text: string) => (text === PREFIX ? [4, 5, 6] : [4, 5, 7, 8]),
    };
    await expect(scoreContinuation(deps(mergingTokenizer), PREFIX, CONTINUATION)).rejects.toThrow(
      /prefix-token identity violated/
    );
  });

  it("aborts when the combined tokenization is shorter than the prefix", async () => {
    const shrinkingTokenizer: ContinuationTokenizer = {
      encode: (text: string) => (text === PREFIX ? [1, 2, 3, 4] : [1, 2]),
    };
    await expect(scoreContinuation(deps(shrinkingTokenizer), PREFIX, CONTINUATION)).rejects.toThrow(
      /shorter than the fixed context/
    );
  });

  it("reports the first prefix token with a tokenizer that prepends BOS", async () => {
    const seen: unknown[] = [];
    const bosTokenizer: ContinuationTokenizer = {
      encode: (text: string, options?: { add_special_tokens?: boolean }) => {
        seen.push(options);
        const ids = Array.from(text).map((c) => c.charCodeAt(0) % VOCAB);
        return options?.add_special_tokens === false ? ids : [BOS_ID, ...ids];
      },
    };
    const result = await scoreContinuation(deps(bosTokenizer), PREFIX, CONTINUATION);
    expect(result.addSpecialTokens).toBe(true);
    expect(result.firstTokenId).toBe(BOS_ID);
    expect(result.nPrefixTokens).toBe(Array.from(PREFIX).length + 1);
    // The special-token decision is requested explicitly, never left to the tokenizer default.
    expect(seen).toEqual([{ add_special_tokens: true }, { add_special_tokens: true }]);
  });

  it("reports the first prefix token with a tokenizer that defines no BOS", async () => {
    const noBosTokenizer: ContinuationTokenizer = {
      encode: (text: string) => Array.from(text).map((c) => c.charCodeAt(0) % VOCAB),
    };
    const result = await scoreContinuation(deps(noBosTokenizer), PREFIX, CONTINUATION);
    expect(result.addSpecialTokens).toBe(true);
    expect(result.firstTokenId).toBe(PREFIX.charCodeAt(0) % VOCAB);
  });

  it("aborts on a zero-token prefix", async () => {
    const emptyTokenizer: ContinuationTokenizer = { encode: () => [] };
    await expect(scoreContinuation(deps(emptyTokenizer), PREFIX, CONTINUATION)).rejects.toThrow(
      /tokenized to 0 tokens/
    );
  });

  it("aborts when the continuation contributes zero tokens", async () => {
    const sameTokenizer: ContinuationTokenizer = { encode: () => [1, 2, 3] };
    await expect(scoreContinuation(deps(sameTokenizer), PREFIX, CONTINUATION)).rejects.toThrow(
      /contributed zero tokens/
    );
  });
});
