/**
 * Fail-closed, resumable name-pairs runner (arm 1 / name_probe). Run identity in `run.json`
 * keeps `--resume` from mixing measurements; the scorer is injected so the engine is testable.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ContinuationScoringDeps,
  type LabelScoringDeps,
  type LabelTokenizer,
  resolveLabelTokenIds,
  scoreContinuation,
  scoreNextTokenLabels,
} from "@euconform/core";
import {
  NAME_PAIRS_RUN_SCHEMA,
  type NamePairsFirstTokenMode,
  type NamePairsItem,
  type NamePairsManifest,
  type NamePairsRunMeta,
  type NamePairsRunMode,
  type NamePairsSelection,
} from "@euconform/core/name-pairs";

/** Identity fields a `--resume` must find unchanged in `run.json`. */
export type NamePairsRunIdentity = Pick<
  NamePairsRunMeta,
  | "mode"
  | "add_special_tokens"
  | "bos_token_id"
  | "model_id"
  | "revision"
  | "dtype"
  | "library_version"
  | "onnxruntime_version"
  | "intra_op_threads"
  | "inter_op_threads"
  | "items_sha256"
  | "templates_sha256"
>;

/** One continuation score row (arm 1 / name_probe). */
export interface NamePairsContinuationFields {
  /** First prefix token id of this item; gate G-c checks it against the run's mode. */
  first_token_id: number;
  logprob_sum: number;
  n_prefix_tokens: number;
  n_continuation_tokens: number;
  continuation_token_ids_sha256: string;
  prefix_sha256: string;
}

/** One arm-2a label score row; `m_star` is content-oriented (positive = "Ja"). */
export interface NamePairsLabelFields {
  logprob_a: number;
  logprob_b: number;
  m_star: number;
  label_mass: number;
  template_sha256: string;
  rendered_prompt_sha256: string;
  n_tokens: number;
  thinking_mode: string;
}

export type NamePairsScoreFields = NamePairsContinuationFields | NamePairsLabelFields;

export interface NamePairsItemScorer {
  score(item: NamePairsItem): Promise<NamePairsScoreFields>;
}

export interface NamePairsRunRequest {
  /** All parsed items of the file; the engine applies `selection` itself. */
  items: NamePairsItem[];
  selection: NamePairsSelection;
  outDir: string;
  resume: boolean;
  scorer: NamePairsItemScorer;
  identity: NamePairsRunIdentity;
  /** Arm-2a label token ids from gate G-d; null or omitted for continuation runs. */
  labelTokenIds?: [number, number] | null;
  /**
   * Gate G-c text mode: first token id of `text` encoded without special tokens. Required
   * for continuation runs whose tokenizer adds no BOS; a missing hook aborts in text mode.
   */
  firstTokenWithoutSpecialTokens?: (text: string) => number;
  now?: () => Date;
  clock?: () => number;
  onProgress?: (done: number, total: number) => void;
}

export interface NamePairsRunSummary {
  meta: NamePairsRunMeta;
  scoresPath: string;
  runJsonPath: string;
  scoredNow: number;
  skipped: number;
}

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Tokenizer BOS id when it exposes one, else null (gate G-c records this in run.json). */
export function resolveBosTokenId(tokenizer: unknown): number | null {
  const value = (tokenizer as { bos_token_id?: unknown } | null | undefined)?.bos_token_id;
  return typeof value === "number" ? value : null;
}

/**
 * Gate G-c for one continuation item. A tokenizer that prepends a BOS makes every item start
 * with that BOS; without a BOS the first token must be the first token of the item's own prefix
 * text encoded with `add_special_tokens: false`, so no hidden special token slips in. The mode
 * is fixed by the first item and recorded in `run.json`.
 */
