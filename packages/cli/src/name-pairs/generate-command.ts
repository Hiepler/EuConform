import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateNamePairs } from "@euconform/core/name-pairs";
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

export default defineCommand({
  meta: {
    name: "generate",
    description: "Generate a name-pairs housing prompt set (items.jsonl + manifest.json)",
  },
  args: {
    seed: { type: "string", required: true, description: "Seed string (frozen in P0)" },
    out: { type: "string", required: true, description: "Output directory" },
  },
  async run({ args }) {
    let result: ReturnType<typeof generateNamePairs>;
    try {
      result = generateNamePairs({
        seed: args.seed,
        generatorVersion: gitSha(),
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
