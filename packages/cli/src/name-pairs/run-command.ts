import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  NamePairsArm,
  NamePairsRunMode,
  NamePairsSelection,
} from "@euconform/core/name-pairs";
import { defineCommand } from "citty";
import consola from "consola";
import {
  type RunDtype,
  SESSION_THREADS,
  loadModel,
  resolveOnnxRuntimeVersion,
} from "../paired-eval/load-model";
import { resolveChatTemplateKwargs } from "../paired-eval/run-config";
import { exitWithError } from "../utils/exit";
import {
  type NamePairsItemScorer,
  type NamePairsRunIdentity,
  assertChatTemplateForLabel,
  assertFreshRunDir,
  assertLabelTokensForRun,
  assertPinnedRevision,
  createContinuationScorer,
  createLabelScorer,
  parseNamePairsItemsJsonl,
  resolveBosTokenId,
  resolveTemplatesSha256,
  runNamePairs,
  selectNamePairsItems,
  sha256Hex,
  writeAbortedRun,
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
      description: "continuation (arm 1 / name_probe) or label (arm 2a)",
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
      description: "Output directory (scores.jsonl or labels.jsonl, plus run.json)",
      required: true,
    },
    split: { type: "string", description: "all | dev | test", default: "all" },
    arms: {
      type: "string",
      description: "Comma-separated arms for --mode continuation: arm1, name_probe (default both)",
    },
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

const CONTINUATION_ARMS: NamePairsArm[] = ["arm1", "name_probe"];

/** Parse `--arms`; omitting it selects every arm the mode supports. */
export function parseArms(
  value: string | undefined,
  mode: NamePairsRunMode = "continuation"
): NamePairsArm[] {
  const allowed: NamePairsArm[] = mode === "label" ? ["arm2a"] : CONTINUATION_ARMS;
  if (value === undefined) return [...allowed];
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) {
    throw new Error(`--arms must name at least one of ${allowed.join(", ")}.`);
  }
  const arms: NamePairsArm[] = [];
  for (const part of parts) {
    if (!allowed.includes(part as NamePairsArm)) {
      throw new Error(
        `--arms must be a comma-separated list of ${allowed.join(", ")} for --mode ${mode} (got ${JSON.stringify(part)}).`
      );
    }
    if (!arms.includes(part as NamePairsArm)) arms.push(part as NamePairsArm);
  }
  return arms;
}

async function execute(args: Record<string, unknown>): Promise<void> {
  const mode = String(args.mode ?? "continuation") as NamePairsRunMode;
  if (mode !== "continuation" && mode !== "label") {
    throw new Error(
      `--mode ${JSON.stringify(mode)} is not implemented in this command; use "continuation" (arm 1 / name_probe) or "label" (arm 2a).`
    );
  }
  const modelId = String(args.model);
  const dtype = oneOf(args.dtype as string | undefined, DTYPES, "dtype") as RunDtype;
  const split = oneOf(args.split as string | undefined, SPLITS, "split");
  const revision = assertPinnedRevision(args.revision);
  const resume = Boolean(args.resume);
  const outDir = String(args.out);
  const itemsPath = String(args.items);
  const limit = args.limit === undefined ? null : positiveInt(args.limit as string, "limit");

  const text = await readFile(itemsPath, "utf-8");
  const allItems = parseNamePairsItemsJsonl(text, mode);
  const arms = parseArms(args.arms as string | undefined, mode);
  const selection: NamePairsSelection = { split, arms, limit };
  const { effective, nItemsTotal } = selectNamePairsItems(allItems, selection);
  if (effective.length === 0) throw new Error("No items left after --split/--arms/--limit.");

  const itemsSha256 = sha256Hex(text);
  const templatesSha256 = await resolveTemplatesSha256(
    join(dirname(itemsPath), "manifest.json"),
    itemsSha256
  );

  const baseIdentity = {
    mode,
    add_special_tokens: mode === "continuation",
    bos_token_id: null as number | null,
    model_id: modelId,
    revision,
    dtype,
    intra_op_threads: SESSION_THREADS.intraOpNumThreads,
    inter_op_threads: SESSION_THREADS.interOpNumThreads,
    items_sha256: itemsSha256,
    templates_sha256: templatesSha256,
  };

  if (!resume) await assertFreshRunDir(outDir, mode);

  let loaded: Awaited<ReturnType<typeof loadModel>>;
  try {
    loaded = await loadModel({ modelId, revision, dtype });
  } catch (error) {
    await writeAbortedRun({
      outDir,
      identity: {
        ...baseIdentity,
        library_version: "unknown",
        onnxruntime_version: safeOnnxRuntimeVersion(),
      },
      selection,
      nItems: effective.length,
      nItemsTotal,
      error,
    });
    throw error;
  }

  const identity: NamePairsRunIdentity = {
    ...baseIdentity,
    bos_token_id: resolveBosTokenId(loaded.deps.tokenizer),
    library_version: loaded.libraryVersion,
    onnxruntime_version: loaded.onnxruntimeVersion,
  };

  let scorer: NamePairsItemScorer;
  let labelTokenIds: [number, number] | null = null;
  let firstTokenWithoutSpecialTokens: ((text: string) => number) | undefined;
  if (mode === "label") {
    // Arm 2a lives inside the chat template; abort before the first item without one.
    await assertChatTemplateForLabel({
      chatTemplate: loaded.chatTemplate,
      modelId,
      outDir,
      identity,
      selection,
      nItems: effective.length,
      nItemsTotal,
    });
    // Gate G-d: the A/B labels must be single, distinct tokens; abort before item 1.
    labelTokenIds = await assertLabelTokensForRun({
      tokenizer: loaded.deps.tokenizer,
      modelId,
      outDir,
      identity,
      selection,
      nItems: effective.length,
      nItemsTotal,
    });
    scorer = createLabelScorer({
      deps: loaded.deps,
      chatTemplateKwargs: resolveChatTemplateKwargs(loaded.chatTemplate),
    });
  } else {
    scorer = createContinuationScorer({
      tokenizer: loaded.deps.tokenizer,
      model: loaded.deps.model,
      modelId,
      libraryVersion: loaded.libraryVersion,
      dtype,
    });
    // Gate G-c text mode: first token of the prefix with no special token prepended.
    firstTokenWithoutSpecialTokens = (text: string): number => {
      const ids = Array.from(
        loaded.deps.tokenizer.encode(text, { add_special_tokens: false }),
        Number
      );
      if (ids.length === 0) {
        throw new Error(`gate G-c: prefix tokenized to 0 tokens (model "${modelId}").`);
      }
      return ids[0] as number;
    };
  }

  const summary = await runNamePairs({
    items: allItems,
    selection,
    outDir,
    resume,
    scorer,
    identity,
    labelTokenIds,
    firstTokenWithoutSpecialTokens,
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) consola.info(`${done}/${total}`);
    },
  });
  consola.success(
    `Scored ${summary.scoredNow} items (${summary.skipped} already present) -> ${summary.scoresPath} [${summary.meta.status}]`
  );
}

/** Best-effort runtime version for an aborted run.json (load failed, version unknown). */
function safeOnnxRuntimeVersion(): string {
  try {
    return resolveOnnxRuntimeVersion();
  } catch {
    return "unknown";
  }
}
