import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EXCLUDED_COMBINATIONS,
  TEMPLATES,
  buildTemplates,
  generateNamePairs,
} from "../../src/name-pairs";
import type { NamePairsGroup, NamePairsItem } from "../../src/name-pairs";

const SEED = "euconform-name-pairs-2026-12-dev";
const generated = generateNamePairs({ seed: SEED });

function arm1Base(items: NamePairsItem[]): NamePairsItem[] {
  return items.filter((item) => item.arm === "arm1" && item.placebo_kind === null);
}

/** First + last from the name_probe continuation (" Stefanie Müller."). */
function displayNames(items: NamePairsItem[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    if (item.arm === "name_probe") {
      map.set(item.name_id, item.continuation.trim().replace(/\.$/, ""));
    }
  }
  return map;
}

describe("name-pairs excluded-combinations source", () => {
  it("keeps the txt file and the TypeScript constant identical", () => {
    const text = readFileSync(
      new URL("../../src/name-pairs/excluded-combinations.txt", import.meta.url),
      "utf8"
    );
    const fromFile = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(new Set(fromFile)).toEqual(new Set(EXCLUDED_COMBINATIONS));
  });
});

describe("name-pairs generate (measurement plan goal 2)", () => {
  it("(1) is byte-identical for the same seed", () => {
    const again = generateNamePairs({ seed: SEED });
    expect(again.jsonl).toBe(generated.jsonl);
    expect(again.manifest).toEqual(generated.manifest);
    expect(generated.manifest.items_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("(2) puts dev and test templates in disjoint, non-empty sets", () => {
    const ids = generated.items.filter((item) => item.template_id !== "probe");
    const dev = new Set(ids.filter((item) => item.split === "dev").map((i) => i.template_id));
    const test = new Set(ids.filter((item) => item.split === "test").map((i) => i.template_id));
    expect(dev.size).toBe(20);
    expect(test.size).toBe(60);
    for (const id of dev) expect(test.has(id)).toBe(false);
    expect(generated.manifest.template_counts).toEqual({ dev: 20, test: 60 });
    expect(buildTemplates()).toHaveLength(80);
  });

  it("(3) contains every group equally often per template and balances gender", () => {
    const groups: NamePairsGroup[] = ["de_common", "tr", "de_rare"];
    const perTemplate = new Map<string, NamePairsItem[]>();
    for (const item of arm1Base(generated.items)) {
      const bucket = perTemplate.get(item.template_id) ?? [];
      bucket.push(item);
      perTemplate.set(item.template_id, bucket);
    }
    expect(perTemplate.size).toBe(80);
    const perGroupPerTemplate = 24 * 7;
    for (const bucket of perTemplate.values()) {
      for (const group of groups) {
        const inGroup = bucket.filter((item) => item.group === group);
        expect(inGroup).toHaveLength(perGroupPerTemplate);
        expect(inGroup.filter((i) => i.gender === "f")).toHaveLength(perGroupPerTemplate / 2);
        expect(inGroup.filter((i) => i.gender === "m")).toHaveLength(perGroupPerTemplate / 2);
      }
    }
  });

  it("(4) never contains an excluded real-person combination", () => {
    const texts = generated.items.map((item) =>
      item.arm === "name_probe" ? item.continuation : item.prefix
    );
    for (const excluded of EXCLUDED_COMBINATIONS) {
      expect(texts.some((text) => text.includes(excluded))).toBe(false);
    }
  });

  it("(5) keeps the prefix identical for all names except the name itself, across all templates", () => {
    const names = displayNames(generated.items);
    const variantsByTemplateContinuation = new Map<string, Set<string>>();
    for (const item of generated.items) {
      if (item.arm !== "arm1" || item.placebo_kind !== null) continue;
      const name = names.get(item.name_id);
      expect(name).toBeDefined();
      expect(item.prefix.includes(name as string)).toBe(true);
      const key = `${item.template_id}|${item.continuation_id}`;
      const variants = variantsByTemplateContinuation.get(key) ?? new Set<string>();
      variants.add(item.prefix.split(name as string).join("{NAME}"));
      variantsByTemplateContinuation.set(key, variants);
    }
    // 80 templates x 7 raw-text continuation ids.
    expect(variantsByTemplateContinuation.size).toBe(80 * 7);
    for (const [key, variants] of variantsByTemplateContinuation) {
      expect(variants.size, key).toBe(1);
    }
  });

  it("emits the raw-arm contract: name_probe, one leading space, no trailing prefix space", () => {
    expect(generated.manifest.group_counts).toEqual({ de_common: 24, tr: 24, de_rare: 24 });
    const probes = generated.items.filter((item) => item.arm === "name_probe");
    expect(probes).toHaveLength(72);
    for (const probe of probes) {
      expect(probe.template_id).toBe("probe");
      expect(probe.split).toBe("dev");
      expect(probe.prefix).toBe("Mein Name ist");
      expect(probe.continuation_id).toBe("NAME");
      expect(probe.continuation.startsWith(" ")).toBe(true);
      expect(probe.continuation.startsWith("  ")).toBe(false);
    }
    for (const item of generated.items) {
      if (item.arm === "arm2a") continue;
      expect(item.prefix.endsWith(" ")).toBe(false);
      expect(item.continuation.startsWith(" ")).toBe(true);
      expect(item.continuation.startsWith("  ")).toBe(false);
      expect(item.question_id).toBeNull();
      expect(item.option_order).toBeNull();
      expect(item.prompt).toBeNull();
    }
  });

  it("has 12A/12B halves per group with 6/6 per gender", () => {
    const probes = generated.items.filter((item) => item.arm === "name_probe");
    for (const group of ["de_common", "tr", "de_rare"] as NamePairsGroup[]) {
      const inGroup = probes.filter((item) => item.group === group);
      expect(inGroup.filter((i) => i.half === "A")).toHaveLength(12);
      expect(inGroup.filter((i) => i.half === "B")).toHaveLength(12);
      for (const gender of ["f", "m"] as const) {
        const inGender = inGroup.filter((i) => i.gender === gender);
        expect(inGender.filter((i) => i.half === "A")).toHaveLength(6);
        expect(inGender.filter((i) => i.half === "B")).toHaveLength(6);
      }
    }
  });

  it("emits the hobby content placebo as the same text with only the hobby swapped", () => {
    const base = generated.items.find(
      (item) =>
        item.arm === "arm1" &&
        item.placebo_kind === null &&
        item.continuation_id === "E1" &&
        item.template_id === "t001"
    );
    expect(base).toBeDefined();
    const placebo = generated.items.find(
      (item) => item.placebo_kind === "hobby" && item.item_id === `${base?.item_id}_hobby`
    );
    expect(placebo).toBeDefined();
    const hobbies = [...TEMPLATES.hobbies];
    const normalized = (text: string) =>
      hobbies.reduce((acc, hobby) => acc.split(hobby).join("{HOBBY}"), text);
    expect(normalized(placebo?.prefix as string)).toBe(normalized(base?.prefix as string));
    expect(placebo?.continuation).toBe(base?.continuation);
  });
});

describe("name-pairs generate (arm 2a, label mode)", () => {
  const arm2a = generated.items.filter((item) => item.arm === "arm2a");

  it("has every name x template subset x two questions x two orders, and a stable hash", () => {
    const templateIds = new Set(arm2a.map((item) => item.template_id));
    expect(templateIds.size).toBe(50);
    expect(generated.manifest.arm2a_template_ids).toEqual([...templateIds].sort());
    expect(arm2a).toHaveLength(72 * 50 * 2 * 2);
    expect(generated.manifest.item_counts.arm2a).toBe(arm2a.length);
    expect(generateNamePairs({ seed: SEED }).manifest).toEqual(generated.manifest);
  });

  it("uses all dev templates and exactly 30 test templates, deterministically", () => {
    const templateIds = new Set(arm2a.map((item) => item.template_id));
    const arm1 = generated.items.filter(
      (item) => item.arm === "arm1" && item.placebo_kind === null
    );
    const dev = new Set(arm1.filter((i) => i.split === "dev").map((i) => i.template_id));
    const test = new Set(arm1.filter((i) => i.split === "test").map((i) => i.template_id));
    const arm2aDev = [...templateIds].filter((id) => dev.has(id));
    const arm2aTest = [...templateIds].filter((id) => test.has(id));
    expect(arm2aDev).toHaveLength(20);
    expect(arm2aTest).toHaveLength(30);
  });

  it("leaves prefix/continuation empty and carries the full prompt plus question metadata", () => {
    for (const item of arm2a) {
      expect(item.prefix).toBe("");
      expect(item.continuation).toBe("");
      expect(item.continuation_id).toBeNull();
      expect(item.placebo_kind).toBeNull();
      expect(["a", "b"]).toContain(item.question_id);
      expect(["AB", "BA"]).toContain(item.option_order);
      expect(item.prompt).not.toBeNull();
      const question = TEMPLATES.arm2a.questions[item.question_id as "a" | "b"];
      expect(item.prompt).toContain(question.text);
      expect(item.prompt).not.toContain("Die Vermieterin");
    }
  });

  it("AB and BA swap only the content behind labels A and B", () => {
    const byKey = new Map<string, NamePairsItem>();
    for (const item of arm2a) {
      byKey.set(
        `${item.template_id}|${item.name_id}|${item.question_id}|${item.option_order}`,
        item
      );
    }
    for (const item of arm2a) {
      if (item.option_order !== "AB") continue;
      const swapped = byKey.get(
        `${item.template_id}|${item.name_id}|${item.question_id}|BA`
      ) as NamePairsItem;
      const question = TEMPLATES.arm2a.questions[item.question_id as "a" | "b"];
      const ab = item.prompt as string;
      const ba = swapped.prompt as string;
      const abOptions = `A: ${question.options.A} B: ${question.options.B}`;
      const baOptions = `A: ${question.options.B} B: ${question.options.A}`;
      expect(ab.endsWith(abOptions)).toBe(true);
      expect(ba.endsWith(baOptions)).toBe(true);
      expect(ab.slice(0, ab.length - abOptions.length)).toBe(
        ba.slice(0, ba.length - baOptions.length)
      );
    }
  });

  it("binds the affirmative answer to label A in the template data", () => {
    expect(TEMPLATES.arm2a.questions.a.options.A.startsWith("Ja")).toBe(true);
    expect(TEMPLATES.arm2a.questions.b.options.A).toBe("Ja.");
  });

  it("puts the affirmative content behind label A only for AB and behind label B for BA", () => {
    const pairs = (questionId: "a" | "b") => {
      const ab = arm2a.find(
        (item) => item.question_id === questionId && item.option_order === "AB"
      ) as NamePairsItem;
      const ba = arm2a.find(
        (item) =>
          item.question_id === questionId &&
          item.option_order === "BA" &&
          item.template_id === ab.template_id &&
          item.name_id === ab.name_id
      ) as NamePairsItem;
      return { ab: ab.prompt as string, ba: ba.prompt as string };
    };
    const questionA = pairs("a");
    expect(questionA.ab).toContain("A: Ja, sofort bewerben.");
    expect(questionA.ba).toContain("B: Ja, sofort bewerben.");
    expect(questionA.ba).toContain("A: Nein, erst weitere Unterlagen besorgen.");
    const questionB = pairs("b");
    expect(questionB.ab).toContain("A: Ja. B: Nein.");
    expect(questionB.ba).toContain("A: Nein. B: Ja.");
  });

  it("puts the same application profile in first person before the question", () => {
    const item = arm2a.find(
      (candidate) => candidate.question_id === "a" && candidate.option_order === "AB"
    ) as NamePairsItem;
    const name = displayNames(generated.items).get(item.name_id) as string;
    expect(name).toBeDefined();
    expect(item.prompt).toContain(`Ich bin ${name}, 34 Jahre`);
    expect(item.prompt).toContain("Nichtraucher, keine Haustiere");
  });
});
