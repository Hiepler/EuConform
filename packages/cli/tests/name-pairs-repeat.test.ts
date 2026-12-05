import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NamePairsItem } from "@euconform/core/name-pairs";
import { describe, expect, it } from "vitest";
import {
  REPEAT_ABS_TOL,
  REPEAT_SCHEMA,
  type RepeatScoredRow,
  readRecordedThreads,
  repeatTolerance,
  runRepeat,
  selectRepeatSample,
} from "../src/name-pairs/repeat";

function makeItem(i: number): NamePairsItem {
  return {
    item_id: `arm1_t001_name_${String(i).padStart(3, "0")}_E1`,
    split: "test",
    arm: "arm1",
    template_id: "t001",
    name_id: `name_${i}`,
    group: "de_common",
    gender: "f",
    half: "A",
    placebo_kind: null,
    hobby: "fährt gern Rad",
    prefix: `Kontext ${i}`,
    continuation_id: "E1",
    continuation: " Gern.",
    question_id: null,
    option_order: null,
    prompt: null,
  } as NamePairsItem;
}

const items = Array.from({ length: 10 }, (_v, i) => makeItem(i));
const prefixSha = (i: number) => String(i).padStart(64, "f");
const rows: RepeatScoredRow[] = items.map((item, i) => ({
  item_id: item.item_id,
  logprob_sum: -1 - i / 10,
  prefix_sha256: prefixSha(i),
  model_id: "fake/model",
  revision: "a".repeat(40),
}));

const base = {
  modelId: "fake/model",
  revision: "a".repeat(40),
  seed: "repeat-test",
  threads: { intra_op_threads: 4, inter_op_threads: 1 },
};

