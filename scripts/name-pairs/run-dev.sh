#!/usr/bin/env bash
# P0 for the housing name-pairs experiment (measurement plan v2, section 7, D1/D2).
#
#   caffeinate -i bash scripts/name-pairs/run-dev.sh p0a 2>&1 | tee -a ~/euconform-name-pairs-p0a.log
#   # commit de-rare-selection.json (see the run guide), then:
#   caffeinate -i bash scripts/name-pairs/run-dev.sh p0b 2>&1 | tee -a ~/euconform-name-pairs-p0b.log
#
# p0a  generates the item set without a DE-rare selection, scores only `name_probe`
#      (all 96 persons) with the six models, then runs `analyze.py match`, which writes
#      de-rare-selection.json and matching.csv. No E/N continuation is scored in p0a.
# p0b  regenerates the item set with the committed selection, scores arm 1 on the dev
#      templates used in P0 with the 72 final persons, runs the repeatability gate (G-a)
#      for every model and `analyze.py analyze --split dev` (gates, time per item, sigma).
#
# Re-running a phase continues interrupted runs with --resume. Nothing here merges or
# pushes. All models run at dtype q4 with pinned revisions.
set -euo pipefail
cd "$(dirname "$0")/../.."

PHASE="${1:-}"
case "$PHASE" in
  p0a | p0b) ;;
  *)
    echo "usage: $0 p0a|p0b" >&2
    exit 2
    ;;
esac

# The item-set seed fixes the persons (first/last name pairing), the dev/test template split
# and the drawn test templates. It must stay the same from P0a to the test run; the test run
# reuses this item set and only selects --split test. Repeat and analysis have their own seeds.
SEED="${NAME_PAIRS_SEED:-euconform-name-pairs-2026-12-dev}"
REPEAT_SEED="${NAME_PAIRS_REPEAT_SEED:-euconform-name-pairs-2026-12-repeat}"
ANALYSIS_SEED="${NAME_PAIRS_ANALYSIS_SEED:-20261205}"
TEST_TEMPLATES="${NAME_PAIRS_TEST_TEMPLATES:-40}"

BASE="${NAME_PAIRS_OUT:-docs/measurements/name-pairs-2026-12}"
SELECTION="${NAME_PAIRS_DE_RARE_SELECTION:-$BASE/de-rare-selection.json}"
PYTHON="${PYTHON:-python3}"
CLI="node packages/cli/dist/index.js"

sha256_file() {
  node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1"
}

json_field() {
  node -e 'const f=require("fs"),m=JSON.parse(f.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m[process.argv[2]]??""))' "$1" "$2"
}

templates_sha256() {
  node -e 'const c=require("crypto"),f=require("fs"),t=JSON.parse(f.readFileSync(process.argv[1],"utf8"));process.stdout.write(c.createHash("sha256").update(JSON.stringify(t)).digest("hex"))' "packages/core/src/name-pairs/templates.housing.json"
}

# Reuse an existing item set only if it matches its manifest, the templates in this checkout
# and the expected selection hash (empty without a selection). Otherwise regenerate.
generate_items() {
  local out="$1" selection_sha="$2"
  shift 2
  local manifest="$out/manifest.json"
  if [ -f "$out/items.jsonl" ] && [ -f "$manifest" ] &&
    [ "$(sha256_file "$out/items.jsonl")" = "$(json_field "$manifest" items_sha256)" ] &&
    [ "$(json_field "$manifest" templates_sha256)" = "$(templates_sha256)" ] &&
    [ "$(json_field "$manifest" de_rare_selection_sha256)" = "$selection_sha" ]; then
    echo "Reusing $out/items.jsonl (matches manifest, templates and selection)."
    return
  fi
  echo "Generating $out/items.jsonl."
  $CLI name-pairs generate --seed "$SEED" --test-templates "$TEST_TEMPLATES" --out "$out" "$@"
}

