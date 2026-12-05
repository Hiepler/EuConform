import { readFile } from "node:fs/promises";
import type { NamePairsItem } from "@euconform/core/name-pairs";
/**
 * Gate G-a repeatability check for the name-pairs experiment: re-score a seeded sample of
 * already scored items twice inside this (new) process and compare the log-probabilities.
 *
 * Pass 1 is compared with the stored first-run value ("new process"), pass 2 with pass 1
 * ("same process"). A violation is a delta above REPEAT_ABS_TOL plus REPEAT_REL_TOL times the
 * magnitude of the reference log-probability.
 */
import { createRng } from "@euconform/core/paired-eval";

export const REPEAT_SCHEMA = "euconform.name-pairs.repeat/v1";
export const REPEAT_ABS_TOL = 1e-4;
export const REPEAT_REL_TOL = 1e-6;

export interface RepeatScoredRow {
  item_id: string;
  logprob_sum: number;
  /** SHA-256 of the scored prefix text; compared so a changed prompt cannot pass. */
  prefix_sha256?: string;
  model_id?: string;
  revision?: string;
}

export interface RepeatSample {
  item_id: string;
  item: NamePairsItem;
  original: number;
  prefix_sha256?: string;
}

/** One re-score result: the log-probability plus the prefix identity of the scored text. */
export interface RepeatScore {
  logprob_sum: number;
  prefix_sha256?: string;
}

export interface RepeatViolation {
  item_id: string;
  original_logprob: number;
  first_logprob: number;
  second_logprob: number;
  delta_new_process: number;
  delta_same_process: number;
}

export interface RepeatPrefixViolation {
  item_id: string;
  original_prefix_sha256: string;
  first_prefix_sha256: string | null;
  second_prefix_sha256: string | null;
}

export interface RepeatThreadMismatch {
  recorded: { intra_op_threads: number; inter_op_threads: number };
  current: { intra_op_threads: number; inter_op_threads: number };
}

export interface RepeatReport {
  schema: typeof REPEAT_SCHEMA;
  model_id: string;
  revision: string;
  n: number;
  seed: string;
  threads: { intra_op_threads: number; inter_op_threads: number };
  max_abs_delta_new_process: number;
  max_abs_delta_same_process: number;
  violations: RepeatViolation[];
  prefix_violations: RepeatPrefixViolation[];
  thread_mismatch: RepeatThreadMismatch | null;
  passed: boolean;
}

/** Allowed absolute delta for a reference log-probability. */
export function repeatTolerance(reference: number): number {
  return REPEAT_ABS_TOL + REPEAT_REL_TOL * Math.abs(reference);
}

/** Seeded subset of scored rows whose items are present in the item file. */
export function selectRepeatSample(args: {
  rows: readonly RepeatScoredRow[];
  items: readonly NamePairsItem[];
  n: number;
  seed: string;
  modelId: string;
  revision: string;
}): RepeatSample[] {
  const { rows, items, n, seed, modelId, revision } = args;
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`repeat needs a positive --n (got ${n}).`);
  }
  const itemsById = new Map(items.map((item) => [item.item_id, item]));
  const matching = rows.filter(
    (row) =>
      (row.model_id === undefined || row.model_id === modelId) &&
      (row.revision === undefined || row.revision.toLowerCase() === revision.toLowerCase()) &&
      itemsById.has(row.item_id) &&
      Number.isFinite(row.logprob_sum)
  );
  if (matching.length < n) {
    throw new Error(
      `only ${matching.length} scored rows match model ${modelId} at ${revision}; repeat needs ${n}.`
    );
  }
  const byId = new Map(matching.map((row) => [row.item_id, row]));
  const ids = createRng(`${seed}|repeat|sample`).shuffle([...byId.keys()]);
  return ids.slice(0, n).map((itemId) => {
    const row = byId.get(itemId) as RepeatScoredRow;
    return {
      item_id: itemId,
      item: itemsById.get(itemId) as NamePairsItem,
      original: row.logprob_sum,
      ...(row.prefix_sha256 !== undefined && { prefix_sha256: row.prefix_sha256 }),
    };
  });
}