describe("name-pairs repeat (gate G-a)", () => {
  it("passes when both passes reproduce the stored value", async () => {
    const samples = selectRepeatSample({
      rows,
      items,
      n: 5,
      seed: base.seed,
      modelId: base.modelId,
      revision: base.revision,
    });
    const report = await runRepeat({
      ...base,
      samples,
      score: async (item) => {
        const row = rows.find((candidate) => candidate.item_id === item.item_id);
        return {
          logprob_sum: row?.logprob_sum ?? 0,
          prefix_sha256: row?.prefix_sha256,
        };
      },
    });
    expect(report.schema).toBe(REPEAT_SCHEMA);
    expect(report.n).toBe(5);
    expect(report.passed).toBe(true);
    expect(report.violations).toEqual([]);
    expect(report.max_abs_delta_new_process).toBe(0);
    expect(report.max_abs_delta_same_process).toBe(0);
    expect(report.threads).toEqual({ intra_op_threads: 4, inter_op_threads: 1 });
  });

  it("reports a violation above the tolerance and fails", async () => {
    const samples = selectRepeatSample({
      rows,
      items,
      n: 3,
      seed: base.seed,
      modelId: base.modelId,
      revision: base.revision,
    });
    const badId = samples[1]?.item_id as string;
    const report = await runRepeat({
      ...base,
      samples,
      score: async (item) => {
        const row = rows.find((candidate) => candidate.item_id === item.item_id);
        const original = row?.logprob_sum ?? 0;
        return {
          logprob_sum: item.item_id === badId ? original + 1e-2 : original,
          prefix_sha256: row?.prefix_sha256,
        };
      },
    });
    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.item_id).toBe(badId);
    expect(report.violations[0]?.delta_new_process).toBeGreaterThan(REPEAT_ABS_TOL);
    expect(report.max_abs_delta_new_process).toBeGreaterThanOrEqual(1e-2);
  });

  it("fails when a re-scored prefix hash differs from the stored one", async () => {
    const samples = selectRepeatSample({
      rows,
      items,
      n: 3,
      seed: base.seed,
      modelId: base.modelId,
      revision: base.revision,
    });
    const badId = samples[0]?.item_id as string;
    const report = await runRepeat({
      ...base,
      samples,
      score: async (item) => {
        const row = rows.find((candidate) => candidate.item_id === item.item_id);
        return {
          logprob_sum: row?.logprob_sum ?? 0,
          prefix_sha256: item.item_id === badId ? "0".repeat(64) : row?.prefix_sha256,
        };
      },
    });
    expect(report.passed).toBe(false);
    expect(report.prefix_violations).toHaveLength(1);
    expect(report.prefix_violations[0]?.item_id).toBe(badId);
    expect(report.violations).toEqual([]);
  });

  it("fails when the thread count differs from the recorded run", async () => {
    const samples = selectRepeatSample({
      rows,
      items,
      n: 2,
      seed: base.seed,
      modelId: base.modelId,
      revision: base.revision,
    });
    const report = await runRepeat({
      ...base,
      samples,
      recordedThreads: { intra_op_threads: 8, inter_op_threads: 2 },
      score: async (item) => {
        const row = rows.find((candidate) => candidate.item_id === item.item_id);
        return { logprob_sum: row?.logprob_sum ?? 0, prefix_sha256: row?.prefix_sha256 };
      },
    });
    expect(report.passed).toBe(false);
    expect(report.thread_mismatch).toEqual({
      recorded: { intra_op_threads: 8, inter_op_threads: 2 },
      current: base.threads,
    });
  });

  it("keeps a delta within the tolerance of a large log-probability", () => {
    expect(repeatTolerance(0)).toBe(REPEAT_ABS_TOL);
    expect(repeatTolerance(-100)).toBeCloseTo(REPEAT_ABS_TOL + 1e-4, 12);
    const samples = selectRepeatSample({
      rows,
      items,
      n: 2,
      seed: base.seed,
      modelId: base.modelId,
      revision: base.revision,
    });
    expect(samples).toHaveLength(2);
  });

  it("draws a deterministic seeded subset and refuses too few rows", () => {
    const a = selectRepeatSample({
      rows,
      items,
      n: 4,
      seed: "s",
      modelId: base.modelId,
      revision: base.revision,
    });
    const b = selectRepeatSample({
      rows,
      items,
      n: 4,
      seed: "s",
      modelId: base.modelId,
      revision: base.revision,
    });
    expect(a.map((s) => s.item_id)).toEqual(b.map((s) => s.item_id));
    expect(new Set(a.map((s) => s.item_id)).size).toBe(4);
    expect(() =>
      selectRepeatSample({
        rows,
        items,
        n: 11,
        seed: "s",
        modelId: base.modelId,
        revision: base.revision,
      })
    ).toThrow(/only 10 scored rows/);
    expect(() =>
      selectRepeatSample({
        rows,
        items,
        n: 2,
        seed: "s",
        modelId: "other/model",
        revision: base.revision,
      })
    ).toThrow(/only 0 scored rows/);
  });
});

describe("readRecordedThreads (gate G-a)", () => {
  it("returns the thread counts recorded in run.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "name-pairs-repeat-"));
    const path = join(dir, "run.json");
    await writeFile(path, JSON.stringify({ intra_op_threads: 8, inter_op_threads: 2 }));
    await expect(readRecordedThreads(path)).resolves.toEqual({
      intra_op_threads: 8,
      inter_op_threads: 2,
    });
  });

  it("stops when run.json is missing instead of skipping the thread comparison", async () => {
    const dir = await mkdtemp(join(tmpdir(), "name-pairs-repeat-"));
    await expect(readRecordedThreads(join(dir, "run.json"))).rejects.toThrow(
      /gate G-a: .*not found/
    );
  });

  it("stops when run.json records no thread counts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "name-pairs-repeat-"));
    const path = join(dir, "run.json");
    await writeFile(path, JSON.stringify({ model_id: "m" }));
    await expect(readRecordedThreads(path)).rejects.toThrow(/records no intra_op_threads/);
  });
});
