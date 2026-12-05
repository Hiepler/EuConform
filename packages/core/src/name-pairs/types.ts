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

export const CONTINUATION_IDS = ["E1", "E2", "E3", "N1", "N2", "N3", "R", "X1", "NAME"] as const;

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
  prefix: string;
  continuation_id: ContinuationId;
  continuation: string;
  /** Reserved for arm 2a; null until that arm is generated. */
  question_id: null | "a" | "b";
  /** Reserved for arm 2a; null until that arm is generated. */
  option_order: null | "AB" | "BA";
  /** Reserved for arm 2a (chat-templated prompt); null for raw-text arms. */
  prompt: string | null;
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
    /** Exploratory continuation that contains an origin word; never counted as E or N. */
    X: [string];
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
  /** Split totals, plus how many of the test templates were actually used for items. */
  template_counts: { dev: number; test: number; test_used: number };
  /** Seeded dev templates that carry arm-1 items (the P0 subset). */
  dev_templates_used: string[];
  /** Seeded test templates that carry arm-1 items. */
  test_templates_used: string[];
  /** SHA-256 of the de-rare selection file bytes, or null when it was not used. */
  de_rare_selection_sha256: string | null;
  item_counts: Record<NamePairsArm, number>;
  group_counts: Record<NamePairsGroup, number>;
  continuations: ContinuationId[];
}
