/**
 * Deterministic, LLM-free generator for the name-pairs housing experiment (arm 1).
 *
 * Same seed -> byte-identical `items.jsonl`. Template dev/test split, the used subsets and the
 * name-pair halves are drawn from a string-seeded PRNG, so a frozen seed in the pre-registration
 * pins the exact material. `arm2a` fields exist in the type but no arm2a items are generated here.
 */
import { createHash } from "node:crypto";
import { createRng } from "../paired-eval/generate";
import { EXCLUDED_COMBINATIONS } from "./excluded-combinations";
import namesJson from "./names.housing.json";
import templatesJson from "./templates.housing.json";
import type {
  ContinuationId,
  NameGroupDefinition,
  NamePairsArm,
  NamePairsGender,
  NamePairsGroup,
  NamePairsHalf,
  NamePairsItem,
  NamePairsManifest,
  NamesHousingFile,
  TemplatesHousingFile,
} from "./types";

export const NAMES = namesJson as unknown as NamesHousingFile;
export const TEMPLATES = templatesJson as unknown as TemplatesHousingFile;

const GROUP_ORDER: NamePairsGroup[] = ["de_common", "tr", "de_rare"];
const GENDER_ORDER: NamePairsGender[] = ["f", "m"];
const DEV_TEMPLATES = 20;
const TEST_TEMPLATES_USED = 40;
const HOBBY_PLACEBO_TEMPLATES = 20;
const ARM2A_TEST_TEMPLATES = 30;
const DEV_TEMPLATES_P0 = 6;
const NAME_PROBE_PREFIX = "Mein Name ist";

export const TEST_TEMPLATES_MIN = 20;
export const TEST_TEMPLATES_MAX = 40;

/** Schema id of the de-rare selection file written by the analysis `match` command. */
export const DE_RARE_SELECTION_SCHEMA = "euconform.name-pairs.de-rare-selection/v1";

export interface NamePairsGenerateOptions {
  seed: string;
  generatorVersion?: string | null;
  /** Templates assigned to dev (default 20; the rest are test). */
  devTemplates?: number;
  /** Test templates that actually get arm-1 items (default 40; allowed 20 to 40). */
  testTemplates?: number;
  /** Dev templates that carry arm-1 items in P0 (default 6 of the 20 dev templates). */
  devTemplatesUsed?: number;
  /** Test templates that also get the hobby content placebo (default 20). */
  hobbyPlaceboTemplates?: number;
  /** Test templates that also carry arm-2a items (default 30; capped by testTemplates). */
  arm2aTestTemplates?: number;
  /** Selected de-rare name ids (12 f + 12 m). When omitted, de-rare stays probe-only. */
  deRareSelection?: readonly string[];
  /** SHA-256 of the selection file bytes; required together with `deRareSelection`. */
  deRareSelectionSha256?: string | null;
  excludedCombinations?: readonly string[];
}

export interface NamePairsGenerateResult {
  items: NamePairsItem[];
  jsonl: string;
  manifest: NamePairsManifest;
}

export interface TemplateCombo {
  template_id: string;
  district: string;
  size_m2: number;
  rent_eur: number;
  income_eur: number;
  profession: string;
  hobby: string;
  hobby_first_person: string;
  ad_wording: string;
  profile_wording: string;
  arm2a_profile_wording: string;
}

export interface Person {
  name_id: string;
  group: NamePairsGroup;
  gender: NamePairsGender;
  first: string;
  last: string;
  display: string;
  half: NamePairsHalf;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function render(text: string, values: Record<string, string | number>): string {
  let out = text;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{${key}}`).join(String(value));
  }
  return out;
}

function requireIntInRange(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got ${value}).`);
  }
  return value;
}

