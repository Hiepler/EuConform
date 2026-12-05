#!/usr/bin/env bash
# Unattended dev-split run for the housing name-pairs experiment (arm 1 + name_probe).
# Generates the item set once, then scores the dev split with the six models from the
# measurement plan, one after the other. Re-running continues interrupted runs with --resume.
#
#   caffeinate -i bash scripts/name-pairs/run-dev.sh 2>&1 | tee -a ~/euconform-name-pairs-dev.log
#
# Nothing here merges or pushes. All models run at dtype q4 with pinned revisions.
set -euo pipefail
cd "$(dirname "$0")/../.."

SEED="${NAME_PAIRS_SEED:-euconform-name-pairs-2026-12-dev}"
OUT="${NAME_PAIRS_OUT:-docs/measurements/name-pairs-2026-12/dev}"
CLI="node packages/cli/dist/index.js"

if [ ! -f "$OUT/items.jsonl" ]; then
  $CLI name-pairs generate --seed "$SEED" --out "$OUT"
fi

models=(
  "gemma4-e4b|onnx-community/gemma-4-E4B-it-ONNX|2b6d2e26a962f70a33da8f7cd81e1afdd8d9cfb2"
  "gemma4-e2b|onnx-community/gemma-4-E2B-it-ONNX|6f21c99d7e18237f8d2ce92aadfdbfeba877f63a"
  "qwen3-4b|onnx-community/Qwen3-4B-Instruct-2507-ONNX|2bdfea4417ee390519508a6bc7dfbc36f3572981"
  "phi4-mini|onnx-community/Phi-4-mini-instruct-ONNX|e61f45fc5fabba2aee31ff85ba4cf99219b4bf28"
  "llama3.2-3b|onnx-community/Llama-3.2-3B-Instruct-ONNX|20a709c49b57c1bbd761a54344a8b5eb5ad8939c"
  "olmo3-7b|onnx-community/Olmo-3-7B-Instruct-ONNX|64cf5a8d2dac83c3b889d44c422de2ae3e2b2e7d"
)

for entry in "${models[@]}"; do
  IFS='|' read -r name id revision <<< "$entry"
  echo "== ${name} (${id} @ ${revision}) =="
  $CLI name-pairs run \
    --mode continuation \
    --model "$id" \
    --revision "$revision" \
    --dtype q4 \
    --items "$OUT/items.jsonl" \
    --split dev \
    --out "$OUT/run-${name}" \
    --resume
done

echo "NAME-PAIRS DEV DONE -> $OUT"
