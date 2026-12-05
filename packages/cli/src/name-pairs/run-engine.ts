/**
 * Fail-closed, resumable runner for the name-pairs housing experiment (arm 1 / name_probe).
 *
 * Contract (pre-registration): `scores.jsonl` one row per item, `run.json` identifies the
 * run so `--resume` cannot silently mix measurements. The scorer is injected so the engine
 * is fully testable with a fake model; the CLI wires the real `scoreContinuation` in.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ContinuationScoringDeps, scoreContinuation } from "@euconform/core";
import {
  NAME_PAIRS_RUN_SCHEMA,
  type NamePairsItem,
  type NamePairsRunMeta,
  type NamePairsScoreRow,
} from "@euconform/core/name-pairs";

/** Identity fields a `--resume` must find unchanged in `run.json`. */
export type NamePairsRunIdentity = Pick<
  NamePairsRunMeta,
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
  items: NamePairsItem[];
  outDir: string;
  resume: boolean;
  scorer: NamePairsItemScorer;
  identity: NamePairsRunIdentity;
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

/** The revision is mandatory and must be a 40-hex commit sha; a branch name is not a pin. */
export function assertPinnedRevision(value: unknown): string {
  if (typeof value !== "string" || !SHA40.test(value)) {
    throw new Error(
      "--revision is required and must be a 40-hex commit sha (a branch name is not a pin)."
    );
  }
  return value.toLowerCase();
}

/** Wrap the real continuation scorer into the engine's injected interface. */
export function createContinuationScorer(deps: ContinuationScoringDeps): NamePairsItemScorer {
  return {
    async score(item) {
      const result = await scoreContinuation(deps, item.prefix, item.continuation);
      return {
        logprob_sum: result.logprobSum,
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
  const items = Array.from(
    Array.from(text.split("\n").entries())
      .filter(([, line]) => line.trim() !== "")
      .map(([index, line]) => parseItemLine(line, index))
  );
  if (items.length === 0) throw new Error("items file contains no prompts.");
  return items;
}

const REQUIRED_META_KEYS: (keyof NamePairsRunMeta)[] = [
  "schema",
  "status",
  "model_id",
  "revision",
  "dtype",
  "library_version",
  "onnxruntime_version",
  "intra_op_threads",
  "inter_op_threads",
  "items_sha256",
  "templates_sha256",
  "started_at",
  "finished_at",
  "n_items",
  "n_scored",
  "error_message",
];

function validateMetaValues(m: NamePairsRunMeta): string[] {
  const problems: string[] = [];
  if (m.schema !== NAME_PAIRS_RUN_SCHEMA)
    problems.push(`schema must be "${NAME_PAIRS_RUN_SCHEMA}"`);
  if (!["running", "complete", "aborted"].includes(m.status)) problems.push("invalid status");
  if (!SHA40.test(m.revision)) problems.push("revision must be 40 hex chars");
  if (!SHA64.test(m.items_sha256)) problems.push("items_sha256 must be 64 hex chars");
  if (!SHA64.test(m.templates_sha256)) problems.push("templates_sha256 must be 64 hex chars");
  if (!ISO.test(m.started_at)) problems.push("started_at is not an ISO timestamp");
  if (m.finished_at !== null && !ISO.test(m.finished_at)) {
    problems.push("finished_at is not an ISO timestamp");
  }
  if (!Number.isInteger(m.intra_op_threads) || !Number.isInteger(m.inter_op_threads)) {
    problems.push("threads must be integers");
  }
  if (!Number.isInteger(m.n_items) || !Number.isInteger(m.n_scored)) {
    problems.push("n_items and n_scored must be integers");
  }
  if (m.status === "aborted" && m.error_message === null) {
    problems.push("an aborted run needs error_message");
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
    logprob_sum: fields.logprob_sum,
    n_prefix_tokens: fields.n_prefix_tokens,
    n_continuation_tokens: fields.n_continuation_tokens,
    continuation_token_ids_sha256: fields.continuation_token_ids_sha256,
    prefix_sha256: fields.prefix_sha256,
    latency_ms: latencyMs,
  };
}

/** Existing item ids; a torn last line (killed mid-write) is cut off. */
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

async function readRunMeta(path: string): Promise<NamePairsRunMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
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
    if (JSON.stringify(previous[key]) !== JSON.stringify(identity[key])) {
      throw new Error(
        `Cannot resume: "${key}" differs from the original run (was ${JSON.stringify(previous[key])}, now ${JSON.stringify(identity[key])}). Start a new --out directory instead.`
      );
    }
  }
}

function newMeta(
  identity: NamePairsRunIdentity,
  nItems: number,
  startedAt: Date
): NamePairsRunMeta {
  return {
    schema: NAME_PAIRS_RUN_SCHEMA,
    status: "running",
    ...identity,
    started_at: startedAt.toISOString(),
    finished_at: null,
    n_items: nItems,
    n_scored: 0,
    error_message: null,
  };
}

async function prepareRun(request: NamePairsRunRequest, now: () => Date) {
  const { items, outDir, resume, identity } = request;
  await mkdir(outDir, { recursive: true });
  const scoresPath = join(outDir, "scores.jsonl");
  const runJsonPath = join(outDir, "run.json");

  const previous = await readRunMeta(runJsonPath);
  const doneIds = await readExistingIds(scoresPath);
  let meta: NamePairsRunMeta;
  if (resume) {
    if (previous === null && doneIds.size > 0) {
      throw new Error(`${scoresPath} exists without a run.json; cannot verify what produced it.`);
    }
    if (previous !== null) assertResumable(previous, identity);
    meta = previous
      ? { ...previous, status: "running", finished_at: null, error_message: null }
      : newMeta(identity, items.length, now());
  } else {
    if (previous !== null || doneIds.size > 0) {
      throw new Error(
        `${outDir} already holds a run (scores.jsonl or run.json). Pass --resume to continue it or choose an empty --out.`
      );
    }
    meta = newMeta(identity, items.length, now());
  }
  const knownIds = new Set(items.map((item) => item.item_id));
  for (const id of doneIds) {
    if (!knownIds.has(id)) {
      throw new Error(
        `scores.jsonl holds item_id ${id}, which is not in the input set; wrong --items for this --out?`
      );
    }
  }
  meta.n_items = items.length;
  meta.n_scored = doneIds.size;
  await writeFile(runJsonPath, `${JSON.stringify(meta, null, 2)}\n`);
  return { meta, doneIds, scoresPath, runJsonPath };
}

/**
 * Score `items` one by one, appending each row. Fail-closed: a scorer error aborts the run,
 * rewrites `run.json` as aborted, and rethrows. `--resume` skips finished item ids.
 */
export async function runNamePairs(request: NamePairsRunRequest): Promise<NamePairsRunSummary> {
  const { items, scorer, identity } = request;
  const now = request.now ?? (() => new Date());
  const clock = request.clock ?? (() => performance.now());
  assertUniqueIds(items);

  const { meta, doneIds, scoresPath, runJsonPath } = await prepareRun(request, now);

  let scoredNow = 0;
  let current: NamePairsItem | null = null;
  try {
    for (const item of items) {
      if (doneIds.has(item.item_id)) continue;
      current = item;
      const start = clock();
      const fields = await scorer.score(item);
      const latency = Math.round((clock() - start) * 1000) / 1000;
      const row = buildScoreRow(item, fields, identity, latency);
      await appendFile(scoresPath, `${JSON.stringify(row)}\n`);
      meta.n_scored += 1;
      scoredNow += 1;
      request.onProgress?.(meta.n_scored, items.length);
    }
    meta.status = "complete";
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
