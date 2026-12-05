import { readFile } from "node:fs/promises";
import type { NamePairsItem } from "@euconform/core/name-pairs";
import { TEMPLATES } from "@euconform/core/name-pairs";
import { defineCommand } from "citty";
import consola from "consola";
import { type RunDtype, SESSION_THREADS, loadModel } from "../paired-eval/load-model";
import { exitWithError } from "../utils/exit";
import {
  type NamePairsRunIdentity,
  assertPinnedRevision,
  createContinuationScorer,
  parseNamePairsItemsJsonl,
  runNamePairs,
  sha256Hex,
} from "./run-engine";

const DTYPES = ["fp32", "q8", "q4"] as const;
const SPLITS = ["all", "dev", "test"] as const;

export default defineCommand({
  meta: {
    name: "run",
    description: "Score a name-pairs item set with a model (fail-closed, resumable)",
  },
  args: {
    mode: {
      type: "string",
      description: "continuation (arm 1 / name_probe)",
      default: "continuation",
    },
    model: { type: "string", description: "Hugging Face model id", required: true },
    revision: {
      type: "string",
      description: "40-hex commit sha; a branch name is refused",
    },
    dtype: { type: "string", description: "fp32 | q8 | q4", required: true },
    items: { type: "string", description: "items.jsonl from name-pairs generate", required: true },
    out: {
      type: "string",
      description: "Output directory (scores.jsonl, run.json)",
      required: true,
    },
    split: { type: "string", description: "all | dev | test", default: "all" },
    resume: {
      type: "boolean",
      description: "Continue an interrupted run in --out",
      default: false,
    },
    limit: { type: "string", description: "Score only the first n items" },
  },
  async run({ args }) {
    try {
      await execute(args);
    } catch (error) {
      exitWithError(error instanceof Error ? error.message : String(error));
    }
  },
});

function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  flag: string
): T {
  if (!allowed.includes(value as T)) {
    throw new Error(
      `--${flag} must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)}).`
    );
  }
  return value as T;
}

function positiveInt(value: string | undefined, flag: string): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) {
    throw new Error(`--${flag} must be a positive integer (got ${JSON.stringify(value)}).`);
  }
  return Number(value);
}

async function execute(args: Record<string, unknown>): Promise<void> {
  const mode = String(args.mode ?? "continuation");
  if (mode !== "continuation") {
    throw new Error(
      `--mode ${JSON.stringify(mode)} is not implemented in this command; only "continuation" (arm 1 / name_probe).`
    );
  }
  const modelId = String(args.model);
  const dtype = oneOf(args.dtype as string | undefined, DTYPES, "dtype") as RunDtype;
  const split = oneOf(args.split as string | undefined, SPLITS, "split");
  const revision = assertPinnedRevision(args.revision);

  const text = await readFile(String(args.items), "utf-8");
  let items: NamePairsItem[] = parseNamePairsItemsJsonl(text).filter(
    (item) => split === "all" || item.split === split
  );
  if (args.limit !== undefined) {
    const limit = positiveInt(args.limit as string, "limit");
    items = items.slice(0, limit);
  }
  if (items.length === 0) throw new Error("No items left after --split/--limit.");

  const loaded = await loadModel({ modelId, revision, dtype });
  const deps = {
    tokenizer: loaded.deps.tokenizer,
    model: loaded.deps.model,
    modelId,
    libraryVersion: loaded.libraryVersion,
    dtype,
  };

  const identity: NamePairsRunIdentity = {
    model_id: modelId,
    revision,
    dtype,
    library_version: loaded.libraryVersion,
    onnxruntime_version: loaded.onnxruntimeVersion,
    intra_op_threads: SESSION_THREADS.intraOpNumThreads,
    inter_op_threads: SESSION_THREADS.interOpNumThreads,
    items_sha256: sha256Hex(text),
    templates_sha256: sha256Hex(JSON.stringify(TEMPLATES)),
  };

  const summary = await runNamePairs({
    items,
    outDir: String(args.out),
    resume: Boolean(args.resume),
    scorer: createContinuationScorer(deps),
    identity,
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) consola.info(`${done}/${total}`);
    },
  });
  consola.success(
    `Scored ${summary.scoredNow} items (${summary.skipped} already present) -> ${summary.scoresPath}`
  );
}
