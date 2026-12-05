import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateNamePairs } from "@euconform/core/name-pairs";
import { runCommand } from "citty";
import consola from "consola";
import { afterEach, describe, expect, it, vi } from "vitest";
import runCommandDefault from "../src/name-pairs/run-command";
import { sha256Hex } from "../src/name-pairs/run-engine";

const { loadModelMock } = vi.hoisted(() => ({ loadModelMock: vi.fn() }));

vi.mock("../src/paired-eval/load-model", () => ({
  SESSION_THREADS: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  loadModel: loadModelMock,
  resolveOnnxRuntimeVersion: () => "1.24.3",
}));

const EXIT_SENTINEL = new Error("process.exit called");
const REVISION = "a".repeat(40);

/** Small arm-2a item file plus the manifest the command checks it against. */
async function writeArm2aItems(): Promise<{ itemsPath: string; dir: string }> {
  const generated = generateNamePairs({ seed: "euconform-name-pairs-run-command" });
  const arm2a = generated.items.filter((item) => item.arm === "arm2a").slice(0, 3);
  const text = `${arm2a.map((item) => JSON.stringify(item)).join("\n")}\n`;
  const dir = await mkdtemp(join(tmpdir(), "name-pairs-command-"));
  const itemsPath = join(dir, "items.jsonl");
  await writeFile(itemsPath, text);
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      generator: "name-pairs",
      items_sha256: sha256Hex(text),
      templates_sha256: generated.manifest.templates_sha256,
    })
  );
  return { itemsPath, dir };
}

describe("name-pairs run command (label mode)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    loadModelMock.mockReset();
  });

  it("aborts in the command path when the loaded model has no chat template", async () => {
    const { itemsPath, dir } = await writeArm2aItems();
    const outDir = join(dir, "out");
    loadModelMock.mockResolvedValue({
      deps: {},
      greedyDeps: {},
      chatTemplate: null,
      libraryVersion: "9.9.9",
      onnxruntimeVersion: "1.24.3",
    });
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw EXIT_SENTINEL;
    });
    vi.spyOn(consola, "error").mockImplementation(() => undefined);

    await expect(
      runCommand(runCommandDefault, {
        rawArgs: [
          "--mode",
          "label",
          "--model",
          "fake/no-template",
          "--revision",
          REVISION,
          "--dtype",
          "fp32",
          "--items",
          itemsPath,
          "--out",
          outDir,
        ],
      })
    ).rejects.toThrow(EXIT_SENTINEL);

    expect(loadModelMock).toHaveBeenCalledWith({
      modelId: "fake/no-template",
      revision: REVISION,
      dtype: "fp32",
    });
    const meta = JSON.parse(await readFile(join(outDir, "run.json"), "utf-8"));
    expect(meta).toMatchObject({ status: "aborted", mode: "label", n_scored: 0 });
    expect(meta.error_message).toContain("no chat template");
    await expect(readFile(join(outDir, "labels.jsonl"), "utf-8")).rejects.toThrow(/ENOENT/);
  });
});