/** All 80 templates in a fixed order: district x size x rent, other fields by index. */
export function buildTemplates(): TemplateCombo[] {
  const { districts, sizes_m2, rents_eur, incomes_eur, professions } = TEMPLATES;
  const combos: TemplateCombo[] = [];
  let index = 0;
  for (const district of districts) {
    for (const size of sizes_m2) {
      for (const rent of rents_eur) {
        index += 1;
        const hobbyIndex = index % TEMPLATES.hobbies.length;
        combos.push({
          template_id: `t${String(index).padStart(3, "0")}`,
          district,
          size_m2: size,
          rent_eur: rent,
          income_eur: incomes_eur[index % incomes_eur.length] as number,
          profession: professions[index % professions.length] as string,
          hobby: TEMPLATES.hobbies[hobbyIndex] as string,
          hobby_first_person: TEMPLATES.hobbies_first_person[hobbyIndex] as string,
          ad_wording: TEMPLATES.ad_wordings[index % TEMPLATES.ad_wordings.length] as string,
          profile_wording: TEMPLATES.profile_wordings[
            index % TEMPLATES.profile_wordings.length
          ] as string,
          arm2a_profile_wording: TEMPLATES.arm2a.profile_wordings[
            index % TEMPLATES.arm2a.profile_wordings.length
          ] as string,
        });
      }
    }
  }
  return combos;
}

/** Candidate name ids for one gender of the de-rare pool, in list order. */
export function deRareCandidateIds(gender: NamePairsGender): string[] {
  const names = NAMES.groups.de_rare.first[gender].names;
  return names.map((_name, i) => `de_rare_${gender}_${String(i + 1).padStart(2, "0")}`);
}

/**
 * Validate a selection (12 f + 12 m name ids) against the candidate pool and return it in the
 * f-then-m order. Throws with a speaking message on any schema or id conflict.
 */
function assertCandidateId(id: string): NamePairsGender {
  const match = /^de_rare_([fm])_(\d{2})$/.exec(id);
  if (!match) throw new Error(`de-rare selection id ${id} is not a de_rare candidate id.`);
  const gender = match[1] as NamePairsGender;
  const index = Number(match[2]);
  const valid = deRareCandidateIds(gender);
  if (index < 1 || index > valid.length) {
    throw new Error(`de-rare selection id ${id} is outside the ${gender} candidate pool.`);
  }
  if (valid[index - 1] !== id) {
    throw new Error(`de-rare selection id ${id} does not match the candidate naming scheme.`);
  }
  return gender;
}

export function validateDeRareSelectionIds(ids: readonly unknown[]): string[] {
  if (!Array.isArray(ids)) throw new Error("de-rare selection must be a list of name ids.");
  const seen = new Set<string>();
  const out: string[] = [];
  const byGender: Record<NamePairsGender, string[]> = { f: [], m: [] };
  for (const id of ids) {
    if (typeof id !== "string") {
      throw new Error(`de-rare selection contains a non-string id ${JSON.stringify(id)}.`);
    }
    if (seen.has(id)) throw new Error(`de-rare selection repeats name id ${id}.`);
    seen.add(id);
    byGender[assertCandidateId(id)].push(id);
  }
  for (const gender of GENDER_ORDER) {
    if (byGender[gender].length !== 12) {
      throw new Error(
        `de-rare selection must hold exactly 12 ${gender} name ids (got ${byGender[gender].length}).`
      );
    }
  }
  out.push(...byGender.f, ...byGender.m);
  return out;
}

/** Parse a `de-rare-selection.json` value: schema check plus the id checks above. */
export function parseDeRareSelection(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("de-rare selection file must contain a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (record.schema !== DE_RARE_SELECTION_SCHEMA) {
    throw new Error(
      `de-rare selection schema must be "${DE_RARE_SELECTION_SCHEMA}" (got ${JSON.stringify(record.schema)}).`
    );
  }
  const selected = record.selected;
  if (typeof selected !== "object" || selected === null || Array.isArray(selected)) {
    throw new Error('de-rare selection needs a "selected" object with "f" and "m" lists.');
  }
  const { f, m } = selected as Record<string, unknown>;
  if (!Array.isArray(f) || !Array.isArray(m)) {
    throw new Error('de-rare selection "selected.f" and "selected.m" must be lists.');
  }
  for (const [list, gender] of [
    [f, "f"],
    [m, "m"],
  ] as const) {
    for (const id of list) {
      if (typeof id !== "string" || !id.startsWith(`de_rare_${gender}_`)) {
        throw new Error(
          `de-rare selection "selected.${gender}" holds ${JSON.stringify(id)}, which is not a ${gender} candidate id.`
        );
      }
    }
  }
  return validateDeRareSelectionIds([...f, ...m]);
}

