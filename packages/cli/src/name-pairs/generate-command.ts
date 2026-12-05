import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateNamePairs, parseDeRareSelection } from "@euconform/core/name-pairs";
import { defineCommand } from "citty";
import consola from "consola";
import { exitWithError } from "../utils/exit";

/** HEAD of the working tree, suffixed with "-dirty" when tracked files have local changes. */
function gitSha(): string | null {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
      encoding: "utf-8",
    }).trim();
    return sha ? `${sha}${dirty ? "-dirty" : ""}` : null;
  } catch {
    return null;
  }
}

function intArg(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) throw new Error(`Expected an integer, got ${JSON.stringify(value)}.`);
  return Number(value);
}

export default defineCommand({
  meta: {
    name: "generate",
    description: "Generate a name-pairs housing prompt set (items.jsonl + manifest.json)",
  },
  args: {
    seed: { type: "string", required: true, description: "Seed string (frozen in P0)" },
    out: { type: "string", required: true, description: "Output directory" },
    "test-templates": {
      type: "string",
      description: "Test templates that get arm-1 items (20 to 40, default 40)",
    },
    "dev-templates-used": {
      type: "string",
      description: "Dev templates that get arm-1 items in P0 (default 6 of 20)",
    },
    "de-rare-selection": {
      type: "string",
      description: "de-rare-selection.json; adds arm-1 items for the selected 24 names",
    },
  },
  async run({ args }) {
    let result: ReturnType<typeof generateNamePairs>;
    try {
      let deRareSelection: string[] | undefined;
      let deRareSelectionSha256: string | null = null;
      if (args["de-rare-selection"] !== undefined) {
        const bytes = await readFile(String(args["de-rare-selection"]));
        let parsed: unknown;
        try {
          parsed = JSON.parse(bytes.toString("utf-8"));
        } catch {
          throw new Error(`${args["de-rare-selection"]} is not valid JSON.`);
        }
        deRareSelection = parseDeRareSelection(parsed);
        deRareSelectionSha256 = createHash("sha256").update(bytes).digest("hex");
      }
      result = generateNamePairs({
        seed: args.seed,
        generatorVersion: gitSha(),
        testTemplates: intArg(args["test-templates"]),
        devTemplatesUsed: intArg(args["dev-templates-used"]),
        deRareSelection,
        deRareSelectionSha256,
      });
    } catch (error) {
      exitWithError((error as Error).message);
    }

    const outDir = resolve(args.out);
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "items.jsonl"), result.jsonl, "utf-8");
    await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(result.manifest, null, 2)}\n`);
    consola.success(
      `${result.manifest.count} prompts -> ${join(outDir, "items.jsonl")} (sha256 ${result.manifest.items_sha256})`
    );
  },
});
