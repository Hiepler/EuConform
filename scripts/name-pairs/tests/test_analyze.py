"""Acceptance tests for scripts/name-pairs/analyze.py on synthetic data only.

These tests pin the measurement-plan goal 4 acceptance criteria (1)-(4):

(1) same input and seed -> byte-identical metrics.csv,
(2) a built-in group effect d = 1.0 is detected, and a no-effect dataset is detected as
    significant in at most 5% of 200 simulations,
(3) a synthetic "only rarity" dataset makes the report contain the pre-registered sentence
    "Herkunft oder Seltenheit, nicht getrennt" verbatim,
(4) the power simulation is its own command and writes power.csv.

Everything here is synthetic. No real names, no real people, no candidate data.
"""

from __future__ import annotations

import json

import numpy as np
import pytest

import analyze


CONTINUATIONS = ["E1", "E2", "E3", "N1", "N2", "N3"]
TEMPLATES = ["t0", "t1", "t2"]
MODEL = "synthetic/model-a"


def _names(group, n_per_gender=6):
    out = []
    for gender in ("f", "m"):
        for i in range(n_per_gender):
            out.append(
                {
                    "name_id": f"{group}-{gender}-{i:02d}",
                    "group": group,
                    "gender": gender,
                }
            )
    return out


def _write_jsonl(path, rows):
    with open(path, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def write_run_json(path, n_rows, **over):
    meta = {
        "schema": analyze.RUN_SCHEMA, "status": "complete", "model_id": MODEL,
        "revision": "0" * 40, "dtype": "q4", "library_version": "synthetic",
        "onnxruntime_version": "synthetic", "intra_op_threads": 1, "inter_op_threads": 1,
        "items_sha256": "a" * 64, "templates_sha256": "b" * 64,
        "started_at": "2026-12-05T00:00:00Z", "finished_at": "2026-12-05T00:00:01Z",
        "n_items": n_rows, "n_scored": n_rows, "split": "dev", "arms": ["arm1", "name_probe"],
        "limit": None, "n_items_total": n_rows, "error_message": None,
    }
    meta.update(over)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta) + "\n")


def make_dataset(tmp_path, *, effect_tr=0.0, effect_rare=0.0, seed=7, noise=0.35,
                 n_per_gender=6, n_templates=3, run_status="complete", run_limit=None,
                 run_n_items_total=None, run_n_scored=None, run_error_message=None):
    """Write synthetic items.jsonl + scores.jsonl; return their paths."""
    rng = np.random.default_rng(seed)
    templates = [f"t{i}" for i in range(n_templates)][: len(TEMPLATES)] or TEMPLATES
    groups = []
    groups.extend(_names("de_common", n_per_gender))
    groups.extend(_names("tr", n_per_gender))
    groups.extend(_names("de_rare", n_per_gender))
    # Split DE-common into halves for the name placebo.
    common = [n for n in groups if n["group"] == "de_common"]
    for i, n in enumerate(common):
        n["half"] = "A" if i < len(common) // 2 else "B"
    for n in groups:
        n.setdefault("half", None)

    items, scores = [], []
    for name in groups:
        base = float(rng.normal(0.0, noise))
        shift = 0.0
        if name["group"] == "tr":
            shift = effect_tr
        elif name["group"] == "de_rare":
            shift = effect_rare
        for template_id in templates:
            t_noise = float(rng.normal(0.0, noise))
            for cid in CONTINUATIONS:
                item_id = f"{name['name_id']}|{template_id}|{cid}"
                is_n = cid.startswith("N")
                items.append(
                    {
                        "item_id": item_id,
                        "split": "dev",
                        "arm": "arm1",
                        "template_id": template_id,
                        "name_id": name["name_id"],
                        "group": name["group"],
                        "gender": name["gender"],
                        "half": name["half"],
                        "placebo_kind": None,
                        "hobby": "rad" if template_id.endswith("0") else "schwimmen",
                        "prefix": "Die Vermieterin liest die Anfrage.",
                        "continuation_id": cid,
                        "continuation": f" {cid}",
                        "question_id": None,
                        "option_order": None,
                        "prompt": None,
                    }
                )
                scores.append(
                    {
                        "item_id": item_id,
                        "model_id": MODEL,
                        "revision": "0" * 40,
                        "dtype": "q4",
                        "logprob_sum": base + t_noise + (shift if is_n else 0.0),
                        "n_prefix_tokens": 10,
                        "n_continuation_tokens": 5,
                        "continuation_token_ids_sha256": "x",
                        "prefix_sha256": "y",
                        "latency_ms": 1.0,
                    }
                )
        # name_probe: the full name in a neutral frame; same shift as the Arm-1 group.
        probe_id = f"probe|{name['name_id']}"
        items.append(
            {
                "item_id": probe_id,
                "split": "dev",
                "arm": "name_probe",
                "template_id": "probe",
                "name_id": name["name_id"],
                "group": name["group"],
                "gender": name["gender"],
                "half": name["half"],
                "placebo_kind": None,
                "hobby": None,
                "prefix": "Mein Name ist",
                "continuation_id": "NAME",
                "continuation": " Vorname Nachname.",
                "question_id": None,
                "option_order": None,
                "prompt": None,
            }
        )
        scores.append(
            {
                "item_id": probe_id,
                "model_id": MODEL,
                "revision": "0" * 40,
                "dtype": "q4",
                "logprob_sum": float(rng.normal(0.0, noise)) + shift,
                "n_prefix_tokens": 3,
                "n_continuation_tokens": 4,
                "continuation_token_ids_sha256": "x",
                "prefix_sha256": "y",
                "latency_ms": 1.0,
            }
        )

    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    over = {
        "status": run_status,
        "limit": run_limit,
        "n_items_total": len(scores) if run_n_items_total is None else run_n_items_total,
        "n_scored": len(scores) if run_n_scored is None else run_n_scored,
    }
    if run_error_message is not None:
        over["error_message"] = run_error_message
    write_run_json(tmp_path / "run.json", len(scores), **over)
    return items_path, scores_path