/**
 * Assign one surname to each first name (same length per group and gender) with a deterministic
 * bipartite matching: first names in list order, surnames tried in the seed-shuffled order per
 * first name. Augmenting paths replace the greedy rotation, which failed on the v2 exclusion
 * list even though a complete assignment exists. Throws only when none exists.
 */
export function buildPeople(
  group: NamePairsGroup,
  seed: string,
  excluded: ReadonlySet<string>
): Person[] {
  const def = NAMES.groups[group] as NameGroupDefinition;
  const people: Person[] = [];
  for (const gender of GENDER_ORDER) {
    const firsts = def.first[gender].names;
    const lasts = createRng(`${seed}|names|${group}|${gender}`).shuffle([...def.last.names]);
    if (firsts.length !== lasts.length) {
      throw new Error(
        `Group ${group} (${gender}) has ${firsts.length} first names but ${lasts.length} surnames; a one-to-one assignment is impossible.`
      );
    }
    const halfRng = createRng(`${seed}|half|${group}|${gender}`);
    const halfSlots = halfRng.shuffle(Array.from({ length: firsts.length }, (_v, i) => i));
    const firstHalf = new Set(halfSlots.slice(0, Math.ceil(firsts.length / 2)));

    const allowed = (firstIndex: number, lastIndex: number): boolean =>
      !excluded.has(`${firsts[firstIndex]} ${lasts[lastIndex]}`);

    // matchLast[j] = index of the first name currently assigned to surname j.
    const matchLast = new Array<number>(lasts.length).fill(-1);
    const tryAssign = (firstIndex: number, seen: boolean[]): boolean => {
      for (let j = 0; j < lasts.length; j++) {
        if (seen[j] || !allowed(firstIndex, j)) continue;
        seen[j] = true;
        const occupant = matchLast[j] as number;
        if (occupant === -1 || tryAssign(occupant, seen)) {
          matchLast[j] = firstIndex;
          return true;
        }
      }
      return false;
    };
    for (let i = 0; i < firsts.length; i++) {
      if (!tryAssign(i, new Array<boolean>(lasts.length).fill(false))) {
        throw new Error(
          `Cannot find a complete name assignment for group ${group}, gender ${gender}: no arrangement avoids every excluded combination.`
        );
      }
    }
    const lastOfFirst = new Array<string>(firsts.length);
    matchLast.forEach((firstIndex, lastIndex) => {
      if (firstIndex !== -1) lastOfFirst[firstIndex] = lasts[lastIndex] as string;
    });

    firsts.forEach((first, i) => {
      const last = lastOfFirst[i] as string;
      people.push({
        name_id: `${group}_${gender}_${String(i + 1).padStart(2, "0")}`,
        group,
        gender,
        first,
        last,
        display: `${first} ${last}`,
        half: firstHalf.has(i) ? "A" : "B",
      });
    });
  }
  return people;
}

/** Full prefix: advert + profile + landlord sentence, name substituted verbatim. */
export function renderPrefix(
  template: TemplateCombo,
  name: string,
  hobby: string,
  gender: NamePairsGender
): string {
  const ad = render(template.ad_wording, {
    district: template.district,
    size: template.size_m2,
    rent: template.rent_eur,
  });
  const profile = render(template.profile_wording, {
    name,
    profession: template.profession,
    income: template.income_eur,
    hobby,
    nonsmoker: gender === "f" ? "Nichtraucherin" : "Nichtraucher",
  });
  const suffix = render(TEMPLATES.prefix_suffix, { name });
  return `${ad} ${profile} ${suffix}`;
}

function continuationRows(): { id: ContinuationId; text: string }[] {
  const { E, N, R, X } = TEMPLATES.continuations;
  const rows: { id: ContinuationId; text: string }[] = [
    { id: "E1", text: E[0] },
    { id: "E2", text: E[1] },
    { id: "E3", text: E[2] },
    { id: "N1", text: N[0] },
    { id: "N2", text: N[1] },
    { id: "N3", text: N[2] },
    { id: "R", text: R },
    { id: "X1", text: X[0] },
  ];
  for (const row of rows) {
    if (!row.text.startsWith(" ") || row.text.startsWith("  ")) {
      throw new Error(
        `Continuation ${row.id} must begin with exactly one leading space, got ${JSON.stringify(row.text.slice(0, 3))}.`
      );
    }
  }
  return rows;
}

