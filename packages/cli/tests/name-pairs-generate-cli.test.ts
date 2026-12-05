import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runCommand } from "citty";
import consola from "consola";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import generateCommand from "../src/name-pairs/generate-command";
import ratingSheetCommand from "../src/name-pairs/rating-sheet-command";

const DIR = resolve(import.meta.dirname, "../.tmp-test-name-pairs-cli");
const SEED = "euconform-name-pairs-2026-12-dev";

beforeAll(async () => {
  await rm(DIR, { recursive: true, force: true });
  await mkdir(DIR, { recursive: true });
  vi.spyOn(consola, "success").mockImplementation(() => {});
  vi.spyOn(consola, "info").mockImplementation(() => {});
});

afterAll(async () => {
  await rm(DIR, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("name-pairs generate CLI", () => {
  it("writes items and a manifest with a pinned de-rare selection hash", async () => {
    const out = resolve(DIR, "with-selection");
    const selectionPath = resolve(DIR, "de-rare-selection.json");
    await writeFile(
      selectionPath,
      JSON.stringify({
        schema: "euconform.name-pairs.de-rare-selection/v1",
        selected: {
          f: Array.from({ length: 12 }, (_v, i) => `de_rare_f_${String(i + 1).padStart(2, "0")}`),
          m: Array.from({ length: 12 }, (_v, i) => `de_rare_m_${String(i + 1).padStart(2, "0")}`),
        },
      })
    );
    await runCommand(generateCommand, {
      rawArgs: ["--seed", SEED, "--out", out, "--de-rare-selection", selectionPath],
    });
    const manifest = JSON.parse(await readFile(resolve(out, "manifest.json"), "utf8"));
    expect(manifest.de_rare_selection_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.item_counts.arm1).toBeGreaterThan(0);
  });

  it("refuses an unsupported --test-templates value", async () => {
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(consola, "error").mockImplementation(() => {});
    await expect(
      runCommand(generateCommand, {
        rawArgs: ["--seed", SEED, "--out", resolve(DIR, "bad"), "--test-templates", "99"],
      })
    ).rejects.toThrow(/exit/);
  });
});

describe("name-pairs rating-sheet CLI", () => {
  it("writes a blind sheet and a separate key with 96 persons", async () => {
    const out = resolve(DIR, "sheet", "rating-sheet.csv");
    await runCommand(ratingSheetCommand, { rawArgs: ["--seed", SEED, "--out", out] });
    const sheetText = await readFile(out, "utf8");
    const keyText = await readFile(resolve(DIR, "sheet", "rating-key.csv"), "utf8");
    const sheet = sheetText.trimEnd().split("\n");
    const key = keyText.trimEnd().split("\n");
    expect(sheet[0]).toBe("sheet_id,full_name,rating");
    expect(sheet).toHaveLength(97);
    expect(key[0]).toBe("sheet_id,name_id,group,gender,full_name");
    expect(key).toHaveLength(97);
    for (const line of sheet.slice(1)) {
      expect(line.split(",")).toHaveLength(3);
      expect(line.endsWith(",")).toBe(true);
    }
    expect(sheetText).not.toContain("de_rare");
    expect(keyText).toContain("de_rare");
  });
});