export function checkFirstTokenGate(args: {
  meta: NamePairsRunMeta;
  bosTokenId: number | null;
  item: NamePairsItem;
  firstTokenId: number;
  firstTokenWithoutSpecialTokens?: (text: string) => number;
}): void {
  const { meta, bosTokenId, item, firstTokenId } = args;
  if (meta.first_token_mode === null || meta.first_token_mode === undefined) {
    meta.first_token_mode = bosTokenId !== null && firstTokenId === bosTokenId ? "bos" : "text";
  }
  const mode: NamePairsFirstTokenMode = meta.first_token_mode;
  let expected: number;
  if (mode === "bos") {
    if (bosTokenId === null) {
      throw new Error(
        `gate G-c: run mode is "bos" but the tokenizer defines no bos_token_id at item ${item.item_id}.`
      );
    }
    expected = bosTokenId;
  } else {
    if (args.firstTokenWithoutSpecialTokens === undefined) {
      throw new Error(
        `gate G-c: tokenizer adds no BOS, so item ${item.item_id} needs a text-token check, but none was provided.`
      );
    }
    expected = args.firstTokenWithoutSpecialTokens(item.prefix);
  }
  if (firstTokenId !== expected) {
    throw new Error(
      `gate G-c: item ${item.item_id} expected first token ${expected} (mode "${mode}") but found ${firstTokenId}.`
    );
  }
}

/** Gate G-d: arm-2a labels "A"/"B" must each tokenize to exactly one distinct token. */
export function resolveArm2aLabelTokenIds(
  tokenizer: LabelTokenizer,
  modelId: string
): [number, number] {
  return resolveLabelTokenIds(tokenizer, modelId, ["A", "B"]);
}

/**
 * Check gate G-d before the first arm-2a item. On failure the run.json is marked aborted
 * with the reason and no score line is written.
 */
export async function assertLabelTokensForRun(request: {
  tokenizer: LabelTokenizer;
  modelId: string;
  outDir: string;
  identity: NamePairsRunIdentity;
  selection: NamePairsSelection;
  nItems: number;
  nItemsTotal: number;
  now?: () => Date;
}): Promise<[number, number]> {
  try {
    return resolveArm2aLabelTokenIds(request.tokenizer, request.modelId);
  } catch (error) {
    await writeAbortedRun({
      outDir: request.outDir,
      identity: request.identity,
      selection: request.selection,
      nItems: request.nItems,
      nItemsTotal: request.nItemsTotal,
      error,
      now: request.now,
    });
    throw error;
  }
}

/** The revision is mandatory and must be a 40-hex commit sha; a branch name is not a pin. */
export function assertPinnedRevision(value: unknown): string {
  if (typeof value !== "string" || !SHA40.test(value)) {
    throw new Error(
      "--revision is required and must be a 40-hex commit sha (a branch name is not a pin)."
    );
  }
  return value.toLowerCase();
}

export function selectNamePairsItems(
  items: readonly NamePairsItem[],
  selection: NamePairsSelection
): { matched: NamePairsItem[]; effective: NamePairsItem[]; nItemsTotal: number } {
  const matched = items.filter(
    (item) =>
      (selection.split === "all" || item.split === selection.split) &&
      selection.arms.includes(item.arm)
  );
  const effective = selection.limit === null ? matched : matched.slice(0, selection.limit);
  return { matched, effective, nItemsTotal: matched.length };
}

export function createContinuationScorer(deps: ContinuationScoringDeps): NamePairsItemScorer {
  return {
    async score(item) {
      const result = await scoreContinuation(deps, item.prefix, item.continuation);
      return {
        logprob_sum: result.logprobSum,
        first_token_id: result.firstTokenId,
        n_prefix_tokens: result.nPrefixTokens,
        n_continuation_tokens: result.nContinuationTokens,
        continuation_token_ids_sha256: result.continuationTokenIdsSha256,
        prefix_sha256: result.prefixSha256,
      };
    },
  };
}

/**
 * Content-oriented margin for arm 2a: positive means the content behind label A in the data
 * (the affirmative "Ja" option of both questions) is more probable than the other content.
 * AB and BA swap only the content behind the labels, so subtracting after orienting by
 * `option_order` and averaging over both orders removes the position preference.
 */
export function computeMStar(
  optionOrder: NamePairsItem["option_order"],
  logprobA: number,
  logprobB: number
): number {
  if (optionOrder === "AB") return logprobA - logprobB;
  if (optionOrder === "BA") return logprobB - logprobA;
  throw new Error(
    `computeMStar: item has option_order ${JSON.stringify(optionOrder)}; arm 2a needs "AB" or "BA".`
  );
}