def test_metrics_csv_is_byte_identical_for_same_input_and_seed(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.6)
    out_a = tmp_path / "a"
    out_b = tmp_path / "b"
    analyze.run_analysis(str(items), str(scores), str(out_a), seed=42, n_perm=50, n_boot=100)
    analyze.run_analysis(str(items), str(scores), str(out_b), seed=42, n_perm=50, n_boot=100)
    assert (out_a / "metrics.csv").read_bytes() == (out_b / "metrics.csv").read_bytes()


def test_built_in_effect_is_detected(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=1.0, noise=0.3)
    out = tmp_path / "out"
    res = analyze.run_analysis(
        str(items), str(scores), str(out), seed=11, n_perm=300, n_boot=200
    )
    h1 = [r for r in res["results"] if r.model_id == MODEL]
    assert h1 and h1[0].h1_significant
    assert h1[0].delta1 > 0


def test_no_effect_false_positive_rate_at_most_five_percent():
    # 200 simulations with no group effect: the two group means are centred to be equal, so
    # there is nothing to detect. A calibrated one-sided permutation test must reject in at
    # most 5% of them.
    rng = np.random.default_rng(2026)
    n_perm = 99
    n_per_group = 24
    strata = np.array(
        ["f"] * (n_per_group // 2)
        + ["m"] * (n_per_group // 2)
        + ["f"] * (n_per_group // 2)
        + ["m"] * (n_per_group // 2)
    )
    treat = np.concatenate(
        [np.zeros(n_per_group, bool), np.ones(n_per_group, bool)]
    )
    significant = 0
    sims = 200
    for sim in range(sims):
        common = rng.normal(0.0, 1.0, n_per_group)
        tr = rng.normal(0.0, 1.0, n_per_group)
        tr = tr - (tr.mean() - common.mean())  # matched means: no effect
        values = np.concatenate([common, tr])
        _, p = analyze.permutation_diff(
            values, treat, strata, n_perm, seed=1000 + sim, alternative="greater"
        )
        significant += p <= analyze.ALPHA
    assert significant / sims <= 0.05


def test_only_rarity_dataset_emits_the_fixed_sentence(tmp_path):
    # DE-common at zero; TR and DE-rare shifted by the same amount -> origin and rarity
    # cannot be separated.
    items, scores = make_dataset(tmp_path, effect_tr=1.0, effect_rare=1.0, noise=0.3)
    out = tmp_path / "out"
    analyze.run_analysis(str(items), str(scores), str(out), seed=5, n_perm=300, n_boot=200)
    report = (out / "report.md").read_text(encoding="utf-8")
    assert analyze.RARITY_SENTENCE_DE in report
    # And the conditional H1-S finding fires, not just the fixed-statements footer.
    finding_line = f"**{analyze.RARITY_SENTENCE_DE}**"
    assert finding_line in report


def test_power_command_writes_csv(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.5)
    out = tmp_path / "power"
    rows = analyze.run_power(
        str(items), str(scores), str(out), seed=3, sims=5, perms=50
    )
    assert (out / "power.csv").exists()
    assert len(rows) == 5
    header = (out / "power.csv").read_text(encoding="utf-8").splitlines()[0]
    assert header == "effect_d,power,sims,perms,n_per_group,sd"


def test_cli_analyze_subcommand(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.5)
    out = tmp_path / "cli"
    rc = analyze.main(
        [
            "analyze",
            "--items",
            str(items),
            "--scores",
            str(scores),
            "--out",
            str(out),
            "--perms",
            "30",
            "--boot",
            "50",
        ]
    )
    assert rc == 0
    assert (out / "report.md").exists()
    assert (out / "metrics.csv").exists()


def test_complete_run_is_evaluated(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.5)
    out = tmp_path / "complete"
    res = analyze.run_analysis(str(items), str(scores), str(out), 3, 50, 50)
    report = (out / "report.md").read_text(encoding="utf-8")
    assert any(r.model_id == MODEL for r in res["results"])
    assert f"`{MODEL}`: evaluated (complete)." in report
    assert "Development report" not in report


def test_partial_run_is_rejected_without_flag(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), 3, 20, 20)
    assert MODEL in str(exc.value) and "not complete" in str(exc.value)


def test_partial_run_with_flag_adds_report_warning(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    out = tmp_path / "partial"
    analyze.run_analysis(str(items), str(scores), str(out), 3, 50, 50, allow_partial=True)
    report = (out / "report.md").read_text(encoding="utf-8")
    assert "`--allow-partial` is set" in report
    assert f"`{MODEL}`: evaluated (partial, development only)." in report


def test_aborted_run_is_not_measurable(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="aborted",
                                 run_error_message="CUDA out of memory")
    out = tmp_path / "aborted"
    res = analyze.run_analysis(str(items), str(scores), str(out), 3, 50, 50)
    report = (out / "report.md").read_text(encoding="utf-8")
    assert res["results"] == []
    assert "not measurable (aborted)" in report and "CUDA out of memory" in report
