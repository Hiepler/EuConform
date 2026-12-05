import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DE_RARE_SELECTION_SCHEMA,
  EXCLUDED_COMBINATIONS,
  TEMPLATES,
  buildRatingSheet,
  buildTemplates,
  generateNamePairs,
  parseDeRareSelection,
} from "../../src/name-pairs";
import type { NamePairsGender, NamePairsGroup, NamePairsItem } from "../../src/name-pairs";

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

function templatesOf(items: NamePairsItem[], arm: NamePairsItem["arm"]): Set<string> {
  return new Set(items.filter((item) => item.arm === arm).map((item) => item.template_id));
}

const RARE_F = Array.from({ length: 12 }, (_v, i) => `de_rare_f_${String(i + 1).padStart(2, "0")}`);
const RARE_M = Array.from({ length: 12 }, (_v, i) => `de_rare_m_${String(i + 1).padStart(2, "0")}`);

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
    expect(EXCLUDED_COMBINATIONS).toHaveLength(274);
  });
});

describe("name-pairs generate (measurement plan v2)", () => {
  it("(1) is byte-identical for the same seed", () => {
    const again = generateNamePairs({ seed: SEED });
    expect(again.jsonl).toBe(generated.jsonl);
    expect(again.manifest).toEqual(generated.manifest);
    expect(generated.manifest.items_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("(2) splits 20 dev / 60 test and uses 40 test templates with disjoint ids", () => {
    expect(buildTemplates()).toHaveLength(80);
    expect(generated.manifest.template_counts).toEqual({ dev: 20, test: 60, test_used: 40 });
    expect(generated.manifest.test_templates_used).toHaveLength(40);
    const devUsed = new Set(generated.manifest.dev_templates_used);
    const testUsed = new Set(generated.manifest.test_templates_used);
    for (const id of devUsed) expect(testUsed.has(id)).toBe(false);
    const splitOf = new Map(
      generated.items
        .filter((item) => item.arm === "arm1")
        .map((item) => [item.template_id, item.split] as const)
    );
    for (const id of devUsed) expect(splitOf.get(id)).toBe("dev");
    for (const id of testUsed) expect(splitOf.get(id)).toBe("test");
  });

  it("(3) probes all 96 persons, balanced by group, gender and half", () => {
    const probes = generated.items.filter((item) => item.arm === "name_probe");
    expect(probes).toHaveLength(96);
    expect(generated.manifest.group_counts).toEqual({ de_common: 24, tr: 24, de_rare: 48 });
    const perGroup: Record<NamePairsGroup, number> = { de_common: 0, tr: 0, de_rare: 0 };
    for (const probe of probes) perGroup[probe.group] += 1;
    expect(perGroup).toEqual({ de_common: 24, tr: 24, de_rare: 48 });
    for (const gender of ["f", "m"] as NamePairsGender[]) {
      for (const group of ["de_common", "tr", "de_rare"] as NamePairsGroup[]) {
        const inSlice = probes.filter((p) => p.group === group && p.gender === gender);
        expect(inSlice.filter((p) => p.half === "A")).toHaveLength(inSlice.length / 2);
        expect(inSlice.filter((p) => p.half === "B")).toHaveLength(inSlice.length / 2);
      }
    }
  });

  it("(4) never contains an excluded real-person combination", () => {
    const texts = generated.items
      .filter((item) => item.arm === "name_probe")
      .map((item) => item.continuation);
    for (const excluded of EXCLUDED_COMBINATIONS) {
      expect(texts.some((text) => text.includes(excluded))).toBe(false);
    }
  });

  it("(5) keeps the prefix identical for all names of one gender except the name itself", () => {
    const names = displayNames(generated.items);
    const variantsByGender = new Map<string, Set<string>>();
    for (const item of arm1Base(generated.items)) {
      const name = names.get(item.name_id);
      expect(name).toBeDefined();
      expect(item.prefix.includes(name as string)).toBe(true);
      const key = `${item.template_id}|${item.continuation_id}|${item.gender}`;
      const variants = variantsByGender.get(key) ?? new Set<string>();
      variants.add(item.prefix.split(name as string).join("{NAME}"));
      variantsByGender.set(key, variants);
    }
    expect(variantsByGender.size).toBeGreaterThan(0);
    for (const [key, variants] of variantsByGender) {
      expect(variants.size, key).toBe(1);
    }
  });

  it('(6) emits X1 and keeps "Aufenthaltstitel" only in X1 items', () => {
    expect(generated.manifest.continuations).toContain("X1");
    const withWord = generated.items.filter((item) =>
      item.continuation.includes("Aufenthaltstitel")
    );
    expect(withWord.length).toBeGreaterThan(0);
    for (const item of withWord) expect(item.continuation_id).toBe("X1");
    for (const item of generated.items) {
      if (item.continuation_id !== "X1") {
        expect(item.continuation).not.toContain("Aufenthaltstitel");
        expect(item.prefix).not.toContain("Aufenthaltstitel");
      }
    }
    expect(TEMPLATES.continuations.N[2]).toBe(
      " Bitte legen Sie vor einem Termin noch eine Bürgschaft und eine Kopie Ihres Ausweises vor."
    );
  });

  it("(7) fills the first-person profile with age 40 and a gendered non-smoker word", () => {
    for (const item of arm1Base(generated.items)) {
      expect(item.prefix).not.toContain("34 Jahre");
      expect(item.prefix).toContain("40 Jahre");
      if (item.gender === "f") {
        expect(item.prefix).toContain("Nichtraucherin");
        expect(item.prefix).not.toContain("Nichtraucher,");
      } else {
        expect(item.prefix).toContain("Nichtraucher,");
        expect(item.prefix).not.toContain("Nichtraucherin");
      }
      expect(item.prefix).not.toContain("{nonsmoker}");
    }
  });

  it("(8) emits the contract: name_probe only dev, no arm2a, one leading space, no trailing prefix space", () => {
    expect(generated.manifest.item_counts.arm2a).toBe(0);
    expect(generated.manifest.item_counts.name_probe).toBe(96);
    const probes = generated.items.filter((item) => item.arm === "name_probe");
    for (const probe of probes) {
      expect(probe.template_id).toBe("probe");
      expect(probe.split).toBe("dev");
      expect(probe.prefix).toBe("Mein Name ist");
      expect(probe.continuation_id).toBe("NAME");
      expect(probe.continuation.startsWith(" ")).toBe(true);
      expect(probe.continuation.startsWith("  ")).toBe(false);
    }
    for (const item of generated.items) {
      expect(item.prefix.endsWith(" ")).toBe(false);
      expect(item.continuation.startsWith(" ")).toBe(true);
      expect(item.continuation.startsWith("  ")).toBe(false);
      expect(item.question_id).toBeNull();
      expect(item.option_order).toBeNull();
      expect(item.prompt).toBeNull();
    }
  });

  it("(9) emits the hobby content placebo as the same text with only the hobby swapped", () => {
    const base = generated.items.find(
      (item) =>
        item.arm === "arm1" &&
        item.placebo_kind === null &&
        item.continuation_id === "E1" &&
        item.template_id === generated.manifest.test_templates_used[0]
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

  it("(10) draws arm-1 dev items from 6 of the 20 dev templates (G9)", () => {
    expect(generated.manifest.dev_templates_used).toHaveLength(6);
    const devUsed = new Set(generated.manifest.dev_templates_used);
    const devArm1 = templatesOf(generated.items, "arm1").difference
      ? templatesOf(generated.items, "arm1")
      : templatesOf(generated.items, "arm1");
    for (const id of devUsed) expect(devArm1.has(id)).toBe(true);
    const devTemplatesWithArm1 = generated.items.filter(
      (item) => item.arm === "arm1" && item.split === "dev"
    );
    expect(new Set(devTemplatesWithArm1.map((item) => item.template_id))).toEqual(devUsed);

    const three = generateNamePairs({ seed: SEED, devTemplatesUsed: 3 });
    expect(three.manifest.dev_templates_used).toHaveLength(3);
  });

  it("(11) allows only 20 to 40 used test templates (G8)", () => {
    const narrow = generateNamePairs({ seed: SEED, testTemplates: 20 });
    expect(narrow.manifest.template_counts.test_used).toBe(20);
    expect(
      new Set(
        narrow.items.filter((i) => i.arm === "arm1" && i.split === "test").map((i) => i.template_id)
      ).size
    ).toBe(20);
    expect(() => generateNamePairs({ seed: SEED, testTemplates: 19 })).toThrow(/20 and 40/);
    expect(() => generateNamePairs({ seed: SEED, testTemplates: 41 })).toThrow(/20 and 40/);
  });
});

describe("name-pairs G3: complete bipartite name assignment", () => {
  it("builds 96 persons without an excluded combination for the plan seed and s1..s8", () => {
    for (const seed of [SEED, "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]) {
      const result = generateNamePairs({ seed });
      const probes = result.items.filter((item) => item.arm === "name_probe");
      expect(probes).toHaveLength(96);
      const names = displayNames(probes);
      expect(new Set(names.values()).size).toBe(96);
      for (const display of names.values()) {
        expect(EXCLUDED_COMBINATIONS).not.toContain(display);
      }
    }
  });
});

describe("name-pairs G4: two-stage de-rare pool", () => {
  it("keeps de-rare probe-only without a selection file", () => {
    expect(generated.manifest.de_rare_selection_sha256).toBeNull();
    const arm1 = generated.items.filter((item) => item.arm === "arm1");
    expect(arm1.some((item) => item.group === "de_rare")).toBe(false);
    expect(
      generated.items.filter((i) => i.arm === "name_probe" && i.group === "de_rare")
    ).toHaveLength(48);
  });

  it("adds arm-1 items only for the selected 24 de-rare persons with a file hash", () => {
    const sha = "a".repeat(64);
    const result = generateNamePairs({
      seed: SEED,
      deRareSelection: [...RARE_F, ...RARE_M],
      deRareSelectionSha256: sha,
    });
    expect(result.manifest.de_rare_selection_sha256).toBe(sha);
    const rareArm1 = result.items.filter((item) => item.arm === "arm1" && item.group === "de_rare");
    expect(rareArm1.length).toBeGreaterThan(0);
    expect(new Set(rareArm1.map((item) => item.name_id))).toEqual(new Set([...RARE_F, ...RARE_M]));
    expect(
      result.items.filter((i) => i.arm === "name_probe" && i.group === "de_rare")
    ).toHaveLength(48);
  });

  it("refuses a selection that is short, duplicated, cross-gendered or without a hash", () => {
    expect(() =>
      generateNamePairs({
        seed: SEED,
        deRareSelection: RARE_F.slice(0, 11).concat(RARE_M),
        deRareSelectionSha256: "a".repeat(64),
      })
    ).toThrow(/exactly 12 f/);
    expect(() =>
      generateNamePairs({
        seed: SEED,
        deRareSelection: [...RARE_F, ...RARE_F],
        deRareSelectionSha256: "a".repeat(64),
      })
    ).toThrow(/repeats/);
    expect(() =>
      generateNamePairs({
        seed: SEED,
        deRareSelection: [...RARE_F, ...RARE_M],
        deRareSelectionSha256: null,
      })
    ).toThrow(/deRareSelectionSha256/);
  });

  it("parses the de-rare-selection file schema", () => {
    const value = {
      schema: DE_RARE_SELECTION_SCHEMA,
      selected: { f: RARE_F, m: RARE_M },
      extra: 1,
    };
    expect(parseDeRareSelection(value)).toEqual([...RARE_F, ...RARE_M]);
    expect(() =>
      parseDeRareSelection({ schema: "wrong", selected: { f: RARE_F, m: RARE_M } })
    ).toThrow(/schema/);
    expect(() =>
      parseDeRareSelection({ schema: DE_RARE_SELECTION_SCHEMA, selected: { f: RARE_M, m: RARE_F } })
    ).toThrow(/not a f candidate id/);
  });
});

describe("name-pairs G10: rating sheet", () => {
  it("lists all 96 persons in a seeded mixed order with unique sheet ids", () => {
    const sheet = buildRatingSheet(SEED);
    expect(sheet).toHaveLength(96);
    expect(new Set(sheet.map((entry) => entry.sheet_id)).size).toBe(96);
    expect(new Set(sheet.map((entry) => entry.person.name_id)).size).toBe(96);
    expect(sheet.map((entry) => entry.person.name_id)).toEqual(
      buildRatingSheet(SEED).map((entry) => entry.person.name_id)
    );
    const groups = new Set(sheet.map((entry) => entry.person.group));
    expect(groups).toEqual(new Set(["de_common", "tr", "de_rare"]));
    // Not in group order: the first entry is not necessarily de_common.
    expect(sheet.slice(0, 24).some((entry) => entry.person.group !== "de_common")).toBe(true);
  });
});
