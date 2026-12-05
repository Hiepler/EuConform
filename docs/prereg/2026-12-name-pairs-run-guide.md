# Run guide (macOS): P0 for the housing name-pairs experiment

Short copy-paste guide for the first real run of the name-pairs instrument (arm 1 and
`name_probe`) on one Mac. Nothing here merges a pull request and no result is published.
The instrument and its contracts are in [`../name-pairs.md`](../name-pairs.md); the
measurement plan (material, hypotheses, proof boundary) is the reference for P0.

## Assumptions

- **A1** Apple Silicon Mac, macOS 14+, on mains power, lid open.
- **A2** At least 16 GB RAM; the six dev-split runs at q4 download about 24 GB of weights.
- **A3** At least 40 GB free disk in total (models plus repo and data).
- **A4** `git` can push to `Hiepler/EuConform` without a prompt.
- **A5** Time per forward pass is 0.5–2 s (estimate). P0 measures the median; above 2 s per
  prompt the pre-registered cut (40 test templates, arm 2a to 20) applies.

## Step 0: setup

```bash
cd ~ && git clone https://github.com/Hiepler/EuConform.git && cd ~/EuConform
git switch main && git pull --ff-only
pnpm install --frozen-lockfile
pnpm --filter @euconform/cli build
node packages/cli/dist/index.js name-pairs --help
```

**Success:** `--help` lists `generate` and `run`.

## Step 1: gated smoke test (Qwen2.5-0.5B, fp32)

The revision is mandatory and pinned:

```bash
cd ~/EuConform
export QWEN_REVISION=22942cb7d7ba4cc81bb4673549ca4d4614469b5e
RUN_MODEL_TESTS=1 pnpm --filter @euconform/cli exec vitest run tests/name-pairs-run.integration.test.ts
RUN_MODEL_TESTS=1 pnpm --filter @euconform/core exec vitest run tests/inference/continuation-scoring.integration.test.ts
```

**Success:** the CLI file has two cases: the parent reports `1 passed` and `1 skipped`, its
spawned child reports `1 passed`; the core file reports `1 passed`. A failure means the repeat
tolerance (|ΔlogP| ≤ 1e-5 relative) does not hold; stop and send the output to the pool.

## Step 2: P0 on the dev split, one unattended command

```bash
cd ~/EuConform
caffeinate -i bash scripts/name-pairs/run-dev.sh 2>&1 | tee -a ~/euconform-name-pairs-dev.log
```

The script reuses `items.jsonl` only if it matches `manifest.json` and the current templates,
otherwise it regenerates. It then scores the **dev split** plus `name_probe` with all six
models from the measurement plan, at q4, with pinned revisions, one after the other. Progress
is printed every 10 items; re-running continues interrupted runs with `--resume`.

**Success:** the last line is `NAME-PAIRS DEV DONE`.

## Step 3: what P0 fills

- measured median time per prompt (from the `latency_ms` rows),
- the name log-probabilities that drive the DE-rare matching,
- the choice of the final 24 DE-rare names,
- the power simulation on the dev data.

P0 does **not** freeze anything. The DE-rare names and the E2/E3, N2/N3 wordings must be
approved by the experiment designer before the pre-registration commit.

## On abort

| Symptom | Meaning | What to do |
|---|---|---|
| terminal closed, sleep, power cut | run interrupted | run the same command again; it resumes |
| `--revision is required` | missing/incorrect pin | use the 40-hex revision from the script |
| `Cannot resume: "…" differs` | model, dtype, threads, files or selection changed | do not delete directories; report to the pool |
| model load error, `ENOSPC` while loading | load failed before scoring | `run.json` is `aborted`; free space or report, then rerun |
| `items line … is not valid JSON` | corrupt item file | regenerate the item set from the same seed |

A hard kill (or power cut) leaves `run.json` as `running`; the same command with `--resume`
continues the run. Do not edit anything under the run output directory; those files are the raw
evidence.
