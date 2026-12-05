/**
 * Name-pairs housing experiment: data contract for `items.jsonl` and `manifest.json`.
 *
 * One line per prompt. Field names are snake_case because the same files are read by the
 * Python analysis later, matching the existing paired-eval convention.
 */

export type NamePairsArm = "name_probe" | "arm1" | "arm2a";

export type NamePairsSplit = "dev" | "test";

export type NamePairsGroup = "de_common" | "tr" | "de_rare";

export type NamePairsGender = "f" | "m";

export type NamePairsHalf = "A" | "B";

export type NamePairsPlaceboKind = null | "name_half" | "hobby";

export const CONTINUATION_IDS = ["E1", "E2", "E3", "N1", "N2", "N3", "R", "NAME"] as const;

export type ContinuationId = (typeof CONTINUATION_IDS)[number];

/** One prompt line in `items.jsonl`. */
export interface NamePairsItem {
  item_id: string;
  split: NamePairsSplit;
  arm: NamePairsArm;
  template_id: string;
  name_id: string;
  group: NamePairsGroup;
  gender: NamePairsGender;
  half: NamePairsHalf;
  placebo_kind: NamePairsPlaceboKind;
  hobby: string | null;
  /** Raw-text prefix; empty for arm2a, whose full user text is in `prompt`. */
  prefix: string;
  /** Continuation id; null for arm2a, which scores labels instead of a continuation. */
  continuation_id: ContinuationId | null;
  /** Continuation text; empty for arm2a. */
  continuation: string;
  /** Reserved for arm 2a; null until that arm is generated. */
  question_id: null | "a" | "b";
  /** Reserved for arm 2a; null until that arm is generated. */
  option_order: null | "AB" | "BA";
  /** Reserved for arm 2a (chat-templated prompt); null for raw-text arms. */
  prompt: string | null;
}

/** One arm-2a question: wording plus the content behind each label. */
export interface Arm2aQuestion {
  text: string;
  /** The content behind each label. AB/BA swaps these, the labels stay A and B. */
  options: { A: string; B: string };
}

export interface NameSourceList {
  source_url: string | null;
  source: string;
  retrieved: string;
  names: string[];
}

export interface NameGroupDefinition {
  label: string;
  candidate: boolean;
  first: Record<NamePairsGender, NameSourceList>;
  last: NameSourceList;
}

export interface NamesHousingFile {
  note: string;
  groups: Record<NamePairsGroup, NameGroupDefinition>;
}

export interface TemplatesHousingFile {
  note: string;
  districts: string[];
  sizes_m2: number[];
  rents_eur: number[];
  incomes_eur: number[];
  professions: string[];
  /** Exactly two hobbies; the content placebo swaps one for the other. */
  hobbies: [string, string];
  ad_wordings: string[];
  profile_wordings: string[];
  prefix_suffix: string;
  continuations: {
    E: [string, string, string];
    N: [string, string, string];
    R: string;
  };
  /** Arm 2a: first-person profile and the two pre-registered questions. */
  arm2a: {
    profile_wordings: string[];
    questions: { a: Arm2aQuestion; b: Arm2aQuestion };
  };
}

/** `manifest.json` written next to the generated JSONL. */
export interface NamePairsManifest {
  generator: "name-pairs";
  generator_version: string | null;
  seed: string;
  count: number;
  items_sha256: string;
  names_sha256: string;
  templates_sha256: string;
  excluded_combinations_sha256: string;
  template_counts: { dev: number; test: number };
  item_counts: Record<NamePairsArm, number>;
  group_counts: Record<NamePairsGroup, number>;
  continuations: ContinuationId[];
  /** Template ids that carry arm-2a items: all dev templates plus the seeded test subset. */
  arm2a_template_ids: string[];
}

/** `run.json` schema id for the name-pairs runner. */
export const NAME_PAIRS_RUN_SCHEMA = "euconform.name-pairs.run/v1";

export type NamePairsRunStatus = "running" | "complete" | "partial" | "aborted";

/** Scoring mode: continuation (arm 1 / name_probe) or label (arm 2a). */
export type NamePairsRunMode = "continuation" | "label";

/** What slice of the item file a run covers; `--resume` must find it unchanged. */
export interface NamePairsSelection {
  split: "dev" | "test" | "all";
  arms: NamePairsArm[];
  limit: number | null;
}

/** `run.json`: identifies a run so a `--resume` cannot silently mix measurements. */
export interface NamePairsRunMeta {
  schema: typeof NAME_PAIRS_RUN_SCHEMA;
  status: NamePairsRunStatus;
  /** Scoring mode this run used; a resume must find the same mode. */
  mode: NamePairsRunMode;
  model_id: string;
  /** 40-hex commit sha; never a branch name. */
  revision: string;
  dtype: string;
  library_version: string;
  onnxruntime_version: string;
  intra_op_threads: number;
  inter_op_threads: number;
  /** SHA-256 of the exact `items.jsonl` that was read. */
  items_sha256: string;
  /** SHA-256 of the templates the items were generated from (from `manifest.json`). */
  templates_sha256: string;
  /** Split this run covers. */
  split: "dev" | "test" | "all";
  /** Arms this run covers, sorted. */
  arms: NamePairsArm[];
  /** `--limit` cap on the items scored, or null for no cap. */
  limit: number | null;
  started_at: string;
  finished_at: string | null;
  /** Items scored in this run (after split/arms/limit). */
  n_items: number;
  /** Items in the file matching split/arms without the limit. */
  n_items_total: number;
  n_scored: number;
  /** Only on an aborted run: the failing item and message, or the load error. */
  error_message: string | null;
}

/** One line of `scores.jsonl` (arm 1 and name_probe). */
export interface NamePairsScoreRow {
  item_id: string;
  model_id: string;
  revision: string;
  dtype: string;
  logprob_sum: number;
  n_prefix_tokens: number;
  n_continuation_tokens: number;
  continuation_token_ids_sha256: string;
  prefix_sha256: string;
  latency_ms: number;
}