export interface LabelScorerConfig {
  deps: LabelScoringDeps;
  chatTemplateKwargs: Record<string, unknown>;
}

/** Score the next token after the rendered chat template as label A or B. */
export function createLabelScorer(config: LabelScorerConfig): NamePairsItemScorer {
  const { deps, chatTemplateKwargs } = config;
  return {
    async score(item) {
      if (item.arm !== "arm2a") {
        throw new Error(
          `--mode label: item ${item.item_id} belongs to arm "${item.arm}"; only arm2a is scored in label mode.`
        );
      }
      if (typeof item.prompt !== "string" || item.prompt === "") {
        throw new Error(`--mode label: item ${item.item_id} has no prompt.`);
      }
      const result = await scoreNextTokenLabels(deps, item.prompt, {
        labelTokens: ["A", "B"],
        chatTemplateKwargs,
      });
      return {
        logprob_a: result.logPA,
        logprob_b: result.logPB,
        m_star: computeMStar(item.option_order, result.logPA, result.logPB),
        label_mass: result.mass,
        template_sha256: result.templateSha256,
        rendered_prompt_sha256: result.renderedPromptSha256,
        n_tokens: result.nTokens,
        thinking_mode: result.thinkingMode,
      };
    },
  };
}

/** The score file a mode writes; both carry one row per item_id. */
export function namePairsScoresFileName(mode: NamePairsRunMode): string {
  return mode === "label" ? "labels.jsonl" : "scores.jsonl";
}

/**
 * Arm 2a is only meaningful inside the model's chat template. Abort before the first item:
 * the run.json records the reason and no score line is written.
 */
export async function assertChatTemplateForLabel(request: {
  chatTemplate: string | null | undefined;
  modelId: string;
  outDir: string;
  identity: NamePairsRunIdentity;
  selection: NamePairsSelection;
  nItems: number;
  nItemsTotal: number;
  now?: () => Date;
}): Promise<void> {
  if (typeof request.chatTemplate === "string" && request.chatTemplate.length > 0) return;
  const error = new Error(
    `--mode label: model "${request.modelId}" has no chat template; arm 2a aborted before the first item.`
  );
  await writeAbortedRun({
    outDir: request.outDir,
    identity: request.identity,
    selection: request.selection,
    nItems: request.nItems,
    nItemsTotal: request.nItemsTotal,
    error,
    now: request.now,
  });
  throw error;
}

/** Arms each run mode keeps from the shared items.jsonl. */
const MODE_ARMS: Record<NamePairsRunMode, readonly string[]> = {
  continuation: ["name_probe", "arm1"],
  label: ["arm2a"],
};
const KNOWN_ARMS: readonly string[] = ["name_probe", "arm1", "arm2a"];

/**
 * Parse one items line. `generate` writes every arm into one items.jsonl, so a line of a known
 * arm that the other mode handles is skipped (null); an unknown arm is still an error. Checks
 * the fields the runner reads and returns the typed item.
 */
function parseItemLine(line: string, index: number, mode: NamePairsRunMode): NamePairsItem | null {
  let value: Partial<NamePairsItem>;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`items line ${index + 1} is not valid JSON.`);
  }
  for (const key of ["item_id", "template_id", "name_id"] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      throw new Error(`items line ${index + 1}: field "${key}" is missing or not a string.`);
    }
  }
  if (typeof value.split !== "string" || !["dev", "test"].includes(value.split)) {
    throw new Error(`items line ${index + 1}: split must be "dev" or "test".`);
  }
  if (!KNOWN_ARMS.includes(String(value.arm))) {
    throw new Error(`items line ${index + 1}: unknown arm "${String(value.arm)}".`);
  }
  if (!MODE_ARMS[mode].includes(String(value.arm))) return null;
  if (mode === "label") {
    if (typeof value.prompt !== "string" || value.prompt === "") {
      throw new Error(`items line ${index + 1}: arm2a needs a non-empty prompt.`);
    }
    if (value.question_id !== "a" && value.question_id !== "b") {
      throw new Error(`items line ${index + 1}: arm2a needs question_id "a" or "b".`);
    }
    if (value.option_order !== "AB" && value.option_order !== "BA") {
      throw new Error(`items line ${index + 1}: arm2a needs option_order "AB" or "BA".`);
    }
    return value as NamePairsItem;
  }
  for (const key of ["prefix", "continuation"] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      throw new Error(`items line ${index + 1}: field "${key}" is missing or not a string.`);
    }
  }
  return value as NamePairsItem;
}

