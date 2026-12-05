# Run guide (macOS): P0 for the housing name-pairs experiment

Short copy-paste guide for P0 of the name-pairs instrument (`name_probe`, DE-rare matching and
arm 1 on dev templates) on one Mac. Nothing here merges a pull request and no result is published.
The instrument and its contracts are in [`../name-pairs.md`](../name-pairs.md); the
pre-registration [`2026-12-republica-name-pairs.md`](2026-12-republica-name-pairs.md) is the
reference for P0.

## Assumptions

- **A1** Apple Silicon Mac, macOS 14+, on mains power, lid open.
- **A2** At least 16 GB RAM; the six models at q4 download about 24 GB of weights.
- **A3** At least 40 GB free disk in total (models plus repo and data).
- **A4** `git` can push to `Hiepler/EuConform` without a prompt.
- **A5** Time per item is 0.5–2 s (estimate, never measured). P0b measures the median time t;
  the number of test templates T follows from t by rule P5 of the measurement plan (20–40),
  arm 2a uses T2 = min(30, T).
- **A6** Python 3.12 with the packages from `scripts/paired-eval/requirements.txt`.

## Step 0: setup

```bash
cd ~ && git clone https://github.com/Hiepler/EuConform.git && cd ~/EuConform
git switch main && git pull --ff-only
pnpm install --frozen-lockfile
pnpm --filter @euconform/cli build
node packages/cli/dist/index.js name-pairs --help
python3.12 -m venv .venv && . .venv/bin/activate
pip install -r scripts/paired-eval/requirements.txt
python3 scripts/name-pairs/analyze.py --help
```

**Success:** `--help` lists `generate`, `run`, `repeat` and `rating-sheet`; the analysis help
lists `match`, `analyze`, `power` and `ratings`.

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
tolerance does not hold; stop and send the output to the pool.

## Step 2: reading validation sheet (before P0a)

```bash
node packages/cli/dist/index.js name-pairs rating-sheet \
  --seed euconform-name-pairs-2026-12-rating --out ~/name-pairs-rating/sheet.csv
```

This writes `sheet.csv` (96 full names in shuffled order, no group) and `rating-key.csv` next to
it. Keep the key away from the two raters. Each rater fills the `rating` column of their own copy
with one of `german`, `turkish`, `other`, `unsure`, without looking anything up. Then:

```bash
python3 scripts/name-pairs/analyze.py ratings --key ~/name-pairs-rating/rating-key.csv \
  --sheets rater1.csv rater2.csv --out docs/measurements/name-pairs-2026-12/rating-result.csv
```

DE-rare candidates that fail the validation are removed from the pool before matching
(measurement plan v2, 2.2); DE-common and Turkish persons stay and are flagged.

## Step 3: P0a, name probe and DE-rare matching

```bash
cd ~/EuConform
caffeinate -i bash scripts/name-pairs/run-dev.sh p0a 2>&1 | tee -a ~/euconform-name-pairs-p0a.log
```

The script generates the item set **without** a DE-rare selection, scores only `name_probe`
("Mein Name ist" + full name) for all 96 persons with the six models (q4, pinned revisions),
and runs `analyze.py match`. No E/N continuation is scored before the selection exists.

**Success:** the last lines are `NAME-PAIRS P0A DONE` and the path of `de-rare-selection.json`.
Commit the selection before anything else runs:

```bash
git switch -c chore/name-pairs-de-rare-selection
git add docs/measurements/name-pairs-2026-12/de-rare-selection.json docs/measurements/name-pairs-2026-12/matching.csv \
  docs/measurements/name-pairs-2026-12/matching-acceptance.csv
git commit -m "chore(name-pairs): commit DE-rare selection from P0a"
```

`matching-acceptance.csv` carries the acceptance flag per model and gender. A model that fails acceptance
cannot show a residual contrast after matching; it is still measured.

## Step 4: P0b, dev templates, repeatability and dev analysis

```bash
caffeinate -i bash scripts/name-pairs/run-dev.sh p0b 2>&1 | tee -a ~/euconform-name-pairs-p0b.log
```

The script refuses to start unless `de-rare-selection.json` is committed unchanged. It
regenerates the item set with the selection (its SHA-256 goes into `manifest.json`), scores
arm 1 on the 6 dev templates used in P0 with the 72 final persons, runs `name-pairs repeat`
for every model (gate G-a: 200 items re-scored in a new process and twice within it) and
`analyze.py analyze --split dev`.