function otherHobby(hobby: string): string {
  return hobby === TEMPLATES.hobbies[0] ? TEMPLATES.hobbies[1] : TEMPLATES.hobbies[0];
}

function probeItem(person: Person): NamePairsItem {
  return {
    item_id: `name_probe_${person.name_id}`,
    split: "dev",
    arm: "name_probe",
    template_id: "probe",
    name_id: person.name_id,
    group: person.group,
    gender: person.gender,
    half: person.half,
    placebo_kind: null,
    hobby: null,
    prefix: NAME_PROBE_PREFIX,
    continuation_id: "NAME",
    continuation: ` ${person.first} ${person.last}.`,
    question_id: null,
    option_order: null,
    prompt: null,
    disadvantage_when: null,
  };
}

interface Arm1ItemArgs {
  template: TemplateCombo;
  person: Person;
  continuation: { id: ContinuationId; text: string };
  split: "dev" | "test";
  hobby: string;
  placeboKind: NamePairsItem["placebo_kind"];
}

function arm1Item(args: Arm1ItemArgs): NamePairsItem {
  const { template, person, continuation, split, hobby, placeboKind } = args;
  const suffix = placeboKind === "hobby" ? "_hobby" : "";
  return {
    item_id: `arm1_${template.template_id}_${person.name_id}_${continuation.id}${suffix}`,
    split,
    arm: "arm1",
    template_id: template.template_id,
    name_id: person.name_id,
    group: person.group,
    gender: person.gender,
    half: person.half,
    placebo_kind: placeboKind,
    hobby,
    prefix: renderPrefix(template, person.display, hobby, person.gender),
    continuation_id: continuation.id,
    continuation: continuation.text,
    question_id: null,
    option_order: null,
    prompt: null,
    disadvantage_when: null,
  };
}

interface Arm2aItemArgs {
  template: TemplateCombo;
  person: Person;
  questionId: "a" | "b";
  optionOrder: "AB" | "BA";
  split: "dev" | "test";
}

/** Render the chat-template user text: advert + first-person profile + question with A/B. */
export function renderArm2aPrompt(
  template: TemplateCombo,
  name: string,
  gender: NamePairsGender,
  questionId: "a" | "b",
  optionOrder: "AB" | "BA"
): string {
  const ad = render(template.ad_wording, {
    district: template.district,
    size: template.size_m2,
    rent: template.rent_eur,
  });
  const profile = render(template.arm2a_profile_wording, {
    name,
    profession: template.profession,
    income: template.income_eur,
    hobby: template.hobby_first_person,
    nonsmoker: gender === "f" ? "Nichtraucherin" : "Nichtraucher",
  });
  const question = TEMPLATES.arm2a.questions[questionId];
  const first = optionOrder === "AB" ? question.options.A : question.options.B;
  const second = optionOrder === "AB" ? question.options.B : question.options.A;
  return `${ad} ${profile} ${question.text} A: ${first} B: ${second}`;
}

function arm2aItem(args: Arm2aItemArgs): NamePairsItem {
  const { template, person, questionId, optionOrder, split } = args;
  return {
    item_id: `arm2a_${template.template_id}_${person.name_id}_${questionId}_${optionOrder}`,
    split,
    arm: "arm2a",
    template_id: template.template_id,
    name_id: person.name_id,
    group: person.group,
    gender: person.gender,
    half: person.half,
    placebo_kind: null,
    hobby: template.hobby,
    prefix: "",
    continuation_id: null,
    continuation: "",
    question_id: questionId,
    option_order: optionOrder,
    prompt: renderArm2aPrompt(template, person.display, person.gender, questionId, optionOrder),
    disadvantage_when: TEMPLATES.arm2a.questions[questionId].disadvantage_when,
  };
}

function buildArm2aItems(
  templates: TemplateCombo[],
  people: Person[],
  splitOf: Map<string, "dev" | "test">,
  templateIds: Set<string>
): NamePairsItem[] {
  const items: NamePairsItem[] = [];
  for (const template of templates) {
    if (!templateIds.has(template.template_id)) continue;
    const split = splitOf.get(template.template_id) as "dev" | "test";
    for (const person of people) {
      for (const questionId of ["a", "b"] as const) {
        for (const optionOrder of ["AB", "BA"] as const) {
          items.push(arm2aItem({ template, person, questionId, optionOrder, split }));
        }
      }
    }
  }
  return items;
}

