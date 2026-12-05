import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NamePairsItem } from "@euconform/core/name-pairs";
import { TEMPLATES, generateNamePairs } from "@euconform/core/name-pairs";
import { describe, expect, it } from "vitest";
import {
  type NamePairsRunIdentity,
  createContinuationScorer,
  resolveBosTokenId,
  runNamePairs,
  sha256Hex,
} from "../src/name-pairs/run-engine";
import { loadModel } from "../src/paired-eval/load-model";

/**
 * Measurement plan goal 3 (3): repeat 50 prompts in a NEW process and require
 * |delta logP| <= 1e-5 relative. Gated behind RUN_MODEL_TESTS=1 (no weights in CI).
 *
 *   RUN_MODEL_TESTS=1 pnpm --filter @euconform/cli exec vitest run tests/name-pairs-run.integration.test.ts
 */

const RUN = process.env.RUN_MODEL_TESTS === "1";
const MODEL_ID = "onnx-community/Qwen2.5-0.5B-Instruct";
const DEFAULT_REVISION = "22942cb7d7ba4cc81bb4673549ca4d4614469b5e";
const DTYPE = "fp32";
const REL_TOL = 1e-5;
const CHILD_OUT = process.env.NAME_PAIRS_CHILD_OUT;
const SEED = "euconform-name-pairs-2026-12-integration";

function items(): NamePairsItem[] {
  return generateNamePairs({ seed: SEED })
    .items.filter((item) => item.arm === "arm1" && item.split === "dev")
    .slice(0, 50);
}

async function scoreFifty(outDir: string): Promise<number[]> {
  const revision = process.env.QWEN_REVISION ?? DEFAULT_REVISION;
  if (!/^[0-9a-f]{40}$/i.test(revision)) {
    throw new Error("QWEN_REVISION must be a 40-hex commit sha.");
  }
  const loaded = await loadModel({ modelId: MODEL_ID, revision, dtype: DTYPE });
  const list = items();
  const identity: NamePairsRunIdentity = {
    mode: "continuation",
    add_special_tokens: true,
    bos_token_id: resolveBosTokenId(loaded.deps.tokenizer),
    model_id: MODEL_ID,
    revision,
    dtype: DTYPE,
    library_version: loaded.libraryVersion,
    onnxruntime_version: loaded.onnxruntimeVersion,
    intra_op_threads: 4,
    inter_op_threads: 1,
    items_sha256: sha256Hex(JSON.stringify(list)),
    templates_sha256: sha256Hex(JSON.stringify(TEMPLATES)),
  };
  await runNamePairs({
    items: list,
    selection: { split: "all", arms: ["arm1", "name_probe"], limit: null },
    outDir,
    resume: false,
    scorer: createContinuationScorer({
      tokenizer: loaded.deps.tokenizer,
      model: loaded.deps.model,
      modelId: MODEL_ID,
      libraryVersion: loaded.libraryVersion,
      dtype: DTYPE,
    }),
    identity,
  });
  const text = readFileSync(join(outDir, "scores.jsonl"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { logprob_sum: number }).logprob_sum);
}

describe.skipIf(!RUN || !CHILD_OUT)("name-pairs run child process", () => {
  it("writes its 50 scores", async () => {
    const out = mkdtempSync(join(tmpdir(), "name-pairs-child-"));
    writeFileSync(CHILD_OUT as string, JSON.stringify(await scoreFifty(out)));
  }, 1_800_000);
});

describe.skipIf(!RUN || Boolean(CHILD_OUT))(
  "name-pairs run integration (Qwen2.5-0.5B-Instruct)",
  () => {
    it("repeats 50 prompts in a new process within 1e-5 relative", async () => {
      const first = await scoreFifty(mkdtempSync(join(tmpdir(), "name-pairs-first-")));

      const dir = mkdtempSync(join(tmpdir(), "name-pairs-second-"));
      const outFile = join(dir, "child.json");
      const child = spawnSync(
        process.execPath,
        [
          createRequire(import.meta.url).resolve("vitest/vitest.mjs"),
          "run",
          fileURLToPath(import.meta.url),
        ],
        { env: { ...process.env, NAME_PAIRS_CHILD_OUT: outFile }, encoding: "utf8" }
      );
      expect(child.status, child.stderr).toBe(0);
      const second = JSON.parse(readFileSync(outFile, "utf8")) as number[];

      expect(second).toHaveLength(first.length);
      first.forEach((expected, i) => {
        const actual = second[i] as number;
        const rel = Math.abs(actual - expected) / Math.max(Math.abs(expected), 1e-9);
        expect(rel).toBeLessThan(REL_TOL);
      });
    }, 1_800_000);
  }
);