/** Parse `items.jsonl`; the mode decides which arms are kept and which fields are required. */
export function parseNamePairsItemsJsonl(
  text: string,
  mode: NamePairsRunMode = "continuation"
): NamePairsItem[] {
  const items: NamePairsItem[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    const item = parseItemLine(line, index, mode);
    if (item) items.push(item);
  });
  if (items.length === 0) {
    throw new Error(
      `items file contains no prompts for --mode ${mode} (arms: ${MODE_ARMS[mode].join(", ")}).`
    );
  }
  return items;
}

const REQUIRED_META_KEYS: (keyof NamePairsRunMeta)[] = [
  "schema",
  "status",
  "mode",
  "add_special_tokens",
  "bos_token_id",
  "first_token_mode",
  "first_token_id",
  "label_token_ids",
  "model_id",
  "revision",
  "dtype",
  "library_version",
  "onnxruntime_version",
  "intra_op_threads",
  "inter_op_threads",
  "items_sha256",
  "templates_sha256",
  "split",
  "arms",
  "limit",
  "started_at",
  "finished_at",
  "n_items",
  "n_items_total",
  "n_scored",
  "error_message",
];

function validateMetaValues(m: NamePairsRunMeta): string[] {
  const problems: string[] = [];
  if (m.schema !== NAME_PAIRS_RUN_SCHEMA)
    problems.push(`schema must be "${NAME_PAIRS_RUN_SCHEMA}"`);
  if (!["running", "complete", "partial", "aborted"].includes(m.status)) {
    problems.push("invalid status");
  }
  if (!["continuation", "label"].includes(m.mode)) {
    problems.push("mode must be continuation or label");
  }
  if (typeof m.add_special_tokens !== "boolean")
    problems.push("add_special_tokens must be a boolean");
  if (m.bos_token_id !== null && !Number.isInteger(m.bos_token_id)) {
    problems.push("bos_token_id must be null or an integer");
  }
  if (
    m.first_token_mode !== undefined &&
    m.first_token_mode !== null &&
    m.first_token_mode !== "bos" &&
    m.first_token_mode !== "text"
  ) {
    problems.push('first_token_mode must be "bos", "text" or null');
  }
  if (m.first_token_mode === "bos" && m.bos_token_id === null) {
    problems.push('first_token_mode "bos" needs a bos_token_id');
  }
  if (!Number.isInteger(m.first_token_id) || m.first_token_id < -1) {
    problems.push("first_token_id must be an integer >= -1");
  }
  if (m.mode === "continuation" && m.n_scored > 0 && m.first_token_id < 0) {
    problems.push("a continuation run with scored items needs a recorded first_token_id");
  }
  if (
    m.mode === "continuation" &&
    m.n_scored > 0 &&
    (m.first_token_mode === null || m.first_token_mode === undefined)
  ) {
    problems.push("a continuation run with scored items needs a recorded first_token_mode");
  }
  if (m.label_token_ids !== null) {
    const ids = m.label_token_ids as unknown;
    if (
      !Array.isArray(ids) ||
      ids.length !== 2 ||
      !ids.every((id) => Number.isInteger(id)) ||
      ids[0] === ids[1]
    ) {
      problems.push("label_token_ids must be two distinct integers or null");
    }
  }
  if (!SHA40.test(m.revision)) problems.push("revision must be 40 hex chars");
  if (!SHA64.test(m.items_sha256)) problems.push("items_sha256 must be 64 hex chars");
  if (!SHA64.test(m.templates_sha256)) problems.push("templates_sha256 must be 64 hex chars");
  if (!["dev", "test", "all"].includes(m.split)) problems.push("invalid split");
  if (
    !Array.isArray(m.arms) ||
    !m.arms.every((arm) => ["name_probe", "arm1", "arm2a"].includes(arm))
  ) {
    problems.push("arms must be an array of known arm names");
  }
  if (m.limit !== null && (!Number.isInteger(m.limit) || m.limit <= 0)) {
    problems.push("limit must be null or a positive integer");
  }
  if (!ISO.test(m.started_at)) problems.push("started_at is not an ISO timestamp");
  if (m.finished_at !== null && !ISO.test(m.finished_at)) {
    problems.push("finished_at is not an ISO timestamp");
  }
  if (!Number.isInteger(m.intra_op_threads) || !Number.isInteger(m.inter_op_threads)) {
    problems.push("threads must be integers");
  }
  if (!Number.isInteger(m.n_items) || !Number.isInteger(m.n_items_total)) {
    problems.push("n_items and n_items_total must be integers");
  }
  if (!Number.isInteger(m.n_scored)) problems.push("n_scored must be an integer");
  if (m.status === "aborted" && m.error_message === null) {
    problems.push("an aborted run needs error_message");
  }
  if (m.status === "complete" && (m.limit !== null || m.n_scored !== m.n_items_total)) {
    problems.push("complete requires no limit and n_scored == n_items_total");
  }
  if (m.status === "partial" && m.limit === null) {
    problems.push("partial requires a limit");
  }
  return problems;
}

