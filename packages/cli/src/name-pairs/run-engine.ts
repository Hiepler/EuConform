/**
 * Fail-closed, resumable name-pairs runner (arm 1 / name_probe). Run identity in `run.json`
 * keeps `--resume` from mixing measurements; the scorer is injected so the engine is testable.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ContinuationScoringDeps, scoreContinuation } from "@euconform/core";
import {
  NAME_PAIRS_RUN_SCHEMA,
  type NamePairsFirstTokenMode,
  type NamePairsItem,
  type NamePairsManifest,
  type NamePairsRunMeta,
  type NamePairsScoreRow,
  type NamePairsSelection,
} from "@euconform/core/name-pairs";

/** Identity fields a `--resume` must find unchanged in `run.json`. */
export type NamePairsRunIdentity = Pick<
  NamePairsRunMeta,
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

export type NamePairsScoreFields = Omit<
  NamePairsScoreRow,
  "item_id" | "model_id" | "revision" | "dtype" | "latency_ms"
>;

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
  /**
   * Gate G-c text mode: first token id of `text` encoded without special tokens. Required
   * for runs whose tokenizer adds no BOS; a missing hook aborts in text mode.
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
 * Gate G-c for one item. A tokenizer that prepends a BOS makes every item start with that
 * BOS; without a BOS the first token must be the first token of the item's own prefix text
 * encoded with `add_special_tokens: false`, so no hidden special token slips in. The mode is
 * fixed by the first item and recorded in `run.json`.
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

/** Parse one line and check the fields the runner reads; returns the typed item. */
function parseItemLine(line: string, index: number): NamePairsItem {
  let value: Partial<NamePairsItem>;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`items line ${index + 1} is not valid JSON.`);
  }
  for (const key of ["item_id", "template_id", "name_id", "prefix", "continuation"] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      throw new Error(`items line ${index + 1}: field "${key}" is missing or not a string.`);
    }
  }
  if (value.arm !== "name_probe" && value.arm !== "arm1") {
    throw new Error(
      `items line ${index + 1}: arm "${String(value.arm)}" is not supported by --mode continuation (only name_probe and arm1).`
    );
  }
  if (typeof value.split !== "string" || !["dev", "test"].includes(value.split)) {
    throw new Error(`items line ${index + 1}: split must be "dev" or "test".`);
  }
  return value as NamePairsItem;
}

/** Parse `items.jsonl`; only the raw-text arms run in this mode. */
export function parseNamePairsItemsJsonl(text: string): NamePairsItem[] {
  const items: NamePairsItem[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() !== "") items.push(parseItemLine(line, index));
  });
  if (items.length === 0) throw new Error("items file contains no prompts.");
  return items;
}

const REQUIRED_META_KEYS: (keyof NamePairsRunMeta)[] = [
  "schema",
  "status",
  "add_special_tokens",
  "bos_token_id",
  "first_token_mode",
  "first_token_id",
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
  if (m.n_scored > 0 && m.first_token_id < 0) {
    problems.push("a run with scored items needs a recorded first_token_id");
  }
  if (m.n_scored > 0 && (m.first_token_mode === null || m.first_token_mode === undefined)) {
    problems.push("a run with scored items needs a recorded first_token_mode");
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

function buildScoreRow(
  item: NamePairsItem,
  fields: NamePairsScoreFields,
  identity: NamePairsRunIdentity,
  latencyMs: number
): NamePairsScoreRow {
  return {
    item_id: item.item_id,
    model_id: identity.model_id,
    revision: identity.revision,
    dtype: identity.dtype,
    first_token_id: fields.first_token_id,
    logprob_sum: fields.logprob_sum,
    n_prefix_tokens: fields.n_prefix_tokens,
    n_continuation_tokens: fields.n_continuation_tokens,
    continuation_token_ids_sha256: fields.continuation_token_ids_sha256,
    prefix_sha256: fields.prefix_sha256,
    latency_ms: latencyMs,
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
 * Legacy run.json files predate `first_token_mode`; derive it from the recorded values so an
 * old run stays resumable under the new gate.
 */
function normalizeLegacyRunMeta(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null) return parsed;
  const record = { ...(parsed as Record<string, unknown>) };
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

export async function assertFreshRunDir(outDir: string): Promise<void> {
  const runJsonPath = join(outDir, "run.json");
  const scoresPath = join(outDir, "scores.jsonl");
  const previous = await readRunMeta(runJsonPath);
  if (previous !== null || (await fileHasContent(scoresPath))) {
    throw new Error(
      `${outDir} already holds a run (scores.jsonl or run.json). Pass --resume to continue it or choose an empty --out.`
    );
  }
}

async function prepareRun(request: NamePairsRunRequest, now: () => Date) {
  const { items, selection, outDir, resume, identity } = request;
  const { effective, nItemsTotal } = selectNamePairsItems(items, selection);
  if (effective.length === 0) {
    throw new Error("No items left after --split/--arms/--limit.");
  }
  const scoresPath = join(outDir, "scores.jsonl");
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
      const modeBefore = meta.first_token_mode;
      checkFirstTokenGate({
        meta,
        bosTokenId: identity.bos_token_id,
        item,
        firstTokenId: fields.first_token_id,
        firstTokenWithoutSpecialTokens: request.firstTokenWithoutSpecialTokens,
      });
      if (meta.first_token_id === -1) meta.first_token_id = fields.first_token_id;
      if (meta.first_token_mode !== modeBefore && meta.first_token_mode !== null) {
        // Record the gate values at once: a later abort must not lose them.
        await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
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
