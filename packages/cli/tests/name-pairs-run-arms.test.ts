import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateNamePairs } from "@euconform/core/name-pairs";
import { runCommand } from "citty";
import consola from "consola";
import { afterEach, describe, expect, it, vi } from "vitest";
import runCommandDefault, { parseArms } from "../src/name-pairs/run-command";
import { sha256Hex } from "../src/name-pairs/run-engine";

const { loadModelMock } = vi.hoisted(() => ({ loadModelMock: vi.fn() }));

vi.mock("../src/paired-eval/load-model", () => ({
  SESSION_THREADS: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  loadModel: loadModelMock,
  resolveOnnxRuntimeVersion: () => "1.24.3",
}));

const EXIT_SENTINEL = new Error("process.exit called");
const REVISION = "a".repeat(40);

async function writeContinuationItems(): Promise<{ itemsPath: string; dir: string }> {
  const generated = generateNamePairs({ seed: "euconform-name-pairs-arms" });
  const dev = generated.items.filter((item) => item.split === "dev");
  const selected = [
    ...dev.filter((item) => item.arm === "arm1").slice(0, 2),
    ...dev.filter((item) => item.arm === "name_probe").slice(0, 2),
  ];
  const text = `${selected.map((item) => JSON.stringify(item)).join("\n")}\n`;
  const dir = await mkdtemp(join(tmpdir(), "name-pairs-arms-"));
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

const baseArgs = (itemsPath: string, outDir: string) => [
  "--model",
  "fake/model",
  "--revision",
  REVISION,
  "--dtype",
  "fp32",
  "--items",
  itemsPath,
  "--out",
  outDir,
];

describe("name-pairs run command (--arms)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    loadModelMock.mockReset();
  });

  it("parses arm lists and rejects unknown arms", () => {
    expect(parseArms(undefined)).toEqual(["arm1", "name_probe"]);
    expect(parseArms("name_probe")).toEqual(["name_probe"]);
    expect(parseArms("arm1, name_probe")).toEqual(["arm1", "name_probe"]);
    expect(parseArms("arm2a", "label")).toEqual(["arm2a"]);
    expect(() => parseArms("arm9")).toThrow(/--arms must be/);
    expect(parseArms("arm1,")).toEqual(["arm1"]);
    expect(() => parseArms("")).toThrow(/at least one/);
    expect(() => parseArms("arm1", "label")).toThrow(/--arms must be/);
  });

  it("records the default arms and a narrowed --arms selection in run.json", async () => {
    const { itemsPath, dir } = await writeContinuationItems();
    loadModelMock.mockRejectedValue(new Error("model failed"));
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw EXIT_SENTINEL;
    });
    vi.spyOn(consola, "error").mockImplementation(() => undefined);

    const defaultOut = join(dir, "out-default");
    await expect(
      runCommand(runCommandDefault, { rawArgs: baseArgs(itemsPath, defaultOut) })
    ).rejects.toThrow(EXIT_SENTINEL);
    expect(JSON.parse(await readFile(join(defaultOut, "run.json"), "utf-8")).arms).toEqual([
      "arm1",
      "name_probe",
    ]);

    const probeOut = join(dir, "out-probe");
    await expect(
      runCommand(runCommandDefault, {
        rawArgs: [...baseArgs(itemsPath, probeOut), "--arms", "name_probe"],
      })
    ).rejects.toThrow(EXIT_SENTINEL);
    expect(JSON.parse(await readFile(join(probeOut, "run.json"), "utf-8")).arms).toEqual([
      "name_probe",
    ]);
  });

  it("fails on an unknown --arms value before loading the model", async () => {
    const { itemsPath, dir } = await writeContinuationItems();
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw EXIT_SENTINEL;
    });
    vi.spyOn(consola, "error").mockImplementation(() => undefined);

    await expect(
      runCommand(runCommandDefault, {
        rawArgs: [...baseArgs(itemsPath, join(dir, "out")), "--arms", "arm1,arm9"],
      })
    ).rejects.toThrow(EXIT_SENTINEL);
    expect(loadModelMock).not.toHaveBeenCalled();
  });
});
