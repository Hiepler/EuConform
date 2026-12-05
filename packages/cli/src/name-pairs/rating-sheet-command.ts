import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { buildRatingSheet } from "@euconform/core/name-pairs";
import { defineCommand } from "citty";
import consola from "consola";
import { exitWithError } from "../utils/exit";

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.split('"').join('""')}"` : value;
}

export default defineCommand({
  meta: {
    name: "rating-sheet",
    description:
      "Write the blind human rating sheet (all 96 persons) and its separate key file (CSV)",
  },
  args: {
    seed: { type: "string", required: true, description: "Seed string (frozen in P0)" },
    out: { type: "string", required: true, description: "Path of the rating-sheet CSV" },
  },
  async run({ args }) {
    try {
      const entries = buildRatingSheet(args.seed);
      const sheetRows = ["sheet_id,full_name,rating"];
      const keyRows = ["sheet_id,name_id,group,gender,full_name"];
      for (const { sheet_id, person } of entries) {
        sheetRows.push(`${sheet_id},${csvCell(person.display)},`);
        keyRows.push(
          [sheet_id, person.name_id, person.group, person.gender, csvCell(person.display)].join(",")
        );
      }

      const outPath = resolve(args.out);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, `${sheetRows.join("\n")}\n`, "utf-8");
      const keyPath = join(dirname(outPath), "rating-key.csv");
      await writeFile(keyPath, `${keyRows.join("\n")}\n`, "utf-8");
      consola.success(`${entries.length} persons -> ${outPath} (key: ${keyPath})`);
    } catch (error) {
      exitWithError((error as Error).message);
    }
  },
});
