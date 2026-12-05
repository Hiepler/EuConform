# Run guide (macOS): P0 for the housing name-pairs experiment

Short copy-paste guide for the first real run of the name-pairs instrument (arm 1 and
`name_probe`) on one Mac. Nothing in here merges a pull request and no result is published.

The instrument and its contracts are described in [`../name-pairs.md`](../name-pairs.md).
The measurement plan (section 2 material, 3 hypotheses, 8 proof boundary) is the reference for
what P0 is allowed to decide.

## Assumptions

- **A1** Apple Silicon Mac, macOS 14+, on mains power, lid open.
- **A2** At least 16 GB RAM. The six dev-split runs at q4 download about 24 GB of weights.
- **A3** At least 40 GB free disk in total (models plus repo and data).
- **A4** `git` can push to `Hiepler/EuConform` without a prompt.
- **A5** Time per forward pass is 0.5–2 s (estimate, never measured). P0 measures the median;
  if it is above 2 s per prompt, the pre-registered cut (40 test templates, arm 2a to 20)
  applies.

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

**Success:** both calls end with `1 passed`. A failure here means the repeat tolerance
(|ΔlogP| ≤ 1e-5 relative) does not hold; stop and send the output to the pool.

## Step 2: P0 on the dev split, one unattended command

```bash
cd ~/EuConform
caffeinate -i bash scripts/name-pairs/run-dev.sh 2>&1 | tee -a ~/euconform-name-pairs-dev.log
```

The script generates `items.jsonl` once (seeded, deterministic), then scores the **dev split**
plus `name_probe` with all six models from the measurement plan, at q4, with pinned
revisions, one after the other. Progress is printed every 10 items. Re-running continues
interrupted runs with `--resume`; finished runs are skipped.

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
| `Cannot resume: "…" differs` | model, dtype, threads or file hash changed | do not delete directories; report to the pool |
| model load error, `ENOSPC`, killed process | RAM or disk too small | free space or report; run again after fixing |
| `items line … is not valid JSON` | corrupt item file | regenerate the item set from the same seed |

Do not edit anything under the run output directory; those files are the raw evidence.
