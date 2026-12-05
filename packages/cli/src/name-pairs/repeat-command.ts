import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineCommand } from "citty";
import consola from "consola";
import { SESSION_THREADS, loadModel } from "../paired-eval/load-model";
import { exitWithError } from "../utils/exit";
import { type RepeatScoredRow, repeatTolerance, runRepeat, selectRepeatSample } from "./repeat";
import {
  assertPinnedRevision,
  createContinuationScorer,
  parseNamePairsItemsJsonl,
} from "./run-engine";

const DTYPES = ["fp32", "q8", "q4"] as const;

export default defineCommand({
  meta: {
    name: "repeat",
    description: "Gate G-a: re-score 200 scored items twice in this process and write repeat.json",
  },
  args: {
    items: { type: "string", description: "items.jsonl used for the original run", required: true },
    scores: { type: "string", description: "scores.jsonl of the original run", required: true },
    model: { type: "string", description: "Hugging Face model id", required: true },
    revision: { type: "string", description: "40-hex commit sha", required: true },
    dtype: { type: "string", description: "fp32 | q8 | q4", required: true },
    n: { type: "string", description: "Items to re-score (default 200)", default: "200" },
    seed: { type: "string", description: "Seed for the item sample", required: true },
    out: { type: "string", description: "Path of repeat.json", required: true },
  },
  async run({ args }) {
    try {
      await execute(args);
    } catch (error) {
      exitWithError(error instanceof Error ? error.message : String(error));
    }
  },
});

function positiveInt(value: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`--${flag} must be a positive integer (got ${JSON.stringify(value)}).`);
  }
  return Number(value);
}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  if (!allowed.includes(value as T)) {
    throw new Error(
      `--${flag} must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)}).`
    );
  }
  return value as T;
}

async function readRecordedThreads(
  runJsonPath: string
): Promise<{ intra_op_threads: number; inter_op_threads: number } | null> {
  let text: string;
  try {
    text = await readFile(runJsonPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const meta = JSON.parse(text) as Partial<{
    intra_op_threads: number;
    inter_op_threads: number;
  }>;
  if (typeof meta.intra_op_threads !== "number" || typeof meta.inter_op_threads !== "number") {
    return null;
  }
  return {
    intra_op_threads: meta.intra_op_threads,
    inter_op_threads: meta.inter_op_threads,
  };
}

async function execute(args: Record<string, unknown>): Promise<void> {
  const modelId = String(args.model);
  const revision = assertPinnedRevision(args.revision);
  const dtype = oneOf(String(args.dtype), DTYPES, "dtype");
  const n = positiveInt(String(args.n), "n");
  const seed = String(args.seed);
  const outPath = String(args.out);

  const items = parseNamePairsItemsJsonl(await readFile(String(args.items), "utf-8"));
  const rows = (await readFile(String(args.scores), "utf-8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RepeatScoredRow);
  const samples = selectRepeatSample({ rows, items, n, seed, modelId, revision });
  const recordedThreads = await readRecordedThreads(join(dirname(String(args.scores)), "run.json"));

  const loaded = await loadModel({ modelId, revision, dtype });
  const scorer = createContinuationScorer({
    tokenizer: loaded.deps.tokenizer,
    model: loaded.deps.model,
    modelId,
    libraryVersion: loaded.libraryVersion,
    dtype,
  });
  const report = await runRepeat({
    samples,
    modelId,
    revision,
    seed,
    threads: {
      intra_op_threads: SESSION_THREADS.intraOpNumThreads,
      inter_op_threads: SESSION_THREADS.interOpNumThreads,
    },
    recordedThreads,
    score: async (item) => {
      const fields = await scorer.score(item);
      if (!("logprob_sum" in fields)) {
        throw new Error(`repeat needs continuation items; ${item.item_id} is a label item.`);
      }
      return { logprob_sum: fields.logprob_sum, prefix_sha256: fields.prefix_sha256 };
    },
  });

  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  if (!report.passed) {
    const reasons: string[] = [];
    const first = report.violations[0];
    if (first !== undefined) {
      reasons.push(
        `${report.violations.length} of ${report.n} items exceed ${repeatTolerance(first.original_logprob)} (first: ${first.item_id})`
      );
    }
    const firstPrefix = report.prefix_violations[0];
    if (firstPrefix !== undefined) {
      reasons.push(
        `${report.prefix_violations.length} prefix hash mismatches (first: ${firstPrefix.item_id})`
      );
    }
    if (report.thread_mismatch !== null) {
      reasons.push(
        `thread count differs from run.json (${report.thread_mismatch.recorded.intra_op_threads}/${report.thread_mismatch.recorded.inter_op_threads} vs ${report.thread_mismatch.current.intra_op_threads}/${report.thread_mismatch.current.inter_op_threads})`
      );
    }
    throw new Error(`repeat failed: ${reasons.join("; ")}. Wrote ${outPath}.`);
  }
  consola.success(
    `repeat passed for ${report.n} items (max |delta| new ${report.max_abs_delta_new_process}, same ${report.max_abs_delta_same_process}) -> ${outPath}`
  );
}