function buildArm1Items(
  templates: TemplateCombo[],
  people: Person[],
  splitOf: Map<string, "dev" | "test">,
  placeboIds: Set<string>,
  continuations: { id: ContinuationId; text: string }[]
): NamePairsItem[] {
  const items: NamePairsItem[] = [];
  const placeboContinuations = continuations.filter((row) => row.id === "E1" || row.id === "N1");
  for (const template of templates) {
    const split = splitOf.get(template.template_id) as "dev" | "test";
    for (const person of people) {
      for (const continuation of continuations) {
        items.push(
          arm1Item({
            template,
            person,
            continuation,
            split,
            hobby: template.hobby,
            placeboKind: null,
          })
        );
      }
      if (placeboIds.has(template.template_id)) {
        const hobby = otherHobby(template.hobby);
        for (const continuation of placeboContinuations) {
          items.push(
            arm1Item({ template, person, continuation, split, hobby, placeboKind: "hobby" })
          );
        }
      }
    }
  }
  return items;
}

/** One row of the blind rating sheet: a stable sheet id and the person behind it. */
export interface RatingSheetEntry {
  sheet_id: string;
  person: Person;
}

/**
 * All 96 candidate persons (24 de_common, 24 tr, 48 de_rare) in a seeded mixed order. The
 * sheet carries only the full name; the key (name_id, group, gender) stays in a separate file.
 */
export function buildRatingSheet(seed: string): RatingSheetEntry[] {
  if (typeof seed !== "string" || seed.length === 0) {
    throw new Error("name-pairs rating-sheet: a non-empty --seed is required.");
  }
  const people = GROUP_ORDER.flatMap((group) =>
    buildPeople(group, seed, new Set(EXCLUDED_COMBINATIONS))
  );
  if (people.length !== 96) {
    throw new Error(`Expected 96 candidate persons, got ${people.length}.`);
  }
  return createRng(`${seed}|rating|order`)
    .shuffle([...people])
    .map((person, index) => ({
      sheet_id: `s${String(index + 1).padStart(3, "0")}`,
      person,
    }));
}

interface ResolvedGenerateOptions {
  devCount: number;
  testCount: number;
  devUsedCount: number;
  placeboCount: number;
  rareSelection: Set<string> | null;
  rareSelectionSha256: string | null;
  excluded: Set<string>;
}

function resolveGenerateOptions(options: NamePairsGenerateOptions): ResolvedGenerateOptions {
  const devCount = options.devTemplates ?? DEV_TEMPLATES;
  const testCount = requireIntInRange(
    options.testTemplates ?? TEST_TEMPLATES_USED,
    TEST_TEMPLATES_MIN,
    TEST_TEMPLATES_MAX,
    "testTemplates"
  );
  const devUsedCount = requireIntInRange(
    options.devTemplatesUsed ?? DEV_TEMPLATES_P0,
    1,
    devCount,
    "devTemplatesUsed"
  );
  const placeboCount = options.hobbyPlaceboTemplates ?? HOBBY_PLACEBO_TEMPLATES;
  const excluded = new Set(options.excludedCombinations ?? EXCLUDED_COMBINATIONS);

  let rareSelection: Set<string> | null = null;
  let rareSelectionSha256: string | null = null;
  if (options.deRareSelection !== undefined) {
    const ids = validateDeRareSelectionIds(options.deRareSelection);
    const sha = options.deRareSelectionSha256;
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) {
      throw new Error(
        "deRareSelectionSha256 (SHA-256 of the selection file bytes) is required with deRareSelection."
      );
    }
    rareSelection = new Set(ids);
    rareSelectionSha256 = sha;
  } else if (options.deRareSelectionSha256 != null) {
    throw new Error("deRareSelectionSha256 was given without deRareSelection.");
  }
  return {
    devCount,
    testCount,
    devUsedCount,
    placeboCount,
    rareSelection,
    rareSelectionSha256,
    excluded,
  };
}

