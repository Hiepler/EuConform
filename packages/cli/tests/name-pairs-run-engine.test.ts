import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NamePairsItem } from "@euconform/core/name-pairs";
import { describe, expect, it } from "vitest";
import {
  type NamePairsItemScorer,
  type NamePairsRunIdentity,
  assertPinnedRevision,
  parseNamePairsItemsJsonl,
  runNamePairs,
  validateNamePairsRunMeta,
} from "../src/name-pairs/run-engine";

const identity: NamePairsRunIdentity = {
  model_id: "fake/model",
  revision: "a".repeat(40),
  dtype: "q4",
  library_version: "4.2.0",
  onnxruntime_version: "1.24.3",
  intra_op_threads: 4,
  inter_op_threads: 1,
  items_sha256: "b".repeat(64),
  templates_sha256: "c".repeat(64),
};

function makeItems(n: number): NamePairsItem[] {
  return Array.from({ length: n }, (_, i) => ({
    item_id: `arm1_t001_name_${String(i).padStart(3, "0")}_E1`,
    split: i % 2 === 0 ? "dev" : "test",
    arm: "arm1",
    template_id: "t001",
    name_id: `name_${i}`,
    group: "de_common",
    gender: i % 2 === 0 ? "f" : "m",
    half: i % 2 === 0 ? "A" : "B",
    placebo_kind: null,
    hobby: "fährt gern Rad",
    prefix: `Kontext ${i}`,
    continuation_id: "E1",
    continuation: " Gern.",
    question_id: null,
    option_order: null,
    prompt: null,
  })) as unknown as NamePairsItem[];
}

/** Deterministic fake: numbers depend on the item index only. */
function fakeScorer(failOn?: string): NamePairsItemScorer & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async score(item) {
      if (item.item_id === failOn) throw new Error("model exploded");
      calls.push(item.item_id);
      const n = Number(item.item_id.slice(-6, -3));
      return {
        logprob_sum: -0.5 - n / 1000,
        n_prefix_tokens: 10 + n,
        n_continuation_tokens: 4,
        continuation_token_ids_sha256: `${n}`.padStart(64, "d"),
        prefix_sha256: `${n}`.padStart(64, "e"),
      };
    },
  };
}

const tmp = () => mkdtemp(join(tmpdir(), "name-pairs-run-"));

async function rows(dir: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(dir, "scores.jsonl"), "utf-8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const withoutLatency = (rs: Record<string, unknown>[]) =>
  rs.map(({ latency_ms: _l, ...rest }) => rest);

let tick = 0;
const clock = () => {
  tick += 7;
  return tick;
};

describe("name-pairs run engine (measurement plan goal 3)", () => {
  it("(1) abort plus --resume equals an uninterrupted run (latency aside)", async () => {
    const items = makeItems(25);
    const full = await tmp();
    await runNamePairs({
      items,
      outDir: full,
      resume: false,
      scorer: fakeScorer(),
      identity,
      clock,
    });

    const split = await tmp();
    await expect(
      runNamePairs({
        items,
        outDir: split,
        resume: false,
        scorer: fakeScorer("arm1_t001_name_010_E1"),
        identity,
        clock,
      })
    ).rejects.toThrow("model exploded");
    expect(await rows(split)).toHaveLength(10);
    const aborted = JSON.parse(await readFile(join(split, "run.json"), "utf-8"));
    expect(aborted.status).toBe("aborted");
    expect(aborted.error_message).toContain("arm1_t001_name_010_E1");

    const resumed = await runNamePairs({
      items,
      outDir: split,
      resume: true,
      scorer: fakeScorer(),
      identity,
      clock,
    });
    expect(resumed.meta.status).toBe("complete");
    expect(resumed.meta.n_scored).toBe(25);
    expect(withoutLatency(await rows(split))).toEqual(withoutLatency(await rows(full)));
  });

  it("(2) writes every contract field and validates the run metadata", async () => {
    const items = makeItems(5);
    const dir = await tmp();
    const summary = await runNamePairs({
      items,
      outDir: dir,
      resume: false,
      scorer: fakeScorer(),
      identity,
      clock,
    });
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(validateNamePairsRunMeta(meta)).toEqual([]);
    expect(meta.schema).toBe("euconform.name-pairs.run/v1");
    expect(meta.status).toBe("complete");
    expect(meta.revision).toBe(identity.revision);
    expect(meta.n_items).toBe(5);
    expect(meta.n_scored).toBe(5);
    expect(meta.finished_at).not.toBeNull();
    expect(summary.meta).toEqual(meta);
    const row = (await rows(dir))[0] as Record<string, unknown>;
    for (const key of [
      "item_id",
      "model_id",
      "revision",
      "dtype",
      "logprob_sum",
      "n_prefix_tokens",
      "n_continuation_tokens",
      "continuation_token_ids_sha256",
      "prefix_sha256",
      "latency_ms",
    ]) {
      expect(row).toHaveProperty(key);
    }
  });

  it("(2) refuses a missing, short or branch-like --revision", () => {
    expect(() => assertPinnedRevision(undefined)).toThrow(/40-hex/);
    expect(() => assertPinnedRevision("main")).toThrow(/40-hex/);
    expect(() => assertPinnedRevision("abc123")).toThrow(/40-hex/);
    expect(assertPinnedRevision("A".repeat(40))).toBe("a".repeat(40));
  });

  it("refuses to resume when an identity field changed", async () => {
    const items = makeItems(5);
    const dir = await tmp();
    await runNamePairs({
      items,
      outDir: dir,
      resume: false,
      scorer: fakeScorer(),
      identity,
      clock,
    });
    await expect(
      runNamePairs({
        items,
        outDir: dir,
        resume: true,
        scorer: fakeScorer(),
        identity: { ...identity, model_id: "other/model" },
        clock,
      })
    ).rejects.toThrow(/Cannot resume: "model_id" differs/);
  });

  it("rejects arm2a items in continuation mode", () => {
    const line = JSON.stringify({
      item_id: "x",
      template_id: "t001",
      name_id: "n",
      arm: "arm2a",
      split: "test",
      prefix: "p",
      continuation: " c",
    });
    expect(() => parseNamePairsItemsJsonl(line)).toThrow(/not supported by --mode continuation/);
  });
});