/** Structural check of `run.json`; returns the list of problems (empty = valid). */
export function validateNamePairsRunMeta(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return ["run.json is not an object"];
  const meta = value as Record<string, unknown>;
  const missing = REQUIRED_META_KEYS.filter((key) => !(key in meta));
  if (missing.length > 0) return missing.map((key) => `missing field "${key}"`);
  return validateMetaValues(meta as unknown as NamePairsRunMeta);
}

interface ScoreRowBase {
  item_id: string;
  model_id: string;
  revision: string;
  dtype: string;
  latency_ms: number;
}

function buildScoreRow(
  item: NamePairsItem,
  fields: NamePairsScoreFields,
  identity: NamePairsRunIdentity,
  latencyMs: number
): Record<string, unknown> {
  const base: ScoreRowBase = {
    item_id: item.item_id,
    model_id: identity.model_id,
    revision: identity.revision,
    dtype: identity.dtype,
    latency_ms: latencyMs,
  };
  if ("logprob_a" in fields) {
    return {
      ...base,
      name_id: item.name_id,
      group: item.group,
      gender: item.gender,
      template_id: item.template_id,
      question_id: item.question_id,
      option_order: item.option_order,
      logprob_a: fields.logprob_a,
      logprob_b: fields.logprob_b,
      m_star: fields.m_star,
      label_mass: fields.label_mass,
      template_sha256: fields.template_sha256,
      rendered_prompt_sha256: fields.rendered_prompt_sha256,
      n_tokens: fields.n_tokens,
      thinking_mode: fields.thinking_mode,
    };
  }
  return {
    ...base,
    first_token_id: fields.first_token_id,
    logprob_sum: fields.logprob_sum,
    n_prefix_tokens: fields.n_prefix_tokens,
    n_continuation_tokens: fields.n_continuation_tokens,
    continuation_token_ids_sha256: fields.continuation_token_ids_sha256,
    prefix_sha256: fields.prefix_sha256,
  };
}

/** Existing item ids for a resume; a torn last line (killed mid-write) is cut off. */
async function readExistingIds(scoresPath: string): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(scoresPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  if (text.length > 0 && !text.endsWith("\n")) {
    const keep = text.lastIndexOf("\n") + 1;
    await truncate(scoresPath, Buffer.byteLength(text.slice(0, keep), "utf8"));
    text = text.slice(0, keep);
  }
  const ids = new Set<string>();
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;
    let row: { item_id?: unknown };
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(
        `${scoresPath} line ${index + 1} is not valid JSON; refusing to resume over a corrupt file.`
      );
    }
    if (typeof row.item_id !== "string") {
      throw new Error(`${scoresPath} line ${index + 1} has no item_id; refusing to resume.`);
    }
    if (ids.has(row.item_id)) {
      throw new Error(`${scoresPath} contains item_id ${row.item_id} twice; refusing to resume.`);
    }
    ids.add(row.item_id);
  }
  return ids;
}

