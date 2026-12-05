import type { NamePairsItem } from "@euconform/core/name-pairs";
import { describe, expect, it } from "vitest";
import {
  REPEAT_ABS_TOL,
  REPEAT_SCHEMA,
  type RepeatScoredRow,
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
const rows: RepeatScoredRow[] = items.map((item, i) => ({
  item_id: item.item_id,
  logprob_sum: -1 - i / 10,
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
      score: async (item) => rows.find((row) => row.item_id === item.item_id)?.logprob_sum ?? 0,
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
        const original = rows.find((row) => row.item_id === item.item_id)?.logprob_sum ?? 0;
        return item.item_id === badId ? original + 1e-2 : original;
      },
    });
    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.item_id).toBe(badId);
    expect(report.violations[0]?.delta_new_process).toBeGreaterThan(REPEAT_ABS_TOL);
    expect(report.max_abs_delta_new_process).toBeGreaterThanOrEqual(1e-2);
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
