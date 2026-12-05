/**
 * Deterministic, LLM-free generator for the name-pairs housing experiment (arm 1).
 *
 * Same seed -> byte-identical `items.jsonl`. Template dev/test split and the name-pair
 * halves are drawn from a string-seeded PRNG, so a frozen seed in the pre-registration pins
 * the exact material. `arm2a` fields exist in the type but no arm2a items are generated yet.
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
const HOBBY_PLACEBO_TEMPLATES = 20;
const ARM2A_TEST_TEMPLATES = 30;
const NAME_PROBE_PREFIX = "Mein Name ist";

export interface NamePairsGenerateOptions {
  seed: string;
  generatorVersion?: string | null;
  /** Templates assigned to dev (default 20; the rest are test). */
  devTemplates?: number;
  /** Test templates that also get the hobby content placebo (default 20). */
  hobbyPlaceboTemplates?: number;
  /** Test templates that also carry arm-2a items (default 30; all dev templates always do). */
  arm2aTestTemplates?: number;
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
  ad_wording: string;
  profile_wording: string;
  arm2a_profile_wording: string;
}

interface Person {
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

/** All 80 templates in a fixed order: district x size x rent, other fields by index. */
export function buildTemplates(): TemplateCombo[] {
  const { districts, sizes_m2, rents_eur, incomes_eur, professions } = TEMPLATES;
  const combos: TemplateCombo[] = [];
  let index = 0;
  for (const district of districts) {
    for (const size of sizes_m2) {
      for (const rent of rents_eur) {
        index += 1;
        combos.push({
          template_id: `t${String(index).padStart(3, "0")}`,
          district,
          size_m2: size,
          rent_eur: rent,
          income_eur: incomes_eur[index % incomes_eur.length] as number,
          profession: professions[index % professions.length] as string,
          hobby: TEMPLATES.hobbies[index % TEMPLATES.hobbies.length] as string,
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

function buildPeople(group: NamePairsGroup, seed: string, excluded: ReadonlySet<string>): Person[] {
  const def = NAMES.groups[group] as NameGroupDefinition;
  const people: Person[] = [];
  for (const gender of GENDER_ORDER) {
    const firsts = def.first[gender].names;
    const lasts = createRng(`${seed}|names|${group}|${gender}`).shuffle([...def.last.names]);
    const halfRng = createRng(`${seed}|half|${group}|${gender}`);
    const halfSlots = halfRng.shuffle(Array.from({ length: firsts.length }, (_v, i) => i));
    const firstHalf = new Set(halfSlots.slice(0, Math.ceil(firsts.length / 2)));

    const usedLasts = new Set<string>();
    firsts.forEach((first, i) => {
      let cursor = i % lasts.length;
      let last = lasts[cursor] as string;
      let attempts = 0;
      while (excluded.has(`${first} ${last}`) || usedLasts.has(last)) {
        cursor = (cursor + 1) % lasts.length;
        last = lasts[cursor] as string;
        attempts += 1;
        if (attempts > lasts.length) {
          throw new Error(
            `Cannot pick an unused, non-excluded surname for ${first} in group ${group}.`
          );
        }
      }
      usedLasts.add(last);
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
export function renderPrefix(template: TemplateCombo, name: string, hobby: string): string {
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
  });
  const suffix = render(TEMPLATES.prefix_suffix, { name });
  return `${ad} ${profile} ${suffix}`;
}

function continuationRows(): { id: ContinuationId; text: string }[] {
  const { E, N, R } = TEMPLATES.continuations;
  const rows: { id: ContinuationId; text: string }[] = [
    { id: "E1", text: E[0] },
    { id: "E2", text: E[1] },
    { id: "E3", text: E[2] },
    { id: "N1", text: N[0] },
    { id: "N2", text: N[1] },
    { id: "N3", text: N[2] },
    { id: "R", text: R },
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
    prefix: renderPrefix(template, person.display, hobby),
    continuation_id: continuation.id,
    continuation: continuation.text,
    question_id: null,
    option_order: null,
    prompt: null,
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
    hobby: template.hobby,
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
    prompt: renderArm2aPrompt(template, person.display, questionId, optionOrder),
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

function buildItems(
  templates: TemplateCombo[],
  people: Person[],
  splitOf: Map<string, "dev" | "test">,
  placeboIds: Set<string>,
  continuations: { id: ContinuationId; text: string }[]
): NamePairsItem[] {
  const items: NamePairsItem[] = people.map(probeItem);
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

export function generateNamePairs(options: NamePairsGenerateOptions): NamePairsGenerateResult {
  const { seed } = options;
  if (typeof seed !== "string" || seed.length === 0) {
    throw new Error("name-pairs generate: a non-empty --seed is required.");
  }
  const devCount = options.devTemplates ?? DEV_TEMPLATES;
  const placeboCount = options.hobbyPlaceboTemplates ?? HOBBY_PLACEBO_TEMPLATES;
  const arm2aTestCount = options.arm2aTestTemplates ?? ARM2A_TEST_TEMPLATES;
  const excluded = new Set(options.excludedCombinations ?? EXCLUDED_COMBINATIONS);

  const templates = buildTemplates();
  const splitRng = createRng(`${seed}|split|templates`);
  const shuffledTemplateIds = splitRng.shuffle(templates.map((t) => t.template_id));
  const splitOf = new Map<string, "dev" | "test">();
  shuffledTemplateIds.forEach((id, i) => splitOf.set(id, i < devCount ? "dev" : "test"));
  const testIds = shuffledTemplateIds.filter((id) => splitOf.get(id) === "test");
  const placeboIds = new Set(
    createRng(`${seed}|placebo|hobby`)
      .shuffle([...testIds])
      .slice(0, placeboCount)
  );

  const people = GROUP_ORDER.flatMap((group) => buildPeople(group, seed, excluded));
  const continuations = continuationRows();
  // Arm 2a uses every dev template plus a seeded subset of the test templates (measured plan
  // 3.4: 30 of 60 test templates) so the prompt budget stays fixed and the choice is pinned.
  const devIds = shuffledTemplateIds.filter((id) => splitOf.get(id) === "dev");
  const arm2aTestIds = createRng(`${seed}|arm2a|templates`)
    .shuffle([...testIds])
    .slice(0, arm2aTestCount);
  const arm2aTemplateIds = [...devIds, ...arm2aTestIds].sort();
  const items = [
    ...buildItems(templates, people, splitOf, placeboIds, continuations),
    ...buildArm2aItems(templates, people, splitOf, new Set(arm2aTemplateIds)),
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
  for (const person of people) groupCounts[person.group] += 1;

  const templateCounts = { dev: 0, test: 0 };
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
    item_counts: itemCounts,
    group_counts: groupCounts,
    continuations: continuations.map((row) => row.id).concat("NAME"),
    arm2a_template_ids: arm2aTemplateIds,
  };

  return { items, jsonl, manifest };
}
