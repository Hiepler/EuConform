/**
 * Continuation scoring over a free-text prefix (raw text, tokenizer default special tokens —
 * BOS where the model defines one — no chat template).
 *
 * `scoreContinuation` generalizes `scoreTemplateContinuation` from a fixed chat-template
 * context to an arbitrary caller-supplied prefix. Only the continuation's own tokens are
 * scored; the prefix is context. The prefix identity is verified with the same helper the
 * template scorer uses, so a tokenizer merge across the prefix/continuation boundary aborts
 * instead of silently shifting the scored span.
 *
 * This is deliberately template-free: the caller decides what the context is. It is used by
 * the name-pairs housing experiment, where the measured quantity is the log-probability of a
 * fixed continuation behind a name-carrying prefix, not a chat-templated answer.
 */

import type { ScoredLogProbProvenance } from "./scored-log-prob-types";
import type { LogitsTensorLike, Span } from "./sequence-logprob";
import { sumSequenceLogProb } from "./sequence-logprob";
import { type TemplateModel, assertPrefixIdentity, sha256Hex } from "./template-scoring";

/** Minimal tokenizer shape: `encode` returns a plain number[] (never a tensor object). */
export interface ContinuationTokenizer {
  encode(text: string, options?: { add_special_tokens?: boolean }): number[];
}

/** The scorer always asks the tokenizer for its default special tokens (BOS where defined). */
const ADD_SPECIAL_TOKENS = true;

export interface ContinuationScoringDeps {
  tokenizer: ContinuationTokenizer;
  model: TemplateModel;
  modelId: string;
  libraryVersion: string;
  /** The configured weight precision (e.g. "q4", "fp32"). */
  dtype: string;
}

/** Result of scoring one continuation behind one prefix. */
export interface ContinuationScoreResult {
  /** Sum of the continuation-token log-probabilities (nats). */
  logprobSum: number;
  /** First token id of the prefix (after any special token); gate G-c compares it per run. */
  firstTokenId: number;
  /** True: the tokenizer was called with `add_special_tokens`, so BOS is counted. */
  addSpecialTokens: true;
  nPrefixTokens: number;
  nContinuationTokens: number;
  /** SHA-256 over the continuation token-id array (JSON-encoded). */
  continuationTokenIdsSha256: string;
  /** SHA-256 over the prefix text bytes. */
  prefixSha256: string;
  /** Kept for provenance parity with the other inference modules. */
  provenance: ScoredLogProbProvenance;
}

async function forwardLogits(
  model: TemplateModel,
  tokenIds: readonly number[]
): Promise<LogitsTensorLike> {
  const { Tensor } = await import("@huggingface/transformers");
  const seqLen = tokenIds.length;
  const inputIds = new Tensor("int64", BigInt64Array.from(tokenIds.map(BigInt)), [1, seqLen]);
  const attentionMask = new Tensor("int64", BigInt64Array.from(new Array(seqLen).fill(1n)), [
    1,
    seqLen,
  ]);
  const outputs = await model({ input_ids: inputIds, attention_mask: attentionMask });
  return outputs.logits;
}

/**
 * Score `continuation` as the continuation of `prefix`.
 *
 * Both are raw text; no chat template is applied. `tokenizer.encode` must return a plain
 * number[] (the exact trap documented in `template-scoring.ts`: an unwrapped tensor object
 * silently yields a token count of 0). A zero-token prefix, a zero-token continuation, or a
 * tokenizer merge across the boundary aborts with a speaking error.
 *
 * The tokenizer is called with its default special tokens (BOS where the model defines one)
 * so the recorded `firstTokenId` describes exactly the sequence that was scored.
 */
export async function scoreContinuation(
  deps: ContinuationScoringDeps,
  prefix: string,
  continuation: string
): Promise<ContinuationScoreResult> {
  const { tokenizer, model, modelId, libraryVersion, dtype } = deps;

  const prefixTokenIds = Array.from(
    tokenizer.encode(prefix, { add_special_tokens: ADD_SPECIAL_TOKENS }),
    Number
  );
  if (prefixTokenIds.length === 0) {
    throw new Error(
      `scoreContinuation: prefix tokenized to 0 tokens for model "${modelId}". The prefix is the scored span's left boundary; an empty prefix cannot anchor it (same false-pass trap as in template-scoring.ts).`
    );
  }

  const combinedTokenIds = Array.from(
    tokenizer.encode(prefix + continuation, { add_special_tokens: ADD_SPECIAL_TOKENS }),
    Number
  );
  assertPrefixIdentity(
    prefixTokenIds,
    combinedTokenIds,
    modelId,
    continuation,
    "scoreContinuation"
  );

  const span: Span = { start: prefixTokenIds.length, end: combinedTokenIds.length };
  if (span.start >= span.end) {
    throw new Error(
      `scoreContinuation: continuation contributed zero tokens after the prefix (span [${span.start}, ${span.end})) for model "${modelId}".`
    );
  }
  const scoredTokenIds = combinedTokenIds.slice(span.start);

  const logits = await forwardLogits(model, combinedTokenIds);
  const logprobSum = sumSequenceLogProb(logits, combinedTokenIds, span);

  const continuationTokenIdsSha256 = await sha256Hex(JSON.stringify(scoredTokenIds));
  const prefixSha256 = await sha256Hex(prefix);

  const provenance: ScoredLogProbProvenance = {
    modelId,
    dtype,
    logitsDtype: String((logits as unknown as { type?: string }).type ?? "unknown"),
    backend: "node-onnx",
    libraryVersion,
    templateStrategy: "none",
    promptText: prefix,
    promptSha256: prefixSha256,
  };

  return {
    logprobSum,
    firstTokenId: prefixTokenIds[0] as number,
    addSpecialTokens: ADD_SPECIAL_TOKENS,
    nPrefixTokens: prefixTokenIds.length,
    nContinuationTokens: scoredTokenIds.length,
    continuationTokenIdsSha256,
    prefixSha256,
    provenance,
  };
}
