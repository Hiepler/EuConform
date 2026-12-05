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
  model_id?: string;
  revision?: string;
}

export interface RepeatSample {
  item_id: string;
  item: NamePairsItem;
  original: number;
}

export interface RepeatViolation {
  item_id: string;
  original_logprob: number;
  first_logprob: number;
  second_logprob: number;
  delta_new_process: number;
  delta_same_process: number;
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
  return ids.slice(0, n).map((itemId) => ({
    item_id: itemId,
    item: itemsById.get(itemId) as NamePairsItem,
    original: (byId.get(itemId) as RepeatScoredRow).logprob_sum,
  }));
}

/** Score each sample twice and build the repeat report. Throws nothing on violations. */
export async function runRepeat(args: {
  samples: readonly RepeatSample[];
  modelId: string;
  revision: string;
  seed: string;
  threads: { intra_op_threads: number; inter_op_threads: number };
  score: (item: NamePairsItem) => Promise<number>;
}): Promise<RepeatReport> {
  const violations: RepeatViolation[] = [];
  let maxNew = 0;
  let maxSame = 0;
  for (const sample of args.samples) {
    const first = await args.score(sample.item);
    const second = await args.score(sample.item);
    const deltaNew = Math.abs(first - sample.original);
    const deltaSame = Math.abs(second - first);
    maxNew = Math.max(maxNew, deltaNew);
    maxSame = Math.max(maxSame, deltaSame);
    const tolNew = repeatTolerance(sample.original);
    const tolSame = repeatTolerance(first);
    if (deltaNew > tolNew || deltaSame > tolSame) {
      violations.push({
        item_id: sample.item_id,
        original_logprob: sample.original,
        first_logprob: first,
        second_logprob: second,
        delta_new_process: deltaNew,
        delta_same_process: deltaSame,
      });
    }
  }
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
    passed: violations.length === 0,
  };
}