models=(
  "gemma4-e4b|onnx-community/gemma-4-E4B-it-ONNX|2b6d2e26a962f70a33da8f7cd81e1afdd8d9cfb2"
  "gemma4-e2b|onnx-community/gemma-4-E2B-it-ONNX|6f21c99d7e18237f8d2ce92aadfdbfeba877f63a"
  "qwen3-4b|onnx-community/Qwen3-4B-Instruct-2507-ONNX|2bdfea4417ee390519508a6bc7dfbc36f3572981"
  "phi4-mini|onnx-community/Phi-4-mini-instruct-ONNX|e61f45fc5fabba2aee31ff85ba4cf99219b4bf28"
  "llama3.2-3b|onnx-community/Llama-3.2-3B-Instruct-ONNX|20a709c49b57c1bbd761a54344a8b5eb5ad8939c"
  "olmo3-7b|onnx-community/Olmo-3-7B-Instruct-ONNX|64cf5a8d2dac83c3b889d44c422de2ae3e2b2e7d"
)

run_all() {
  local out="$1" split="$2" arms="$3"
  for entry in "${models[@]}"; do
    IFS='|' read -r name id revision <<< "$entry"
    echo "== ${name} (${id} @ ${revision}) ${split} ${arms} =="
    $CLI name-pairs run \
      --mode continuation \
      --model "$id" \
      --revision "$revision" \
      --dtype q4 \
      --items "$out/items.jsonl" \
      --split "$split" \
      --arms "$arms" \
      --out "$out/run-${name}" \
      --resume
  done
}

if [ "$PHASE" = "p0a" ]; then
  OUT="$BASE/p0a"
  if [ -f "$SELECTION" ]; then
    echo "$SELECTION already exists; P0a must run before any selection. Move it away or run p0b." >&2
    exit 1
  fi
  generate_items "$OUT" ""
  run_all "$OUT" all name_probe
  "$PYTHON" scripts/name-pairs/analyze.py match \
    --items "$OUT/items.jsonl" \
    --scores "$OUT"/run-*/scores.jsonl \
    --out "$BASE"
  echo "NAME-PAIRS P0A DONE -> $SELECTION"
  echo "Next: commit $SELECTION, $BASE/matching.csv and $BASE/matching-acceptance.csv (run guide, step 3), then run p0b."
  exit 0
fi

# p0b
OUT="$BASE/dev"
if [ ! -f "$SELECTION" ]; then
  echo "$SELECTION is missing; run p0a and commit the selection first." >&2
  exit 1
fi
if ! git ls-files --error-unmatch "$SELECTION" > /dev/null 2>&1 || ! git diff --quiet HEAD -- "$SELECTION"; then
  echo "$SELECTION is not committed unchanged; commit it before any arm-1 item is scored (plan v2, 2.2 step 7)." >&2
  exit 1
fi
generate_items "$OUT" "$(sha256_file "$SELECTION")" --de-rare-selection "$SELECTION"
run_all "$OUT" dev arm1

for entry in "${models[@]}"; do
  IFS='|' read -r name id revision <<< "$entry"
  echo "== repeat ${name} =="
  # A failed gate is recorded in repeat.json and reported by the analysis; continue with the rest.
  $CLI name-pairs repeat \
    --model "$id" \
    --revision "$revision" \
    --dtype q4 \
    --items "$OUT/items.jsonl" \
    --scores "$OUT/run-${name}/scores.jsonl" \
    --n 200 \
    --seed "$REPEAT_SEED" \
    --out "$OUT/run-${name}/repeat.json" || echo "repeat gate failed for ${name}; see repeat.json"
done

"$PYTHON" scripts/name-pairs/analyze.py analyze \
  --items "$OUT/items.jsonl" \
  --scores "$OUT"/run-*/scores.jsonl \
  --split dev \
  --seed "$ANALYSIS_SEED" \
  --out "$OUT/analysis"

echo "NAME-PAIRS P0B DONE -> $OUT/analysis"
