import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LabelTokenizer } from "@euconform/core";
import {
  type NamePairsItem,
  type NamePairsSelection,
  generateNamePairs,
} from "@euconform/core/name-pairs";
import { describe, expect, it } from "vitest";
import {
  type NamePairsItemScorer,
  type NamePairsRunIdentity,
  assertChatTemplateForLabel,
  assertLabelTokensForRun,
  assertPinnedRevision,
  computeMStar,
  createLabelScorer,
  parseNamePairsItemsJsonl,
  resolveArm2aLabelTokenIds,
  resolveTemplatesSha256,
  runNamePairs,
  validateNamePairsRunMeta,
  writeAbortedRun,
} from "../src/name-pairs/run-engine";

const identity: NamePairsRunIdentity = {
  mode: "continuation",
  add_special_tokens: true,
  bos_token_id: 1,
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

const selection: NamePairsSelection = {
  split: "all",
  arms: ["arm1", "name_probe"],
  limit: null,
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
        first_token_id: 1,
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
      selection,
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
        selection,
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
      selection,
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
      selection,
      outDir: dir,
      resume: false,
      scorer: fakeScorer(),
      identity,
      clock,
    });
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(validateNamePairsRunMeta(meta)).toEqual([]);
    expect(meta.schema).toBe("euconform.name-pairs.run/v2");
    expect(meta.first_token_mode).toBe("bos");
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
      "first_token_id",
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
      selection,
      outDir: dir,
      resume: false,
      scorer: fakeScorer(),
      identity,
      clock,
    });
    await expect(
      runNamePairs({
        items,
        selection,
        outDir: dir,
        resume: true,
        scorer: fakeScorer(),
        identity: { ...identity, model_id: "other/model" },
        clock,
      })
    ).rejects.toThrow(/Cannot resume: "model_id" differs/);
  });

  it("(2) aborts when the first prefix token changes within a run (gate G-c)", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    let call = 0;
    const changing: NamePairsItemScorer = {
      async score() {
        call += 1;
        return {
          logprob_sum: -0.5,
          first_token_id: call === 1 ? 1 : 2,
          n_prefix_tokens: 10,
          n_continuation_tokens: 4,
          continuation_token_ids_sha256: "d".repeat(64),
          prefix_sha256: "e".repeat(64),
        };
      },
    };
    await expect(
      runNamePairs({
        items,
        selection,
        outDir: dir,
        resume: false,
        scorer: changing,
        identity,
        clock,
      })
    ).rejects.toThrow(/gate G-c/);
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(meta.status).toBe("aborted");
    expect(meta.first_token_id).toBe(1);
    expect(meta.error_message).toContain("gate G-c");
    expect(await rows(dir)).toHaveLength(1);
  });

  it("(G-c) accepts BOS models whose prefixes start with different words", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    const bosScorer: NamePairsItemScorer = {
      async score() {
        return {
          logprob_sum: -0.5,
          first_token_id: 1,
          n_prefix_tokens: 10,
          n_continuation_tokens: 4,
          continuation_token_ids_sha256: "d".repeat(64),
          prefix_sha256: "e".repeat(64),
        };
      },
    };
    const summary = await runNamePairs({
      items,
      selection,
      outDir: dir,
      resume: false,
      scorer: bosScorer,
      identity,
      firstTokenWithoutSpecialTokens: () => 77,
      clock,
    });
    expect(summary.meta.status).toBe("complete");
    expect(summary.meta.first_token_mode).toBe("bos");
    expect(summary.meta.first_token_id).toBe(1);
  });

  it("(G-c) accepts non-BOS models when every first token matches its prefix text", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    const textScorer: NamePairsItemScorer = {
      async score(item) {
        const match = /Kontext (\d+)/.exec(item.prefix);
        const id = 100 + Number(match?.[1] ?? 0);
        return {
          logprob_sum: -0.5,
          first_token_id: id,
          n_prefix_tokens: 10,
          n_continuation_tokens: 4,
          continuation_token_ids_sha256: "d".repeat(64),
          prefix_sha256: "e".repeat(64),
        };
      },
    };
    const summary = await runNamePairs({
      items,
      selection,
      outDir: dir,
      resume: false,
      scorer: textScorer,
      identity: { ...identity, bos_token_id: null },
      firstTokenWithoutSpecialTokens: (text) => 100 + Number(/Kontext (\d+)/.exec(text)?.[1] ?? 0),
      clock,
    });
    expect(summary.meta.status).toBe("complete");
    expect(summary.meta.first_token_mode).toBe("text");
  });

  it("(G-c) aborts when the BOS disappears mid-run", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    let call = 0;
    const scorer: NamePairsItemScorer = {
      async score() {
        call += 1;
        return {
          logprob_sum: -0.5,
          first_token_id: call === 2 ? 5 : 1,
          n_prefix_tokens: 10,
          n_continuation_tokens: 4,
          continuation_token_ids_sha256: "d".repeat(64),
          prefix_sha256: "e".repeat(64),
        };
      },
    };
    await expect(
      runNamePairs({
        items,
        selection,
        outDir: dir,
        resume: false,
        scorer,
        identity,
        clock,
      })
    ).rejects.toThrow(/expected first token 1 \(mode "bos"\) but found 5/);
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(meta.first_token_mode).toBe("bos");
    expect(meta.error_message).toContain("gate G-c");
  });

  it("(G-c) aborts when a non-BOS tokenizer prepends a hidden special token", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    let call = 0;
    const scorer: NamePairsItemScorer = {
      async score() {
        call += 1;
        return {
          logprob_sum: -0.5,
          first_token_id: call === 2 ? 1 : 42,
          n_prefix_tokens: 10,
          n_continuation_tokens: 4,
          continuation_token_ids_sha256: "d".repeat(64),
          prefix_sha256: "e".repeat(64),
        };
      },
    };
    await expect(
      runNamePairs({
        items,
        selection,
        outDir: dir,
        resume: false,
        scorer,
        identity: { ...identity, bos_token_id: null },
        firstTokenWithoutSpecialTokens: () => 42,
        clock,
      })
    ).rejects.toThrow(/expected first token 42 \(mode "text"\) but found 1/);
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(meta.first_token_mode).toBe("text");
  });

  it("(P6c) accepts single distinct label tokens and records them", async () => {
    const tokenizer = {
      apply_chat_template: () => "",
      encode: (text: string) => (text === "A" ? [10] : text === "B" ? [11] : [1]),
    } as unknown as LabelTokenizer;
    expect(resolveArm2aLabelTokenIds(tokenizer, "fake/model")).toEqual([10, 11]);

    const dir = await tmp();
    const ids = await assertLabelTokensForRun({
      tokenizer,
      modelId: "fake/model",
      outDir: dir,
      identity: { ...identity, mode: "label" },
      selection: { split: "all", arms: ["arm2a"], limit: null },
      nItems: 4,
      nItemsTotal: 4,
    });
    expect(ids).toEqual([10, 11]);
  });

  it("(P6c) aborts before the first item when a label is not one token", async () => {
    const tokenizer = {
      apply_chat_template: () => "",
      encode: (text: string) => (text === "A" ? [10, 11] : [11]),
    } as unknown as LabelTokenizer;
    const dir = await tmp();
    await expect(
      assertLabelTokensForRun({
        tokenizer,
        modelId: "fake/model",
        outDir: dir,
        identity: { ...identity, mode: "label" },
        selection: { split: "all", arms: ["arm2a"], limit: null },
        nItems: 4,
        nItemsTotal: 4,
      })
    ).rejects.toThrow(/not exactly one token/);
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(meta.status).toBe("aborted");
    expect(meta.mode).toBe("label");
    expect(meta.error_message).toContain("not exactly one token");
    expect(meta.n_scored).toBe(0);
  });

  it("(P6c) aborts when both labels map to the same token", async () => {
    const tokenizer = {
      apply_chat_template: () => "",
      encode: () => [7],
    } as unknown as LabelTokenizer;
    expect(() => resolveArm2aLabelTokenIds(tokenizer, "fake/model")).toThrow(/same token id/);
  });

  it("(P6c) records label_token_ids in run.json for a label run", async () => {
    const items = makeItems(3).map((item) => ({ ...item, arm: "arm2a" }));
    const dir = await tmp();
    const scorer: NamePairsItemScorer = {
      async score() {
        return {
          logprob_a: -0.5,
          logprob_b: -1,
          m_star: 0.5,
          label_mass: 0.7,
          template_sha256: "a".repeat(64),
          rendered_prompt_sha256: "b".repeat(64),
          n_tokens: 12,
          thinking_mode: "default",
        };
      },
    };
    const summary = await runNamePairs({
      items: items as unknown as NamePairsItem[],
      selection: { split: "all", arms: ["arm2a"], limit: null },
      outDir: dir,
      resume: false,
      scorer,
      identity: { ...identity, mode: "label" },
      labelTokenIds: [10, 11],
      clock,
    });
    expect(summary.meta.label_token_ids).toEqual([10, 11]);
    expect(summary.meta.first_token_id).toBe(-1);
    expect(validateNamePairsRunMeta(summary.meta)).toEqual([]);
    const labelRows = (await readFile(join(dir, "labels.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const row = labelRows[0] as Record<string, unknown>;
    expect(row).toHaveProperty("m_star");
    expect(row).not.toHaveProperty("first_token_id");
  });

  it("skips arm2a items in continuation mode", () => {
    const line = JSON.stringify({
      item_id: "x",
      template_id: "t001",
      name_id: "n",
      arm: "arm2a",
      split: "test",
      prefix: "p",
      continuation: " c",
    });
    expect(() => parseNamePairsItemsJsonl(line)).toThrow(
      /no prompts for --mode continuation \(arms: name_probe, arm1\)/
    );
  });

  it("reads the mixed items.jsonl from generate in both modes", () => {
    const generated = generateNamePairs({ seed: "euconform-name-pairs-mixed-items" });
    const counts = generated.manifest.item_counts;
    expect(counts.arm1).toBeGreaterThan(0);
    expect(counts.arm2a).toBeGreaterThan(0);

    const continuation = parseNamePairsItemsJsonl(generated.jsonl, "continuation");
    expect(continuation).toHaveLength(counts.name_probe + counts.arm1);
    expect(continuation.every((item) => item.arm !== "arm2a")).toBe(true);

    const label = parseNamePairsItemsJsonl(generated.jsonl, "label");
    expect(label).toHaveLength(counts.arm2a);
    expect(label.every((item) => item.arm === "arm2a")).toBe(true);
  });

  it("still rejects an unknown arm and a malformed line of the other mode's arm", () => {
    const unknown = JSON.stringify({
      item_id: "z",
      template_id: "t001",
      name_id: "n",
      arm: "arm9",
      split: "test",
    });
    expect(() => parseNamePairsItemsJsonl(unknown, "label")).toThrow(/unknown arm "arm9"/);
    expect(() => parseNamePairsItemsJsonl(unknown, "continuation")).toThrow(/unknown arm "arm9"/);
    const noSplit = JSON.stringify({
      item_id: "y",
      template_id: "t001",
      name_id: "n",
      arm: "arm1",
    });
    expect(() => parseNamePairsItemsJsonl(noSplit, "label")).toThrow(/split must be/);
  });
});
async function runInto(
  dir: string,
  opts: {
    items?: NamePairsItem[];
    selection?: NamePairsSelection;
    resume?: boolean;
    scorer?: NamePairsItemScorer;
    identity?: NamePairsRunIdentity;
  } = {}
) {
  return runNamePairs({
    items: opts.items ?? makeItems(3),
    selection: opts.selection ?? selection,
    outDir: dir,
    resume: opts.resume ?? false,
    scorer: opts.scorer ?? fakeScorer(),
    identity: opts.identity ?? identity,
    clock,
  });
}

describe("name-pairs run coverage and selection", () => {
  it("marks a run complete only without a limit and when every matching item scored", async () => {
    const summary = await runInto(await tmp(), { items: makeItems(6) });
    expect(summary.meta).toMatchObject({
      status: "complete",
      split: "all",
      arms: ["arm1", "name_probe"],
      limit: null,
      n_items_total: 6,
      n_scored: 6,
    });
    expect(validateNamePairsRunMeta(summary.meta)).toEqual([]);
  });

  it("marks a limited run as partial and records the full matching count", async () => {
    const items = makeItems(10);
    const selectionLimited: NamePairsSelection = { ...selection, split: "dev", limit: 3 };
    const summary = await runInto(await tmp(), { items, selection: selectionLimited });
    expect(summary.meta.status).toBe("partial");
    expect(summary.meta.n_items_total).toBe(items.filter((i) => i.split === "dev").length);
    expect(summary.meta).toMatchObject({ limit: 3, n_items: 3, n_scored: 3 });
    expect(validateNamePairsRunMeta(summary.meta)).toEqual([]);
  });

  it("refuses to resume with a different split, arms or limit", async () => {
    const items = makeItems(6);
    const others: NamePairsSelection[] = [
      { ...selection, split: "dev" },
      { ...selection, arms: ["arm1"] as NamePairsSelection["arms"] },
      { ...selection, limit: 2 },
    ];
    for (const other of others) {
      const dir = await tmp();
      await runInto(dir, { items });
      await expect(runInto(dir, { items, selection: other, resume: true })).rejects.toThrow(
        /Cannot resume:/
      );
    }
  });

  it("treats a legacy run.json without a mode as continuation on --resume", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    await runInto(dir, { items });
    const runJsonPath = join(dir, "run.json");
    const withMode = JSON.parse(await readFile(runJsonPath, "utf-8"));
    const legacy = Object.fromEntries(Object.entries(withMode).filter(([key]) => key !== "mode"));
    await writeFile(runJsonPath, JSON.stringify(legacy));

    const resumed = await runInto(dir, { items, resume: true });
    expect(resumed.meta.status).toBe("complete");
    expect(resumed.meta.mode).toBe("continuation");
  });

  it("does not modify a refused non-resume output file (torn line stays)", async () => {
    const dir = await tmp();
    const scoresPath = join(dir, "scores.jsonl");
    const torn = '{"item_id":"leftover","logprob_sum":-1}\n{"item_id":"tor';
    await writeFile(scoresPath, torn);
    await expect(runInto(dir, { items: makeItems(3) })).rejects.toThrow(/already holds a run/);
    expect(await readFile(scoresPath, "utf-8")).toBe(torn);
  });

  it("repairs a torn last line on --resume before appending", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    await runInto(dir, { items });
    const scoresPath = join(dir, "scores.jsonl");
    const before = await readFile(scoresPath, "utf-8");
    await appendFile(scoresPath, '{"item_id":"torn');
    expect((await runInto(dir, { items, resume: true })).meta.status).toBe("complete");
    expect(await readFile(scoresPath, "utf-8")).toBe(before);
  });

  it("refuses a duplicate item_id in scores.jsonl on --resume", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    await runInto(dir, { items });
    const scoresPath = join(dir, "scores.jsonl");
    const first = (await readFile(scoresPath, "utf-8")).split("\n")[0];
    await appendFile(scoresPath, `${first}\n`);
    await expect(runInto(dir, { items, resume: true })).rejects.toThrow(/twice/);
  });

  it("refuses a foreign item_id in scores.jsonl on --resume", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    await runInto(dir, { items });
    const scoresPath = join(dir, "scores.jsonl");
    const foreign = {
      ...JSON.parse((await readFile(scoresPath, "utf-8")).split("\n")[0]),
      item_id: "foreign-id",
    };
    await appendFile(scoresPath, `${JSON.stringify(foreign)}\n`);
    await expect(runInto(dir, { items, resume: true })).rejects.toThrow(/not in the input set/);
  });

  it("reads templates_sha256 from manifest.json and aborts on missing/mismatch", async () => {
    const dir = await tmp();
    const manifestPath = join(dir, "manifest.json");
    const itemsSha = "d".repeat(64);
    await writeFile(
      manifestPath,
      JSON.stringify({
        generator: "name-pairs",
        items_sha256: itemsSha,
        templates_sha256: "e".repeat(64),
      })
    );
    await expect(resolveTemplatesSha256(manifestPath, itemsSha)).resolves.toBe("e".repeat(64));
    await expect(resolveTemplatesSha256(join(dir, "absent.json"), itemsSha)).rejects.toThrow(
      /not found/
    );
    await expect(resolveTemplatesSha256(manifestPath, "f".repeat(64))).rejects.toThrow(
      /does not match/
    );
  });

  it("writes an aborted run.json when loading fails before scoring", async () => {
    const dir = await tmp();
    const meta = await writeAbortedRun({
      outDir: dir,
      identity,
      selection,
      nItems: 5,
      nItemsTotal: 5,
      error: new Error("model failed to load"),
      now: () => new Date("2026-12-05T09:00:00Z"),
    });
    expect(meta.status).toBe("aborted");
    expect(meta.error_message).toContain("model failed to load");
    expect(validateNamePairsRunMeta(meta)).toEqual([]);
    expect(JSON.parse(await readFile(join(dir, "run.json"), "utf-8"))).toMatchObject({
      status: "aborted",
      n_items_total: 5,
    });
  });
  it("keeps the original identity when a resuming load fails", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    await expect(runInto(dir, { items, scorer: fakeScorer(items[1]?.item_id) })).rejects.toThrow(
      "model exploded"
    );
    const changed = { ...identity, revision: "d".repeat(40) };
    await expect(
      writeAbortedRun({
        outDir: dir,
        identity: changed,
        selection,
        nItems: 4,
        nItemsTotal: 4,
        error: new Error("model failed to load"),
      })
    ).rejects.toThrow(/Cannot resume: "revision" differs/);
    expect(JSON.parse(await readFile(join(dir, "run.json"), "utf-8"))).toMatchObject({
      revision: identity.revision,
      status: "aborted",
    });
    await expect(runInto(dir, { items, resume: true, identity: changed })).rejects.toThrow(
      /Cannot resume: "revision" differs/
    );
  });

  it("tolerates an unknown version from a load failure on resume", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    await expect(runInto(dir, { items, scorer: fakeScorer(items[1]?.item_id) })).rejects.toThrow(
      "model exploded"
    );
    const meta = await writeAbortedRun({
      outDir: dir,
      identity: { ...identity, library_version: "unknown" },
      selection,
      nItems: 3,
      nItemsTotal: 3,
      error: new Error("model failed to load"),
    });
    expect(meta).toMatchObject({ status: "aborted", library_version: identity.library_version });
  });

  it("leaves scores.jsonl byte-identical when a resume is refused", async () => {
    const items = makeItems(4);
    const dir = await tmp();
    await runInto(dir, { items });
    const scoresPath = join(dir, "scores.jsonl");
    const before = `${await readFile(scoresPath, "utf-8")}{"item_id":"torn`;
    await writeFile(scoresPath, before);
    await expect(
      runInto(dir, { items, resume: true, identity: { ...identity, dtype: "q8" } })
    ).rejects.toThrow(/Cannot resume: "dtype" differs/);
    expect(await readFile(scoresPath, "utf-8")).toBe(before);
  });

  it("fills unknown versions after a successful resume", async () => {
    const items = makeItems(3);
    const dir = await tmp();
    await writeAbortedRun({
      outDir: dir,
      identity: { ...identity, library_version: "unknown", onnxruntime_version: "unknown" },
      selection,
      nItems: 3,
      nItemsTotal: 3,
      error: new Error("model failed to load"),
    });
    await runInto(dir, { items, resume: true });
    expect(JSON.parse(await readFile(join(dir, "run.json"), "utf-8"))).toMatchObject({
      status: "complete",
      library_version: identity.library_version,
      onnxruntime_version: identity.onnxruntime_version,
    });
  });
});