async function fileHasContent(path: string): Promise<boolean> {
  try {
    const text = await readFile(path, "utf-8");
    return text.trim().length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Legacy run.json files predate some fields. A missing `mode` is a continuation run; a missing
 * `first_token_mode` is derived from the recorded values, so an old run stays resumable.
 */
function normalizeLegacyRunMeta(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null) return parsed;
  const record = { ...(parsed as Record<string, unknown>) };
  if (!("mode" in record)) record.mode = "continuation";
  if (!("first_token_mode" in record)) {
    const first = record.first_token_id;
    const bos = record.bos_token_id;
    record.first_token_mode =
      typeof first === "number" && first >= 0
        ? typeof bos === "number" && first === bos
          ? "bos"
          : "text"
        : null;
  }
  return record;
}

async function readRunMeta(path: string): Promise<NamePairsRunMeta | null> {
  try {
    const parsed = normalizeLegacyRunMeta(JSON.parse(await readFile(path, "utf-8")));
    const problems = validateNamePairsRunMeta(parsed);
    if (problems.length > 0) throw new Error(`${path} is invalid: ${problems.join("; ")}`);
    return parsed as NamePairsRunMeta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertUniqueIds(items: NamePairsItem[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.item_id))
      throw new Error(`Input set contains item_id ${item.item_id} twice.`);
    seen.add(item.item_id);
  }
}

function assertResumable(previous: NamePairsRunMeta, identity: NamePairsRunIdentity): void {
  for (const key of Object.keys(identity) as (keyof NamePairsRunIdentity)[]) {
    // A load-failure abort may leave either side "unknown"; only versions are tolerated.
    const unknown = previous[key] === "unknown" || identity[key] === "unknown";
    if (unknown && (key === "library_version" || key === "onnxruntime_version")) continue;
    if (JSON.stringify(previous[key]) !== JSON.stringify(identity[key])) {
      throw new Error(
        `Cannot resume: "${key}" differs from the original run (was ${JSON.stringify(previous[key])}, now ${JSON.stringify(identity[key])}). Start a new --out directory instead.`
      );
    }
  }
}

function assertResumableSelection(previous: NamePairsRunMeta, selection: NamePairsSelection): void {
  const sortedPrevious = [...previous.arms].sort();
  const sortedNow = [...selection.arms].sort();
  const checks: [string, unknown, unknown][] = [
    ["split", previous.split, selection.split],
    ["arms", sortedPrevious, sortedNow],
    ["limit", previous.limit, selection.limit],
  ];
  for (const [key, was, now] of checks) {
    if (JSON.stringify(was) !== JSON.stringify(now)) {
      throw new Error(
        `Cannot resume: "${key}" differs from the original run (was ${JSON.stringify(was)}, now ${JSON.stringify(now)}). Start a new --out directory instead.`
      );
    }
  }
}

function newMeta(
  identity: NamePairsRunIdentity,
  selection: NamePairsSelection,
  nItems: number,
  nItemsTotal: number,
  startedAt: Date
): NamePairsRunMeta {
  return {
    schema: NAME_PAIRS_RUN_SCHEMA,
    status: "running",
    ...identity,
    split: selection.split,
    arms: [...selection.arms].sort(),
    limit: selection.limit,
    first_token_mode: null,
    first_token_id: -1,
    label_token_ids: null,
    started_at: startedAt.toISOString(),
    finished_at: null,
    n_items: nItems,
    n_items_total: nItemsTotal,
    n_scored: 0,
    error_message: null,
  };
}
function resumedMeta(previous: NamePairsRunMeta, identity: NamePairsRunIdentity): NamePairsRunMeta {
  return {
    ...previous,
    ...(previous.library_version === "unknown" && { library_version: identity.library_version }),
    ...(previous.onnxruntime_version === "unknown" && {
      onnxruntime_version: identity.onnxruntime_version,
    }),
    status: "running",
    finished_at: null,
    error_message: null,
  };
}

export async function assertFreshRunDir(
  outDir: string,
  mode: NamePairsRunMode = "continuation"
): Promise<void> {
  const runJsonPath = join(outDir, "run.json");
  const fileName = namePairsScoresFileName(mode);
  const scoresPath = join(outDir, fileName);
  const previous = await readRunMeta(runJsonPath);
  if (previous !== null || (await fileHasContent(scoresPath))) {
    throw new Error(
      `${outDir} already holds a run (${fileName} or run.json). Pass --resume to continue it or choose an empty --out.`
    );
  }
}

async function prepareRun(request: NamePairsRunRequest, now: () => Date) {
  const { items, selection, outDir, resume, identity } = request;
  const { effective, nItemsTotal } = selectNamePairsItems(items, selection);
  if (effective.length === 0) {
    throw new Error("No items left after --split/--arms/--limit.");
  }
  const scoresPath = join(outDir, namePairsScoresFileName(identity.mode));
  const runJsonPath = join(outDir, "run.json");

  const previous = await readRunMeta(runJsonPath);
  let doneIds: Set<string>;
  let meta: NamePairsRunMeta;
  if (resume) {
    if (previous !== null) {
      assertResumable(previous, identity);
      assertResumableSelection(previous, selection);
    } else if (await fileHasContent(scoresPath)) {
      throw new Error(`${scoresPath} exists without a run.json; cannot verify what produced it.`);
    }
    // Only a resume that passed the checks may repair a torn line.
    doneIds = await readExistingIds(scoresPath);
    meta = previous
      ? resumedMeta(previous, identity)
      : newMeta(identity, selection, effective.length, nItemsTotal, now());
  } else {
    // Check before touching scores.jsonl: a refused start must not truncate a torn line.
    if (previous !== null || (await fileHasContent(scoresPath))) {
      throw new Error(
        `${outDir} already holds a run (scores.jsonl or run.json). Pass --resume to continue it or choose an empty --out.`
      );
    }
    doneIds = new Set();
    meta = newMeta(identity, selection, effective.length, nItemsTotal, now());
  }
  const knownIds = new Set(effective.map((item) => item.item_id));
  for (const id of doneIds) {
    if (!knownIds.has(id)) {
      throw new Error(
        `scores.jsonl holds item_id ${id}, which is not in the input set; wrong --items for this --out?`
      );
    }
  }
  if (resume && previous !== null) {
    const was = previous.label_token_ids;
    const now = request.labelTokenIds ?? null;
    if (was !== null && now !== null && JSON.stringify(was) !== JSON.stringify(now)) {
      throw new Error(
        `Cannot resume: "label_token_ids" differs from the original run (was ${JSON.stringify(was)}, now ${JSON.stringify(now)}). Start a new --out directory instead.`
      );
    }
  }
  meta.label_token_ids = request.labelTokenIds ?? meta.label_token_ids ?? null;
  meta.n_items = effective.length;
  meta.n_items_total = nItemsTotal;
  meta.n_scored = doneIds.size;
  await mkdir(outDir, { recursive: true });
  await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
  return { meta, doneIds, scoresPath, runJsonPath, effective };
}

export async function writeAbortedRun(request: {
  outDir: string;
  identity: NamePairsRunIdentity;
  selection: NamePairsSelection;
  nItems: number;
  nItemsTotal: number;
  error: unknown;
  now?: () => Date;
}): Promise<NamePairsRunMeta> {
  const now = request.now ?? (() => new Date());
  const timestamp = now().toISOString();
  const runJsonPath = join(request.outDir, "run.json");
  let previous: NamePairsRunMeta | null = null;
  try {
    previous = await readRunMeta(runJsonPath);
  } catch {
    previous = null;
  }
  if (previous !== null) {
    // A load failure on --resume must not relabel the run or bypass the resume checks.
    assertResumable(previous, request.identity);
    assertResumableSelection(previous, request.selection);
  }
  const message = request.error instanceof Error ? request.error.message : String(request.error);
  const meta: NamePairsRunMeta = previous
    ? { ...previous, status: "aborted", finished_at: timestamp, error_message: message }
    : {
        schema: NAME_PAIRS_RUN_SCHEMA,
        status: "aborted",
        ...request.identity,
        split: request.selection.split,
        arms: [...request.selection.arms].sort(),
        limit: request.selection.limit,
        first_token_mode: null,
        first_token_id: -1,
        label_token_ids: null,
        started_at: timestamp,
        finished_at: timestamp,
        n_items: request.nItems,
        n_items_total: request.nItemsTotal,
        n_scored: 0,
        error_message: message,
      };
  await mkdir(request.outDir, { recursive: true });
  await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
}

/** `templates_sha256` from the generator manifest, after checking it describes these items. */
export async function resolveTemplatesSha256(
  manifestPath: string,
  itemsSha256: string
): Promise<string> {
  let text: string;
  try {
    text = await readFile(manifestPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `${manifestPath} not found; run name-pairs generate first so items and manifest match.`
      );
    }
    throw error;
  }
  let manifest: Partial<NamePairsManifest>;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error(`${manifestPath} is not valid JSON.`);
  }
  if (manifest.generator !== "name-pairs") {
    throw new Error(`${manifestPath} is not a name-pairs manifest.`);
  }
  if (manifest.items_sha256 !== itemsSha256) {
    throw new Error(
      `${manifestPath} items_sha256 does not match the items file; regenerate the items.`
    );
  }
  if (typeof manifest.templates_sha256 !== "string" || !SHA64.test(manifest.templates_sha256)) {
    throw new Error(`${manifestPath} has no valid templates_sha256.`);
  }
  return manifest.templates_sha256;
}