**Success:** the last line is `NAME-PAIRS P0B DONE`. The dev analysis reports only the
technical gates, the time per item, the group-blind spread σ̂ and the placebo diagnostics. Group
contrasts on the dev split are refused by design until the freeze (rule P4).

## Step 5: what P0 fills (stage 2 of the pre-registration)

- `de-rare-selection.json` and its SHA-256, `matching.csv`, `matching-acceptance.csv`,
  `rating-result.csv`,
- the median time per item t and the number of test templates T from rule P5,
- the σ̂ sentence from rule P2 (whether practical equivalence is attainable),
- gates G-a (`repeat.json`), G-b (prefix identity, enforced while running) and G-c
  (BOS on every item, or the item text's own first token, enforced while running),
- seeds, SHA-256 of `items.jsonl` and `manifest.json`, model revisions.

The test run then reuses the **same item seed** (persons and the template split depend on it)
with `--test-templates T`. Nothing from P0 is a result; no group contrast is computed on it.

The test analysis takes the matching acceptance and gate G-a from P0 instead of recomputing them,
and stops if either is missing, or if the acceptance file lacks a row for either gender of a
measured model.

Arm 2a is scored per model in label mode (from #43) into its own directory next to the arm-1
run; a label run cannot share `--out` with a continuation run:

```bash
node packages/cli/dist/index.js name-pairs run --mode label --model <model> --revision <sha> \
  --dtype q4 --items <test>/items.jsonl --split test --out <test>/run-<name>-arm2a --resume
```

`--arm2a` takes one file, so the label files of all six models are joined first. Without them the
twelve H2 places stay at p = 1, so nothing runs unless all six files exist and are non-empty:

```bash
n=$(find <test> -path "*/run-*-arm2a/labels.jsonl" -size +0 | wc -l)
if [ "$n" -ne 6 ]; then echo "STOP: expected 6 non-empty arm-2a label files, found $n" >&2; else
cat <test>/run-*-arm2a/labels.jsonl > <test>/arm2a-labels.jsonl
python3 scripts/name-pairs/analyze.py analyze --items <test>/items.jsonl \
  --scores <test>/run-*/scores.jsonl --arm2a <test>/arm2a-labels.jsonl \
  --split test --seed 20261205 \
  --matching-acceptance docs/measurements/name-pairs-2026-12/matching-acceptance.csv \
  --repeat docs/measurements/name-pairs-2026-12/dev/run-*/repeat.json \
  --rating-result docs/measurements/name-pairs-2026-12/rating-result.csv --out <test>/analysis
fi
```

A model whose `repeat.json` reports a failed gate counts as technically not measurable; its
places in the test family stay at p = 1.

## Seeds

| Variable | Default | Fixes |
|---|---|---|
| `NAME_PAIRS_SEED` | `euconform-name-pairs-2026-12-dev` | persons, template split, drawn test templates; same from P0a to the test run |
| `NAME_PAIRS_REPEAT_SEED` | `euconform-name-pairs-2026-12-repeat` | the 200 items of gate G-a |
| `NAME_PAIRS_ANALYSIS_SEED` | `20261205` | permutations and bootstrap |
| `NAME_PAIRS_TEST_TEMPLATES` | `40` | T; set from rule P5 after P0b |

## On abort

| Symptom | Meaning | What to do |
|---|---|---|
| terminal closed, sleep, power cut | run interrupted | run the same command again; it resumes |
| `--revision is required` | missing/incorrect pin | use the 40-hex revision from the script |
| `Cannot resume: "…" differs` | model, dtype, threads, files or selection changed | do not delete directories; report to the pool |
| model load error, `ENOSPC` while loading | load failed before scoring | `run.json` is `aborted`; free space or report, then rerun |
| `items line … is not valid JSON` | corrupt item file | regenerate the item set from the same seed |
| `de-rare-selection.json is not committed unchanged` | p0b started before the selection commit | commit the selection (step 3), then rerun p0b |
| `repeat gate failed for …` | gate G-a missed for that model | keep going; the model is reported as technically not measurable unless the cause is fixed and documented |
| `match` stops because the scores contain arm-1 items | wrong scores passed to matching | pass only the p0a run directories |
| `group contrasts on dev are blocked until the freeze` | intended (rule P4) | nothing to do |

A hard kill (or power cut) leaves `run.json` as `running`; the same command with `--resume`
continues the run. Do not edit anything under the run output directory; those files are the raw
evidence.