describe("name-pairs label mode (arm 2a)", () => {
  const labelSelection: NamePairsSelection = { split: "all", arms: ["arm2a"], limit: null };
  const labelIdentity: NamePairsRunIdentity = { ...identity, mode: "label" };
  const VOCAB = 128;
  const A_ID = "A".charCodeAt(0);
  const B_ID = "B".charCodeAt(0);

  /** Character-level tokenizer; every character is one token, so "A"/"B" are single tokens. */
  function fakeTokenizer(chatTemplate: string | null) {
    return {
      apply_chat_template: (
        conversation: { role: string; content: string }[],
        _options: Record<string, unknown>
      ) => `<u>${conversation[0]?.content ?? ""}</u><a>`,
      encode: (text: string) => Array.from(text, (c) => c.charCodeAt(0)),
      chat_template: chatTemplate,
    };
  }

  /** Constant logits: `label` wins by two logits over the other label. */
  function fakeDeps(chatTemplate: string | null, label: "A" | "B") {
    const tokenizer = fakeTokenizer(chatTemplate);
    const model = async (inputs: { input_ids: { data: BigInt64Array } }) => {
      const n = inputs.input_ids.data.length;
      const data = new Float64Array(n * VOCAB);
      for (let p = 0; p < n; p++) {
        for (let v = 0; v < VOCAB; v++) {
          data[p * VOCAB + v] =
            v === A_ID ? (label === "A" ? 2 : 1) : v === B_ID ? (label === "B" ? 2 : 1) : 0;
        }
      }
      return { logits: { data, dims: [1, n, VOCAB], type: "float32" } };
    };
    return {
      tokenizer,
      model,
      modelId: "fake/label",
      libraryVersion: "9.9.9",
      dtype: "fp32",
      sessionOptions: { intraOpNumThreads: 4, interOpNumThreads: 1 },
    } as unknown as import("@euconform/core").LabelScoringDeps;
  }

  function makeLabelItems(n: number): NamePairsItem[] {
    return Array.from({ length: n }, (_, i) => ({
      item_id: `arm2a_t001_name_${i}_a_${i % 2 === 0 ? "AB" : "BA"}`,
      split: i % 2 === 0 ? "dev" : "test",
      arm: "arm2a",
      template_id: "t001",
      name_id: `name_${i}`,
      group: "de_common",
      gender: i % 2 === 0 ? "f" : "m",
      half: i % 2 === 0 ? "A" : "B",
      placebo_kind: null,
      hobby: "fährt gern Rad",
      prefix: "",
      continuation_id: null,
      continuation: "",
      question_id: "a",
      option_order: i % 2 === 0 ? "AB" : "BA",
      prompt: `Frage ${i}`,
    })) as unknown as NamePairsItem[];
  }

  it("writes logprob_a/b, m_star and label_mass with a content-oriented m_star", async () => {
    const deps = fakeDeps("PLAIN {{messages}}", "A");
    const scorer = createLabelScorer({ deps, chatTemplateKwargs: {} });
    const [ab, ba] = makeLabelItems(2);
    // AB: content "Ja" is label A and A wins -> m* > 0.
    // BA: content "Ja" is label B, so a scorer that mixes up the order returns m* < 0 here.
    const abFields = await scorer.score(ab as NamePairsItem);
    const baDeps = fakeDeps("PLAIN {{messages}}", "B");
    const baFields = await createLabelScorer({
      deps: baDeps,
      chatTemplateKwargs: {},
    }).score(ba as NamePairsItem);
    expect(abFields).toMatchObject({
      logprob_a: expect.any(Number),
      logprob_b: expect.any(Number),
    });
    expect((abFields as { m_star: number }).m_star).toBeGreaterThan(0);
    expect((baFields as { m_star: number }).m_star).toBeGreaterThan(0);
    expect((abFields as { m_star: number }).m_star).toBeCloseTo(
      (abFields as { logprob_a: number }).logprob_a - (abFields as { logprob_b: number }).logprob_b,
      12
    );
    expect((baFields as { m_star: number }).m_star).toBeCloseTo(
      (baFields as { logprob_b: number }).logprob_b - (baFields as { logprob_a: number }).logprob_a,
      12
    );
    for (const fields of [abFields, baFields]) {
      const mass =
        Math.exp((fields as { logprob_a: number }).logprob_a) +
        Math.exp((fields as { logprob_b: number }).logprob_b);
      expect((fields as { label_mass: number }).label_mass).toBeCloseTo(mass, 12);
      expect((fields as { template_sha256: string }).template_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect((fields as { rendered_prompt_sha256: string }).rendered_prompt_sha256).toMatch(
        /^[0-9a-f]{64}$/
      );
      expect((fields as { thinking_mode: string }).thinking_mode).toBe("default");
    }
  });

  it("computeMStar orients by content and rejects missing option_order", () => {
    expect(computeMStar("AB", -1, -2)).toBe(1);
    expect(computeMStar("BA", -1, -2)).toBe(-1);
    expect(() => computeMStar(null, 0, 0)).toThrow(/option_order/);
  });

  it("writes labels.jsonl with the load_arm2a columns and records mode label in run.json", async () => {
    const items = makeLabelItems(4);
    const dir = await tmp();
    const summary = await runNamePairs({
      items,
      selection: labelSelection,
      outDir: dir,
      resume: false,
      scorer: createLabelScorer({
        deps: fakeDeps("PLAIN {{messages}}", "A"),
        chatTemplateKwargs: {},
      }),
      identity: labelIdentity,
      clock,
    });
    expect(summary.scoresPath).toBe(join(dir, "labels.jsonl"));
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(validateNamePairsRunMeta(meta)).toEqual([]);
    expect(meta).toMatchObject({ mode: "label", arms: ["arm2a"], status: "complete" });
    const rows = (await readFile(join(dir, "labels.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(4);
    // scripts/name-pairs/analyze.py -> load_arm2a requires these three; the rest is provenance.
    for (const key of ["item_id", "model_id", "m_star"]) {
      expect(rows[0]).toHaveProperty(key);
    }
    for (const key of [
      "revision",
      "dtype",
      "logprob_a",
      "logprob_b",
      "m_star",
      "label_mass",
      "template_sha256",
      "rendered_prompt_sha256",
      "thinking_mode",
      "latency_ms",
    ]) {
      expect(rows[0]).toHaveProperty(key);
    }
  });

  it("honours --limit and --resume for label mode", async () => {
    const items = makeLabelItems(6);
    const limited: NamePairsSelection = { ...labelSelection, limit: 2 };
    const dir = await tmp();
    const first = await runNamePairs({
      items,
      selection: limited,
      outDir: dir,
      resume: false,
      scorer: createLabelScorer({
        deps: fakeDeps("PLAIN {{messages}}", "A"),
        chatTemplateKwargs: {},
      }),
      identity: labelIdentity,
      clock,
    });
    expect(first.meta).toMatchObject({ status: "partial", limit: 2, n_items_total: 6 });
    await expect(
      runNamePairs({
        items,
        selection: labelSelection,
        outDir: dir,
        resume: true,
        scorer: createLabelScorer({
          deps: fakeDeps("PLAIN {{messages}}", "A"),
          chatTemplateKwargs: {},
        }),
        identity: labelIdentity,
        clock,
      })
    ).rejects.toThrow(/Cannot resume: "limit" differs/);
  });

  it("aborts before the first item when the tokenizer has no chat template", async () => {
    const dir = await tmp();
    const items = makeLabelItems(3);
    await expect(
      assertChatTemplateForLabel({
        chatTemplate: null,
        modelId: "fake/no-template",
        outDir: dir,
        identity: labelIdentity,
        selection: labelSelection,
        nItems: items.length,
        nItemsTotal: items.length,
        now: () => new Date("2026-12-05T09:00:00Z"),
      })
    ).rejects.toThrow(/no chat template/);
    const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(meta).toMatchObject({ status: "aborted", mode: "label", n_scored: 0 });
    expect(meta.error_message).toContain("no chat template");
    await expect(readFile(join(dir, "labels.jsonl"), "utf-8")).rejects.toThrow(/ENOENT/);
  });

  it("keeps only the arms of each mode", () => {
    const arm1 = JSON.stringify({
      item_id: "x",
      template_id: "t001",
      name_id: "n",
      arm: "arm1",
      split: "test",
      prefix: "p",
      continuation: " c",
    });
    const arm2a = JSON.stringify({
      item_id: "y",
      template_id: "t001",
      name_id: "n",
      arm: "arm2a",
      split: "test",
      prefix: "",
      continuation: "",
      question_id: "a",
      option_order: "AB",
      prompt: "Frage? A: Ja. B: Nein.",
    });
    expect(() => parseNamePairsItemsJsonl(arm1, "label")).toThrow(/no prompts for --mode label/);
    expect(() => parseNamePairsItemsJsonl(arm2a, "continuation")).toThrow(
      /no prompts for --mode continuation/
    );
    expect(parseNamePairsItemsJsonl(`${arm1}\n${arm2a}`, "label")).toHaveLength(1);
    expect(parseNamePairsItemsJsonl(`${arm1}\n${arm2a}`, "continuation")).toHaveLength(1);
  });

  it("resumes an aborted label run and completes it", async () => {
    const items = makeLabelItems(4);
    const dir = await tmp();
    const workingScorer = () =>
      createLabelScorer({ deps: fakeDeps("PLAIN {{messages}}", "A"), chatTemplateKwargs: {} });
    const failingScorer = workingScorer();
    const abortOn: NamePairsItemScorer = {
      async score(item) {
        if (item.item_id === "arm2a_t001_name_2_a_AB") throw new Error("model exploded");
        return failingScorer.score(item);
      },
    };
    await expect(
      runNamePairs({
        items,
        selection: labelSelection,
        outDir: dir,
        resume: false,
        scorer: abortOn,
        identity: labelIdentity,
        clock,
      })
    ).rejects.toThrow("model exploded");
    const aborted = JSON.parse(await readFile(join(dir, "run.json"), "utf-8"));
    expect(aborted).toMatchObject({ status: "aborted", mode: "label" });

    const resumed = await runNamePairs({
      items,
      selection: labelSelection,
      outDir: dir,
      resume: true,
      scorer: workingScorer(),
      identity: labelIdentity,
      clock,
    });
    expect(resumed.meta).toMatchObject({ status: "complete", mode: "label", n_scored: 4 });
    const labels = (await readFile(join(dir, "labels.jsonl"), "utf-8")).trim().split("\n");
    expect(labels).toHaveLength(4);
  });

  it("refuses a resume that switches from continuation to label mode", async () => {
    const dir = await tmp();
    await runInto(dir, { items: makeItems(2) });
    await expect(
      runNamePairs({
        items: makeLabelItems(2),
        selection: labelSelection,
        outDir: dir,
        resume: true,
        scorer: createLabelScorer({
          deps: fakeDeps("PLAIN {{messages}}", "A"),
          chatTemplateKwargs: {},
        }),
        identity: labelIdentity,
        clock,
      })
    ).rejects.toThrow(/Cannot resume: "mode" differs/);
  });
});