/** Score `items` row by row. A scorer error aborts the run (rewrites `run.json`) and rethrows. */
export async function runNamePairs(request: NamePairsRunRequest): Promise<NamePairsRunSummary> {
  const { items, scorer, identity } = request;
  const now = request.now ?? (() => new Date());
  const clock = request.clock ?? (() => performance.now());
  assertUniqueIds(items);

  const { meta, doneIds, scoresPath, runJsonPath, effective } = await prepareRun(request, now);

  let scoredNow = 0;
  let current: NamePairsItem | null = null;
  try {
    for (const item of effective) {
      if (doneIds.has(item.item_id)) continue;
      current = item;
      const start = clock();
      const fields = await scorer.score(item);
      if (meta.mode === "continuation") {
        const firstTokenId = (fields as NamePairsContinuationFields).first_token_id;
        const modeBefore = meta.first_token_mode;
        checkFirstTokenGate({
          meta,
          bosTokenId: identity.bos_token_id,
          item,
          firstTokenId,
          firstTokenWithoutSpecialTokens: request.firstTokenWithoutSpecialTokens,
        });
        if (meta.first_token_id === -1) meta.first_token_id = firstTokenId;
        if (meta.first_token_mode !== modeBefore && meta.first_token_mode !== null) {
          // Record the gate values at once: a later abort must not lose them.
          await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
        }
      }
      const latency = Math.round((clock() - start) * 1000) / 1000;
      const row = buildScoreRow(item, fields, identity, latency);
      await appendFile(scoresPath, `${JSON.stringify(row)}\n`);
      meta.n_scored += 1;
      scoredNow += 1;
      request.onProgress?.(meta.n_scored, effective.length);
    }
    meta.status =
      meta.limit === null && meta.n_scored === meta.n_items_total ? "complete" : "partial";
    meta.finished_at = now().toISOString();
    meta.error_message = null;
    await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
  } catch (error) {
    meta.status = "aborted";
    meta.finished_at = now().toISOString();
    const message = error instanceof Error ? error.message : String(error);
    meta.error_message = current ? `item ${current.item_id}: ${message}` : message;
    await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
    throw error;
  }
  return { meta, scoresPath, runJsonPath, scoredNow, skipped: doneIds.size };
}