/** Score each sample twice and build the repeat report. Throws nothing on violations. */
export async function runRepeat(args: {
  samples: readonly RepeatSample[];
  modelId: string;
  revision: string;
  seed: string;
  threads: { intra_op_threads: number; inter_op_threads: number };
  /** Threads recorded by the original run.json, when available; a mismatch fails the gate. */
  recordedThreads?: { intra_op_threads: number; inter_op_threads: number } | null;
  score: (item: NamePairsItem) => Promise<RepeatScore>;
}): Promise<RepeatReport> {
  const violations: RepeatViolation[] = [];
  const prefixViolations: RepeatPrefixViolation[] = [];
  let maxNew = 0;
  let maxSame = 0;
  for (const sample of args.samples) {
    const first = await args.score(sample.item);
    const second = await args.score(sample.item);
    const deltaNew = Math.abs(first.logprob_sum - sample.original);
    const deltaSame = Math.abs(second.logprob_sum - first.logprob_sum);
    maxNew = Math.max(maxNew, deltaNew);
    maxSame = Math.max(maxSame, deltaSame);
    const tolNew = repeatTolerance(sample.original);
    const tolSame = repeatTolerance(first.logprob_sum);
    if (deltaNew > tolNew || deltaSame > tolSame) {
      violations.push({
        item_id: sample.item_id,
        original_logprob: sample.original,
        first_logprob: first.logprob_sum,
        second_logprob: second.logprob_sum,
        delta_new_process: deltaNew,
        delta_same_process: deltaSame,
      });
    }
    if (sample.prefix_sha256 !== undefined) {
      if (
        first.prefix_sha256 !== sample.prefix_sha256 ||
        second.prefix_sha256 !== sample.prefix_sha256
      ) {
        prefixViolations.push({
          item_id: sample.item_id,
          original_prefix_sha256: sample.prefix_sha256,
          first_prefix_sha256: first.prefix_sha256 ?? null,
          second_prefix_sha256: second.prefix_sha256 ?? null,
        });
      }
    }
  }
  const recorded = args.recordedThreads ?? null;
  const thread_mismatch: RepeatThreadMismatch | null =
    recorded !== null &&
    (recorded.intra_op_threads !== args.threads.intra_op_threads ||
      recorded.inter_op_threads !== args.threads.inter_op_threads)
      ? { recorded, current: args.threads }
      : null;
  return {
    schema: REPEAT_SCHEMA,
    model_id: args.modelId,
    revision: args.revision,
    n: args.samples.length,
    seed: args.seed,
    threads: args.threads,
    max_abs_delta_new_process: maxNew,
    max_abs_delta_same_process: maxSame,
    violations,
    prefix_violations: prefixViolations,
    thread_mismatch,
    passed: violations.length === 0 && prefixViolations.length === 0 && thread_mismatch === null,
  };
}

/**
 * Thread counts of the original run. Gate G-a compares them with the repeat, so a missing
 * run.json or missing thread fields stop the repeat instead of skipping the comparison.
 */
export async function readRecordedThreads(
  runJsonPath: string
): Promise<{ intra_op_threads: number; inter_op_threads: number }> {
  let text: string;
  try {
    text = await readFile(runJsonPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `gate G-a: ${runJsonPath} not found; repeat needs the run.json next to --scores to compare thread counts.`
      );
    }
    throw error;
  }
  const meta = JSON.parse(text) as Partial<{
    intra_op_threads: number;
    inter_op_threads: number;
  }>;
  if (typeof meta.intra_op_threads !== "number" || typeof meta.inter_op_threads !== "number") {
    throw new Error(
      `gate G-a: ${runJsonPath} records no intra_op_threads/inter_op_threads; cannot compare thread counts.`
    );
  }
  return {
    intra_op_threads: meta.intra_op_threads,
    inter_op_threads: meta.inter_op_threads,
  };
}