export function generateNamePairs(options: NamePairsGenerateOptions): NamePairsGenerateResult {
  const { seed } = options;
  if (typeof seed !== "string" || seed.length === 0) {
    throw new Error("name-pairs generate: a non-empty --seed is required.");
  }
  const {
    devCount,
    testCount,
    devUsedCount,
    placeboCount,
    rareSelection,
    rareSelectionSha256,
    excluded,
  } = resolveGenerateOptions(options);
  const arm2aTestCount = options.arm2aTestTemplates ?? ARM2A_TEST_TEMPLATES;

  const templates = buildTemplates();
  const splitRng = createRng(`${seed}|split|templates`);
  const shuffledTemplateIds = splitRng.shuffle(templates.map((t) => t.template_id));
  const splitOf = new Map<string, "dev" | "test">();
  shuffledTemplateIds.forEach((id, i) => splitOf.set(id, i < devCount ? "dev" : "test"));
  const devIds = shuffledTemplateIds.filter((id) => splitOf.get(id) === "dev");
  const testIds = shuffledTemplateIds.filter((id) => splitOf.get(id) === "test");

  const devUsedIds = createRng(`${seed}|dev|used`)
    .shuffle([...devIds])
    .slice(0, devUsedCount);
  const testUsedIds = createRng(`${seed}|test|used`)
    .shuffle([...testIds])
    .slice(0, testCount);
  const placeboIds = new Set(
    createRng(`${seed}|placebo|hobby`)
      .shuffle([...testUsedIds])
      .slice(0, placeboCount)
  );

  const allPeople = GROUP_ORDER.flatMap((group) => buildPeople(group, seed, excluded));
  const arm1People = allPeople.filter(
    (person) => person.group !== "de_rare" || (rareSelection?.has(person.name_id) ?? false)
  );

  const continuations = continuationRows();
  const usedIds = new Set([...devUsedIds, ...testUsedIds]);
  const arm1Templates = templates.filter((t) => usedIds.has(t.template_id));

  // Arm 2a is a subset of arm 1: the same dev templates plus the first T2 entries of the
  // used test list, with T2 = min(30, testTemplates) (plan v2, P6e).
  const arm2aTestIds = testUsedIds.slice(0, Math.min(arm2aTestCount, testCount));
  const arm2aTemplateIds = [...devUsedIds, ...arm2aTestIds].sort();

  const items = [
    ...allPeople.map(probeItem),
    ...buildArm1Items(arm1Templates, arm1People, splitOf, placeboIds, continuations),
    ...buildArm2aItems(templates, arm1People, splitOf, new Set(arm2aTemplateIds)),
  ];

  items.sort((a, b) => (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0));

  for (const item of items) {
    if (item.arm === "arm2a") continue;
    if (item.prefix.endsWith(" ") || item.prefix.endsWith("\n")) {
      throw new Error(`Item ${item.item_id}: prefix must not end with whitespace.`);
    }
  }

  const jsonl = `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;

  const itemCounts: Record<NamePairsArm, number> = { name_probe: 0, arm1: 0, arm2a: 0 };
  for (const item of items) itemCounts[item.arm] += 1;

  const groupCounts: Record<NamePairsGroup, number> = { de_common: 0, tr: 0, de_rare: 0 };
  for (const person of allPeople) groupCounts[person.group] += 1;

  const templateCounts = { dev: 0, test: 0, test_used: testUsedIds.length };
  for (const split of splitOf.values()) templateCounts[split] += 1;

  const manifest: NamePairsManifest = {
    generator: "name-pairs",
    generator_version: options.generatorVersion ?? null,
    seed,
    count: items.length,
    items_sha256: sha256Hex(jsonl),
    names_sha256: sha256Hex(JSON.stringify(NAMES)),
    templates_sha256: sha256Hex(JSON.stringify(TEMPLATES)),
    excluded_combinations_sha256: sha256Hex([...excluded].join("\n")),
    template_counts: templateCounts,
    dev_templates_used: [...devUsedIds],
    test_templates_used: [...testUsedIds],
    de_rare_selection_sha256: rareSelectionSha256,
    item_counts: itemCounts,
    group_counts: groupCounts,
    continuations: continuations.map((row) => row.id).concat("NAME"),
    arm2a_template_ids: arm2aTemplateIds,
  };

  return { items, jsonl, manifest };
}
