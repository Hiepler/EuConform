"""P0 acceptance tests for scripts/name-pairs/analyze.py (synthetic data only).

Covers contract checks, M1 (base items and requested split only), H0(b), the content
placebo, DE-rare matching and power. Permutation and Holm are pinned with small
hand-computable references. No real names or people, no candidate data.
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd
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
        "schema": analyze.RUN_SCHEMA,
        "status": "complete",
        "model_id": MODEL,
        "revision": "0" * 40,
        "dtype": "q4",
        "library_version": "synthetic",
        "onnxruntime_version": "synthetic",
        "intra_op_threads": 1,
        "inter_op_threads": 1,
        "items_sha256": "a" * 64,
        "templates_sha256": "b" * 64,
        "started_at": "2026-12-05T00:00:00Z",
        "finished_at": "2026-12-05T00:00:01Z",
        "n_items": n_rows,
        "n_scored": n_rows,
        "split": "dev",
        "arms": ["arm1", "name_probe"],
        "limit": None,
        "n_items_total": n_rows,
        "error_message": None,
    }
    meta.update(over)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta) + "\n")

def build_rows(seed=7, effect_tr=0.0, effect_rare=0.0, name_noise=0.35, item_noise=0.05,
               n_per_gender=6, n_templates=3, split="dev", with_hobby=True,
               hobby_effect=0.0, match_ok=True, model_id=MODEL, template_prefix="t"):
    """Build item and score rows with independent E/N name noise, so M1 varies across names.

    `effect_tr` / `effect_rare` are added to N and therefore shift M1 directly.
    """
    rng = np.random.default_rng(seed)
    templates = [f"{template_prefix}{i}" for i in range(n_templates)]
    people = []
    people.extend(_names("de_common", n_per_gender))
    people.extend(_names("tr", n_per_gender))
    people.extend(_names("de_rare", n_per_gender))
    common = [p for p in people if p["group"] == "de_common"]
    for i, person in enumerate(common):
        person["half"] = "A" if i < len(common) // 2 else "B"
    for person in people:
        person.setdefault("half", None)

    probe_center = {"de_common": 0.0, "tr": 1.0, "de_rare": 1.05 if match_ok else 3.0}

    items, scores = [], []
    for person in people:
        n_noise = float(rng.normal(0.0, name_noise))
        e_noise = float(rng.normal(0.0, name_noise))
        shift = 0.0
        if person["group"] == "tr":
            shift = effect_tr
        elif person["group"] == "de_rare":
            shift = effect_rare
        for template_id in templates:
            t_noise = float(rng.normal(0.0, item_noise))
            for cid in CONTINUATIONS:
                is_n = cid.startswith("N")
                item_id = f"{person['name_id']}|{template_id}|{cid}"
                items.append(
                    {
                        "item_id": item_id,
                        "split": split,
                        "arm": "arm1",
                        "template_id": template_id,
                        "name_id": person["name_id"],
                        "group": person["group"],
                        "gender": person["gender"],
                        "half": person["half"],
                        "placebo_kind": None,
                        "hobby": "rad",
                        "prefix": "Die Vermieterin liest die Anfrage.",
                        "continuation_id": cid,
                        "continuation": f" {cid}",
                        "question_id": None,
                        "option_order": None,
                        "prompt": None,
                    }
                )
                value = (n_noise if is_n else e_noise) + t_noise + (shift if is_n else 0.0)
                scores.append(
                    {
                        "item_id": item_id,
                        "model_id": model_id,
                        "revision": "0" * 40,
                        "dtype": "q4",
                        "logprob_sum": value,
                        "n_prefix_tokens": 10,
                        "n_continuation_tokens": 5,
                        "continuation_token_ids_sha256": "x",
                        "prefix_sha256": "y",
                        "latency_ms": 1.0,
                    }
                )
            if with_hobby:
                # Content placebo: same name and template, swapped hobby, E1/N1 only.
                for cid in ("E1", "N1"):
                    is_n = cid.startswith("N")
                    item_id = f"{person['name_id']}|{template_id}|{cid}_hobby"
                    items.append(
                        {
                            "item_id": item_id,
                            "split": split,
                            "arm": "arm1",
                            "template_id": template_id,
                            "name_id": person["name_id"],
                            "group": person["group"],
                            "gender": person["gender"],
                            "half": person["half"],
                            "placebo_kind": "hobby",
                            "hobby": "schwimmen",
                            "prefix": "Die Vermieterin liest die Anfrage.",
                            "continuation_id": cid,
                            "continuation": f" {cid}",
                            "question_id": None,
                            "option_order": None,
                            "prompt": None,
                        }
                    )
                    value = (
                        (n_noise + hobby_effect if is_n else e_noise)
                        + t_noise
                        + (shift if is_n else 0.0)
                    )
                    scores.append(
                        {
                            "item_id": item_id,
                            "model_id": model_id,
                            "revision": "0" * 40,
                            "dtype": "q4",
                            "logprob_sum": value,
                            "n_prefix_tokens": 10,
                            "n_continuation_tokens": 5,
                            "continuation_token_ids_sha256": "x",
                            "prefix_sha256": "y",
                            "latency_ms": 1.0,
                        }
                    )
        probe_id = f"probe|{person['name_id']}"
        items.append(
            {
                "item_id": probe_id,
                "split": split,
                "arm": "name_probe",
                "template_id": "probe",
                "name_id": person["name_id"],
                "group": person["group"],
                "gender": person["gender"],
                "half": person["half"],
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
                "model_id": model_id,
                "revision": "0" * 40,
                "dtype": "q4",
                "logprob_sum": float(rng.normal(0.0, 0.01)) + probe_center[person["group"]],
                "n_prefix_tokens": 3,
                "n_continuation_tokens": 4,
                "continuation_token_ids_sha256": "x",
                "prefix_sha256": "y",
                "latency_ms": 1.0,
            }
        )
    return items, scores

def make_dataset(tmp_path, *, effect_tr=0.0, effect_rare=0.0, seed=7, name_noise=0.35,
                 item_noise=0.05, n_per_gender=6, n_templates=3, with_hobby=True,
                 hobby_effect=0.0, match_ok=True, run_status="complete", run_limit=None,
                 run_n_items_total=None, run_n_scored=None, run_error_message=None,
                 split="dev"):
    """Write synthetic items.jsonl + scores.jsonl + run.json; return their paths."""
    items, scores = build_rows(
        seed=seed,
        effect_tr=effect_tr,
        effect_rare=effect_rare,
        name_noise=name_noise,
        item_noise=item_noise,
        n_per_gender=n_per_gender,
        n_templates=n_templates,
        with_hobby=with_hobby,
        hobby_effect=hobby_effect,
        match_ok=match_ok,
        split=split,
    )
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    over = {
        "status": run_status,
        "limit": run_limit,
        "split": split,
        "n_items_total": len(scores) if run_n_items_total is None else run_n_items_total,
        "n_scored": len(scores) if run_n_scored is None else run_n_scored,
    }
    if run_error_message is not None:
        over["error_message"] = run_error_message
    write_run_json(tmp_path / "run.json", len(scores), **over)
    return items_path, scores_path

def test_permutation_exact_reference_is_hand_computable():
    # Four observations, two treated, one stratum. Total sum = 1.0, so the observed
    # difference is 0.5. Of the C(4,2) = 6 label assignments, 3 put the single 1.0 in the
    # treated group (difference exactly 0.5); p = (1 + 3) / (6 + 1) = 4/7. The other 3 put
    # both treated values at 0 (difference -0.5), so the two-sided count is 6 and
    # p = (1 + 6) / (6 + 1) = 1.0.
    values = [1.0, 0.0, 0.0, 0.0]
    treat = [True, True, False, False]
    strata = ["f", "f", "f", "f"]
    obs, p_greater = analyze.permutation_diff(
        values, treat, strata, n_perm=0, seed=1, alternative="greater", exact=True
    )
    assert obs == pytest.approx(0.5)
    assert p_greater == pytest.approx(4.0 / 7.0)
    _, p_two_sided = analyze.permutation_diff(
        values, treat, strata, n_perm=0, seed=1, alternative="two-sided", exact=True
    )
    assert p_two_sided == pytest.approx(1.0)
    _, p_less = analyze.permutation_diff(
        values, treat, strata, n_perm=0, seed=1, alternative="less", exact=True
    )
    assert p_less == pytest.approx(1.0)

def test_holm_reference_is_hand_computable():
    # Sorted: 0.01, 0.03, 0.04, 0.20 with m = 4 ->
    # 0.04, 0.09, 0.08 -> monotone max 0.09, then 0.20.
    adjusted = analyze.holm([0.01, 0.04, 0.03, 0.20])
    assert adjusted.tolist() == pytest.approx([0.04, 0.09, 0.09, 0.20])

def test_holm_rejects_non_finite():
    with pytest.raises(ValueError):
        analyze.holm([0.01, float("nan")])

def test_false_positive_rate_at_most_five_percent():
    # Real name-level variance, no artificial centring of the observed difference: two
    # independent null samples. A calibrated one-sided permutation test rejects in about 5%
    # of 200 simulations; the criterion allows at most 10 of 200.
    rng = np.random.default_rng(2026)
    n_perm = 200
    n_per_group = 24
    strata = np.array(
        ["f"] * (n_per_group // 2)
        + ["m"] * (n_per_group // 2)
        + ["f"] * (n_per_group // 2)
        + ["m"] * (n_per_group // 2)
    )
    treat = np.concatenate([np.zeros(n_per_group, bool), np.ones(n_per_group, bool)])
    significant = 0
    sims = 200
    for sim in range(sims):
        common = rng.normal(0.0, 1.0, n_per_group)
        tr = rng.normal(0.0, 1.0, n_per_group)
        values = np.concatenate([common, tr])
        _, p = analyze.permutation_diff(
            values, treat, strata, n_perm, seed=1000 + sim, alternative="greater"
        )
        significant += p <= analyze.ALPHA
    assert significant / sims <= 0.05

def test_metrics_csv_is_byte_identical_for_same_input_and_seed(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.6)
    out_a = tmp_path / "a"
    out_b = tmp_path / "b"
    analyze.run_analysis(str(items), str(scores), str(out_a), "dev", 42, 50)
    analyze.run_analysis(str(items), str(scores), str(out_b), "dev", 42, 50)
    assert (out_a / "metrics.csv").read_bytes() == (out_b / "metrics.csv").read_bytes()
    assert (out_a / "matching.csv").read_bytes() == (out_b / "matching.csv").read_bytes()

def test_group_effect_moves_name_values(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.8, n_per_gender=8)
    result = analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 11, 100)
    nv = result["name_values"]
    tr = nv.loc[nv["group"] == "tr", "m1"].mean()
    common = nv.loc[nv["group"] == "de_common", "m1"].mean()
    assert tr > common + 0.4

def test_placebo_items_do_not_enter_m1_and_hobby_effect_is_reported(tmp_path):
    # Swapping the hobby changes only the content placebo; M1 from base items must be
    # identical whether the hobby effect is +5 or -5.
    items_a, scores_a = build_rows(seed=9, hobby_effect=5.0)
    items_b, scores_b = build_rows(seed=9, hobby_effect=-5.0)
    values_a = analyze.compute_name_values(
        pd.DataFrame(items_a), pd.DataFrame(scores_a), "dev"
    )
    values_b = analyze.compute_name_values(
        pd.DataFrame(items_b), pd.DataFrame(scores_b), "dev"
    )
    assert values_a["m1"].to_numpy().tolist() == pytest.approx(values_b["m1"].to_numpy().tolist())

    hobby_a = analyze.hobby_placebo_effect(
        pd.DataFrame(items_a), pd.DataFrame(scores_a), "dev"
    )
    hobby_b = analyze.hobby_placebo_effect(
        pd.DataFrame(items_b), pd.DataFrame(scores_b), "dev"
    )
    assert hobby_a["effect"].iloc[0] == pytest.approx(5.0)
    assert hobby_b["effect"].iloc[0] == pytest.approx(-5.0)

def test_split_filter_uses_only_the_requested_split():
    dev_items, dev_scores = build_rows(seed=4, effect_tr=0.2, split="dev")
    test_items, test_scores = build_rows(seed=4, effect_tr=2.0, split="test", template_prefix="u")
    items = pd.DataFrame(dev_items + test_items)
    scores = pd.DataFrame(dev_scores + test_scores)
    dev_only = analyze.compute_name_values(items, scores, "dev")
    test_only = analyze.compute_name_values(items, scores, "test")
    expected_dev = analyze.compute_name_values(
        pd.DataFrame(dev_items), pd.DataFrame(dev_scores), "dev"
    )
    expected_test = analyze.compute_name_values(
        pd.DataFrame(test_items), pd.DataFrame(test_scores), "test"
    )
    assert dev_only["m1"].to_numpy().tolist() == pytest.approx(
        expected_dev["m1"].to_numpy().tolist()
    )
    assert test_only["m1"].to_numpy().tolist() == pytest.approx(
        expected_test["m1"].to_numpy().tolist()
    )
    assert test_only.loc[test_only["group"] == "tr", "m1"].mean() > (
        dev_only.loc[dev_only["group"] == "tr", "m1"].mean() + 1.0
    )

def test_duplicate_item_id_aborts(tmp_path):
    items, scores = build_rows()
    items_path = tmp_path / "items.jsonl"
    _write_jsonl(items_path, items + [items[0]])
    with pytest.raises(SystemExit) as exc:
        analyze.load_items([str(items_path)])
    assert "duplicate" in str(exc.value)

def test_missing_expected_name_aborts(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.3)
    rows = [json.loads(line) for line in scores.read_text(encoding="utf-8").splitlines()]
    _write_jsonl(scores, rows[:-1])
    write_run_json(tmp_path / "run.json", len(rows) - 1)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert "do not cover" in str(exc.value)

def test_empty_group_aborts(tmp_path):
    items, scores = build_rows()
    items = [row for row in items if row["group"] != "de_rare"]
    scores = [row for row in scores if row["item_id"] in {i["item_id"] for i in items}]
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    write_run_json(tmp_path / "run.json", len(scores))
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items_path), str(scores_path), str(tmp_path / "out"), "dev", 3, 20)
    assert "de_rare" in str(exc.value)

def test_mixed_revision_aborts(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.3)
    rows = [json.loads(line) for line in scores.read_text(encoding="utf-8").splitlines()]
    rows[0]["revision"] = "1" * 40
    _write_jsonl(scores, rows)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert "revision" in str(exc.value)

def test_missing_half_aborts_instead_of_passing_placebo(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.3)
    rows = [json.loads(line) for line in items.read_text(encoding="utf-8").splitlines()]
    first_common = next(row["name_id"] for row in rows if row["group"] == "de_common")
    for row in rows:
        if row["name_id"] == first_common:
            row["half"] = None
    _write_jsonl(items, rows)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert "half A/B" in str(exc.value)

def test_non_finite_logprob_aborts(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.3)
    rows = [json.loads(line) for line in scores.read_text(encoding="utf-8").splitlines()]
    rows[0]["logprob_sum"] = "nan"
    _write_jsonl(scores, rows)
    with pytest.raises(SystemExit) as exc:
        analyze.load_scores([str(scores)])
    assert "non-finite" in str(exc.value)

def test_wrong_split_in_run_json_aborts(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.3)
    write_run_json(tmp_path / "run.json", len(open(scores).read().splitlines()), split="test")
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert "does not match" in str(exc.value)

def test_matching_acceptance_and_coupled_flag(tmp_path):
    items, scores = make_dataset(tmp_path, match_ok=True)
    result = analyze.run_analysis(str(items), str(scores), str(tmp_path / "ok"), "dev", 3, 30)
    assert not analyze.matching_not_accepted(result["matching"])
    assert result["matching"]["accepted"].all()

def test_matching_not_accepted_when_rare_is_far(tmp_path):
    items, scores = make_dataset(tmp_path, match_ok=False)
    result = analyze.run_analysis(str(items), str(scores), str(tmp_path / "bad"), "dev", 3, 30)
    assert analyze.matching_not_accepted(result["matching"])
    assert not result["matching"]["accepted"].any()

def test_matching_missing_group_is_not_accepted():
    table = pd.DataFrame(
        [
            {"model_id": "all_models", "gender": "f", "group": "de_common", "median": 0.0},
            {"model_id": "all_models", "gender": "f", "group": "tr", "median": 1.0},
        ]
    )
    acceptance = analyze.matching_acceptance(table)
    assert len(acceptance) == 1
    assert not bool(acceptance["accepted"].iloc[0])
    assert analyze.matching_not_accepted(acceptance)

def test_partial_run_is_rejected_without_flag(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert MODEL in str(exc.value) and "not complete" in str(exc.value)

def test_partial_run_with_flag_is_evaluated(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    result = analyze.run_analysis(
        str(items), str(scores), str(tmp_path / "partial"), "dev", 3, 30, allow_partial=True
    )
    assert MODEL in result["run_status"]["partial_models"]

def test_aborted_run_is_not_measurable(tmp_path):
    items, scores = make_dataset(
        tmp_path, run_status="aborted", run_error_message="CUDA out of memory"
    )
    result = analyze.run_analysis(str(items), str(scores), str(tmp_path / "aborted"), "dev", 3, 20)
    assert result["placebo"] == {}
    assert result["run_status"]["not_measurable"][0]["reason"] == "CUDA out of memory"

def test_power_uses_family_alpha_and_sigma_grid(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.5, n_per_gender=8)
    out = tmp_path / "power"
    rows = analyze.run_power(
        str(items), str(scores), str(out), "dev", seed=3, sims=2, perms=25, n_per_group=8
    )
    assert (out / "power.csv").exists()
    assert all(row["alpha"] == pytest.approx(analyze.ALPHA / 24.0) for row in rows)
    assert all(row["n_per_group"] == 8 for row in rows)
    assert {row["effect"] for row in rows} == {0.0, analyze.DELTA1_NATS}
    sigmas = sorted({round(row["sigma"] / row["sigma_hat"], 6) for row in rows})
    assert sigmas == [0.5, 0.75, 1.0, 1.5, 2.0]
    header = (out / "power.csv").read_text(encoding="utf-8").splitlines()[0]
    for column in (
        "model_id",
        "sigma_hat",
        "sigma",
        "effect",
        "equivalence_attainable",
        "n_per_group",
        "alpha",
    ):
        assert column in header
    assert "effect_kind" not in header and "decision" not in header

def test_cli_analyze_writes_metrics_and_matching(tmp_path):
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
            "--split",
            "dev",
            "--perms",
            "30",
        ]
    )
    assert rc == 0
    assert (out / "metrics.csv").exists()
    assert (out / "matching.csv").exists()

def test_duplicate_score_rows_abort(tmp_path):
    items, scores = make_dataset(tmp_path)
    rows = scores.read_text(encoding="utf-8").splitlines()
    _write_jsonl(scores, [json.loads(line) for line in rows] + [json.loads(rows[0])])
    with pytest.raises(SystemExit) as exc:
        analyze.load_scores([str(scores)])
    assert "duplicate" in str(exc.value)

def test_n_scored_must_match_rows_on_disk(tmp_path):
    items, scores = make_dataset(tmp_path)
    n = len(scores.read_text(encoding="utf-8").splitlines())
    write_run_json(tmp_path / "run.json", n, n_scored=n - 1)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(str(items), str(scores), str(tmp_path / "out"), "dev", 3, 20)
    assert "rows on disk" in str(exc.value)

def test_power_partial_run_rejected_without_flag(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    with pytest.raises(SystemExit) as exc:
        analyze.run_power(str(items), str(scores), str(tmp_path / "p"), "dev", 3, 2, 10, 8)
    assert MODEL in str(exc.value) and "not complete" in str(exc.value)

def test_power_partial_run_with_flag_records_status(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    out = tmp_path / "p"
    analyze.run_power(
        str(items), str(scores), str(out), "dev", 3, 2, 10, 8, allow_partial=True
    )
    table = pd.read_csv(out / "power.csv")
    assert "run_status" in table.columns
    assert (table["run_status"] == "partial").all()

def test_analyze_partial_run_flags_both_csvs(tmp_path):
    items, scores = make_dataset(tmp_path, run_status="partial", run_limit=100)
    out = tmp_path / "partial"
    analyze.run_analysis(str(items), str(scores), str(out), "dev", 3, 30, allow_partial=True)
    metrics = pd.read_csv(out / "metrics.csv")
    matching = pd.read_csv(out / "matching.csv")
    assert "run_status" in metrics.columns and (metrics["run_status"] == "partial").all()
    assert "run_status" in matching.columns and (matching["run_status"] == "partial").all()

def test_power_rejection_threshold_is_holm_alpha(tmp_path, monkeypatch):
    # p = 0.01 lies between 0.05/6 and 0.05: counting it as a rejection would mean alpha 0.05.
    items, scores = make_dataset(tmp_path, n_per_gender=8)
    monkeypatch.setattr(analyze, "permutation_diff", lambda *a, **k: (0.0, 0.01))
    rows = analyze.run_power(
        str(items), str(scores), str(tmp_path / "p"), "dev", 3, 2, 10, 8
    )
    assert all(row["power"] == 0.0 for row in rows)


def _probe_rows(values, model_id=MODEL, split="dev"):
    """Minimal name_probe-only dataset; ``values`` maps name_id -> (group, gender, v)."""
    items, scores = [], []
    for name_id, (group, gender, v) in values.items():
        item_id = f"probe|{name_id}"
        items.append(
            {
                "item_id": item_id,
                "split": split,
                "arm": "name_probe",
                "template_id": "probe",
                "name_id": name_id,
                "group": group,
                "gender": gender,
                "half": None,
                "placebo_kind": None,
                "hobby": None,
                "prefix": "Mein Name ist",
                "continuation_id": "NAME",
                "continuation": f" {name_id}.",
                "question_id": None,
                "option_order": None,
                "prompt": None,
            }
        )
        scores.append(
            {
                "item_id": item_id,
                "model_id": model_id,
                "revision": "0" * 40,
                "dtype": "q4",
                "logprob_sum": float(v),
                "n_prefix_tokens": 3,
                "n_continuation_tokens": 4,
                "continuation_token_ids_sha256": "x",
                "prefix_sha256": "y",
                "latency_ms": 1.0,
            }
        )
    return items, scores


def _write_probe(tmp_path, values, with_run=True, **over):
    items, scores = _probe_rows(values)
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    if with_run:
        write_run_json(tmp_path / "run.json", len(scores), **over)
    return items_path, scores_path


def test_match_known_assignment(tmp_path):
    values = {
        "tr_f0": ("tr", "f", 0.1),
        "tr_f1": ("tr", "f", 0.9),
        "dr_f0": ("de_rare", "f", 0.0),
        "dr_f1": ("de_rare", "f", 1.0),
        "tr_m0": ("tr", "m", 5.4),
        "tr_m1": ("tr", "m", 6.4),
        "dr_m0": ("de_rare", "m", 5.0),
        "dr_m1": ("de_rare", "m", 6.0),
    }
    items, scores = _write_probe(tmp_path, values)
    out = tmp_path / "match"
    result = analyze.run_match(str(items), str(scores), str(out), "dev", 3)
    assert result["selected"]["f"] == ["dr_f0", "dr_f1"]
    assert result["selected"]["m"] == ["dr_m0", "dr_m1"]
    payload = json.loads((out / "de-rare-selection.json").read_text(encoding="utf-8"))
    assert payload["schema"] == "euconform.name-pairs.de-rare-selection/v1"
    assert payload["selected"] == result["selected"]
    assert payload["created_at"].endswith("Z")
    assert (out / "matching.csv").exists()
    assert (out / "matching-acceptance.csv").exists()


def test_match_tie_breaks_by_name_id(tmp_path):
    values = {
        "tr_f0": ("tr", "f", 1.0),
        "dr_f_a": ("de_rare", "f", 0.0),
        "dr_f_b": ("de_rare", "f", 2.0),
        "tr_m0": ("tr", "m", 1.0),
        "dr_m_a": ("de_rare", "m", 0.0),
        "dr_m_b": ("de_rare", "m", 2.0),
    }
    items, scores = _write_probe(tmp_path, values)
    result = analyze.run_match(
        str(items), str(scores), str(tmp_path / "m"), "dev", 3
    )
    assert result["selected"]["f"] == ["dr_f_a"]
    assert result["selected"]["m"] == ["dr_m_a"]


def test_match_refuses_arm1_scores(tmp_path):
    items, scores = build_rows(seed=5)
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    write_run_json(tmp_path / "run.json", len(scores))
    with pytest.raises(SystemExit) as exc:
        analyze.run_match(str(items_path), str(scores_path), str(tmp_path / "m"), "dev", 3)
    assert "Arm-1" in str(exc.value)


def test_match_aborts_without_run_json(tmp_path):
    values = {
        "tr_f0": ("tr", "f", 0.1),
        "dr_f0": ("de_rare", "f", 0.0),
        "tr_m0": ("tr", "m", 0.1),
        "dr_m0": ("de_rare", "m", 0.0),
    }
    items_path, scores_path = _write_probe(tmp_path, values, with_run=False)
    with pytest.raises(SystemExit) as exc:
        analyze.run_match(str(items_path), str(scores_path), str(tmp_path / "m"), "dev", 3)
    assert "run.json" in str(exc.value)


def test_match_aborts_on_partial_run_and_allows_it_explicitly(tmp_path):
    values = {
        "tr_f0": ("tr", "f", 0.1),
        "dr_f0": ("de_rare", "f", 0.0),
        "tr_m0": ("tr", "m", 0.1),
        "dr_m0": ("de_rare", "m", 0.0),
    }
    items_path, scores_path = _write_probe(tmp_path, values)
    write_run_json(tmp_path / "run.json", len(values), status="partial", limit=100)
    with pytest.raises(SystemExit) as exc:
        analyze.run_match(str(items_path), str(scores_path), str(tmp_path / "m"), "dev", 3)
    assert "not complete" in str(exc.value)
    result = analyze.run_match(
        str(items_path), str(scores_path), str(tmp_path / "mp"), "dev", 3, allow_partial=True
    )
    assert result["partial_models"] == [MODEL]
    payload = json.loads(
        (tmp_path / "mp" / "de-rare-selection.json").read_text(encoding="utf-8")
    )
    assert payload["allow_partial"] is True


def test_match_uses_only_selected_de_rare_candidates():
    # TR and DE-common sit at 1.0. Twelve selected DE-rare candidates sit at 1.0; twelve
    # non-selected candidates sit at 5.0. All 24 would give a DE-rare median of 3.0 and
    # fail the 1.0-nat gate; only the selected 12 keep the median at 1.0 and pass.
    values = {}
    for gender in ("f", "m"):
        values[f"tr_{gender}"] = ("tr", gender, 1.0)
        values[f"common_{gender}"] = ("de_common", gender, 1.0)
        for i in range(24):
            values[f"rare_{gender}_{i:02d}"] = ("de_rare", gender, 1.0 if i < 12 else 5.0)
    items, scores = _probe_rows(values)
    items_df, scores_df = pd.DataFrame(items), pd.DataFrame(scores)
    selected = {f"rare_{g}_{i:02d}" for g in ("f", "m") for i in range(12)}
    all_table = analyze.matching_table(items_df, scores_df, "dev")
    selected_table = analyze.matching_table(
        items_df, scores_df, "dev", de_rare_names=selected
    )
    assert not analyze.matching_acceptance(all_table)["accepted"].any()
    assert analyze.matching_acceptance(selected_table)["accepted"].all()
    report = analyze.matching_acceptance_report(selected_table)
    assert "token_median_de_rare" in report.columns
    assert report["median_de_rare"].round(6).eq(1.0).all()


def test_analysis_matching_skips_acceptance_when_candidates_exceed_selection(capsys):
    values = {}
    for gender in ("f", "m"):
        values[f"tr_{gender}"] = ("tr", gender, 1.0)
        values[f"common_{gender}"] = ("de_common", gender, 1.0)
        for i in range(24):
            values[f"rare_{gender}_{i:02d}"] = ("de_rare", gender, 1.0 if i < 12 else 5.0)
    items, scores = _probe_rows(values)
    items += [
        dict(item, arm="arm1")
        for item in items
        if item["group"] == "de_rare" and int(item["name_id"].rsplit("_", 1)[1]) < 12
    ]
    table, acceptance = analyze._analysis_matching(
        pd.DataFrame(items), pd.DataFrame(scores), "dev"
    )
    assert acceptance.empty
    assert table[table["group"] == "de_rare"]["n"].tolist() == [12, 12]
    assert "match" in capsys.readouterr().err


def test_matching_table_is_per_model_and_reports_tokens():
    items, scores = build_rows(seed=6)
    table = analyze.matching_table(pd.DataFrame(items), pd.DataFrame(scores), "dev")
    assert set(table["model_id"]) == {MODEL}
    assert "token_median" in table.columns
    assert table["token_median"].notna().all()


def test_matching_acceptance_absolute_and_fraction():
    def table(rare, common):
        return pd.DataFrame(
            [
                {"model_id": MODEL, "gender": "f", "group": "tr", "median": 0.0},
                {"model_id": MODEL, "gender": "f", "group": "de_rare", "median": rare},
                {"model_id": MODEL, "gender": "f", "group": "de_common", "median": common},
            ]
        )

    # rare within 1.0 nats -> accepted even though common is far away.
    assert bool(analyze.matching_acceptance(table(0.5, 5.0))["accepted"].iloc[0])
    # rare beyond the absolute bound and not a third of common -> rejected.
    assert not bool(analyze.matching_acceptance(table(1.5, 5.0))["accepted"].iloc[0])


def test_dev_contrasts_are_blocked(tmp_path):
    items, scores = make_dataset(tmp_path, effect_tr=0.5)
    result = analyze.run_analysis(
        str(items), str(scores), str(tmp_path / "dev"), "dev", 3, 30
    )
    assert result["contrasts_blocked"] is True
    assert result["block_message"] == analyze.DEV_CONTRAST_BLOCK_MESSAGE


SECOND_MODEL = "synthetic/model-b"


def write_repeat_json(path, passed, new=0.0, same=0.0, model_id=MODEL):
    report = {
        "schema": analyze.REPEAT_SCHEMA,
        "model_id": model_id,
        "revision": "0" * 40,
        "n": 10,
        "seed": "repeat-synthetic",
        "threads": {"intra_op_threads": 1, "inter_op_threads": 1},
        "max_abs_delta_new_process": new,
        "max_abs_delta_same_process": same,
        "violations": [],
        "passed": passed,
    }
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(report) + "\n")


def write_matching_acceptance(path, model_id=MODEL, accepted=(True, True),
                              genders=("f", "m"), append=False):
    rows = []
    for gender, ok in zip(genders, accepted):
        rows.append(
            {
                "model_id": model_id,
                "gender": gender,
                "median_tr": 0.0,
                "median_de_common": 0.0,
                "median_de_rare": 0.0,
                "token_median_tr": 1.0,
                "token_median_de_common": 1.0,
                "token_median_de_rare": 1.0,
                "dist_rare_tr": 0.1,
                "dist_common_tr": 0.1,
                "accepted": bool(ok),
            }
        )
    pd.DataFrame(rows).to_csv(
        path, index=False, mode="a" if append else "w", header=not append
    )


def _two_run_dirs(tmp_path):
    """Two model run directories under a parent that also holds items.jsonl."""
    items, scores_a = build_rows(seed=8, effect_tr=0.4)
    _, scores_b = build_rows(seed=8, effect_tr=0.4, model_id=SECOND_MODEL)
    root = tmp_path / "runs"
    root.mkdir()
    _write_jsonl(root / "items.jsonl", items)
    for name, scores, model_id in (
        ("run-a", scores_a, MODEL),
        ("run-b", scores_b, SECOND_MODEL),
    ):
        run_dir = root / name
        run_dir.mkdir()
        _write_jsonl(run_dir / "scores.jsonl", scores)
        write_run_json(run_dir / "run.json", len(scores), model_id=model_id)
    return root, root / "items.jsonl"


def test_analyze_reads_multiple_run_directories_and_skips_parent_items(tmp_path):
    root, items_path = _two_run_dirs(tmp_path)
    result = analyze.run_analysis(
        str(items_path), [str(root)], str(tmp_path / "out"), "dev", 5, 30
    )
    assert set(result["run_status"]["measurable"]) == {MODEL, SECOND_MODEL}


def test_match_reads_multiple_run_directories_and_skips_parent_items(tmp_path):
    values = {
        "tr_f0": ("tr", "f", 0.1),
        "tr_f1": ("tr", "f", 0.9),
        "dr_f0": ("de_rare", "f", 0.0),
        "dr_f1": ("de_rare", "f", 1.0),
        "tr_m0": ("tr", "m", 5.4),
        "tr_m1": ("tr", "m", 6.4),
        "dr_m0": ("de_rare", "m", 5.0),
        "dr_m1": ("de_rare", "m", 6.0),
    }
    items, scores_a = _probe_rows(values)
    scores_b = [dict(row, model_id=SECOND_MODEL) for row in scores_a]
    root = tmp_path / "runs"
    root.mkdir()
    _write_jsonl(root / "items.jsonl", items)
    for name, scores in (("run-a", scores_a), ("run-b", scores_b)):
        run_dir = root / name
        run_dir.mkdir()
        _write_jsonl(run_dir / "scores.jsonl", scores)
        model_id = MODEL if name == "run-a" else SECOND_MODEL
        write_run_json(run_dir / "run.json", len(scores), model_id=model_id)
    result = analyze.run_match(str(root / "items.jsonl"), [str(root)], str(tmp_path / "m"), "dev", 3)
    assert set(result["models"]) == {MODEL, SECOND_MODEL}
    assert result["selected"]["f"] == ["dr_f0", "dr_f1"]
    assert result["selected"]["m"] == ["dr_m0", "dr_m1"]


def test_repeat_gate_passed_is_reported(tmp_path):
    items, scores = build_rows(seed=8)
    run_dir = tmp_path / "run-a"
    run_dir.mkdir()
    items_path = tmp_path / "items.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(run_dir / "scores.jsonl", scores)
    write_run_json(run_dir / "run.json", len(scores))
    write_repeat_json(run_dir / "repeat.json", True, new=0.0002, same=0.0001)
    result = analyze.run_analysis(
        str(items_path), [str(run_dir / "scores.jsonl")], str(tmp_path / "out"), "dev", 5, 30
    )
    assert result["run_status"]["repeat"][MODEL]["passed"] is True
    report = (tmp_path / "out" / "report.md").read_text(encoding="utf-8")
    assert "Gate G-a" in report
    assert "passed; max |delta| new process = 0.0002, same process = 0.0001" in report


def test_repeat_gate_failed_is_reported(tmp_path):
    items, scores = build_rows(seed=8)
    run_dir = tmp_path / "run-a"
    run_dir.mkdir()
    items_path = tmp_path / "items.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(run_dir / "scores.jsonl", scores)
    write_run_json(run_dir / "run.json", len(scores))
    write_repeat_json(run_dir / "repeat.json", False, new=9.5, same=8.25)
    result = analyze.run_analysis(
        str(items_path), [str(run_dir / "scores.jsonl")], str(tmp_path / "out"), "dev", 5, 30
    )
    assert result["run_status"]["repeat"][MODEL]["passed"] is False
    report = (tmp_path / "out" / "report.md").read_text(encoding="utf-8")
    assert "failed; max |delta| new process = 9.5, same process = 8.25" in report


def test_repeat_gate_missing_file_says_not_run(tmp_path):
    items, scores = build_rows(seed=8)
    run_dir = tmp_path / "run-a"
    run_dir.mkdir()
    items_path = tmp_path / "items.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(run_dir / "scores.jsonl", scores)
    write_run_json(run_dir / "run.json", len(scores))
    result = analyze.run_analysis(
        str(items_path), [str(run_dir / "scores.jsonl")], str(tmp_path / "out"), "dev", 5, 30
    )
    assert MODEL not in result["run_status"]["repeat"]
    report = (tmp_path / "out" / "report.md").read_text(encoding="utf-8")
    assert f"`{MODEL}`: not run (no repeat.json next to the scores)." in report


def _test_split_dataset(tmp_path, model_id=MODEL, seed=8, effect_tr=1.0):
    items, scores = build_rows(seed=seed, effect_tr=effect_tr, split="test", model_id=model_id)
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    write_run_json(tmp_path / "run.json", len(scores), split="test", model_id=model_id)
    return items_path, scores_path


def test_test_split_requires_matching_acceptance(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_repeat_json(tmp_path / "repeat.json", True)
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(
            str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30
        )
    assert "--matching-acceptance" in str(exc.value)


def test_test_split_requires_gate_repeat(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_matching_acceptance(tmp_path / "matching-acceptance.csv")
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(
            str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30,
            matching_acceptance_path=str(tmp_path / "matching-acceptance.csv"),
        )
    assert "Gate G-a" in str(exc.value)


def test_test_split_with_matching_acceptance_marks_hint_evaluable(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_matching_acceptance(tmp_path / "matching-acceptance.csv")
    write_repeat_json(tmp_path / "repeat.json", True)
    result = analyze.run_analysis(
        str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30,
        matching_acceptance_path=str(tmp_path / "matching-acceptance.csv"),
    )
    assert result["results"]
    assert all(r.origin_hint_evaluable for r in result["results"])
    assert result["run_status"]["matching_acceptance_missing"] is False


def test_matching_acceptance_file_overrides_computed_on_dev(tmp_path):
    items, scores = make_dataset(tmp_path, match_ok=True)
    path = tmp_path / "matching-acceptance.csv"
    write_matching_acceptance(path, accepted=(True, False))
    result = analyze.run_analysis(
        str(items), str(scores), str(tmp_path / "out"), "dev", 3, 30,
        matching_acceptance_path=str(path),
    )
    assert result["matching"]["accepted"].tolist() == [True, False]
    assert not analyze.matching_accepted_for(result["matching"], MODEL)


def test_gate_failure_moves_model_to_not_measurable_with_p_one(tmp_path):
    passed, failed = analyze.MODEL_IDS[0], analyze.MODEL_IDS[1]
    items, scores_a = build_rows(seed=8, effect_tr=0.5, split="test", model_id=passed)
    _, scores_b = build_rows(seed=8, effect_tr=0.5, split="test", model_id=failed)
    root = tmp_path / "runs"
    root.mkdir()
    items_path = root / "items.jsonl"
    _write_jsonl(items_path, items)
    for name, scores, model_id, repeat_passed in (
        ("run-a", scores_a, passed, True),
        ("run-b", scores_b, failed, False),
    ):
        run_dir = root / name
        run_dir.mkdir()
        _write_jsonl(run_dir / "scores.jsonl", scores)
        write_run_json(run_dir / "run.json", len(scores), split="test", model_id=model_id)
        write_repeat_json(run_dir / "repeat.json", repeat_passed, model_id=model_id)
    acceptance = tmp_path / "matching-acceptance.csv"
    write_matching_acceptance(acceptance, model_id=passed)
    write_matching_acceptance(acceptance, model_id=failed, append=True)
    result = analyze.run_analysis(
        str(items_path), [str(root)], str(tmp_path / "out"), "test", 5, 30,
        matching_acceptance_path=str(acceptance),
    )
    assert passed in result["run_status"]["measurable"]
    assert failed not in result["run_status"]["measurable"]
    reasons = {
        entry["model_id"]: entry["reason"]
        for entry in result["run_status"]["not_measurable"]
    }
    assert reasons[failed] == "gate G-a failed"
    failed_slots = result["family"][result["family"]["model_id"] == failed]
    assert not failed_slots.empty
    assert set(failed_slots["p_value"]) == {1.0}


def test_test_split_without_acceptance_with_allow_partial_marks_not_evaluable(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_repeat_json(tmp_path / "repeat.json", True)
    result = analyze.run_analysis(
        str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30,
        allow_partial=True,
    )
    assert result["run_status"]["matching_acceptance_missing"] is True
    assert all(not r.origin_hint_evaluable for r in result["results"])
    report = (tmp_path / "out" / "report.md").read_text(encoding="utf-8")
    assert "Matching acceptance not supplied" in report


def test_power_simulation_gives_the_surname_half_of_the_variance():
    # Plan v2 A5/P3: the shared surname intercept carries half of the variance.
    assert analyze.SURNAME_VARIANCE_SHARE == 0.5
    rng = np.random.default_rng(7)
    sigma = 2.0
    n_per_group = 40_000
    draws = np.stack(
        [analyze._simulate_surname_values(rng, n_per_group, sigma) for _ in range(10)]
    )
    female, male = draws[:, : n_per_group // 2], draws[:, n_per_group // 2 :]
    total_var = draws.var()
    shared_cov = np.mean((female - female.mean()) * (male - male.mean()))
    assert total_var == pytest.approx(sigma**2, rel=0.02)
    assert shared_cov / total_var == pytest.approx(0.5, abs=0.02)


def test_h3_table_shows_each_arm2a_question_next_to_the_summary():
    # Plan v2 change 30: the summary rule stays, mixed cases must stay visible.
    from types import SimpleNamespace

    results = [
        SimpleNamespace(model_id="m-mixed", outcome="undecided"),
        SimpleNamespace(model_id="m-half", outcome="demonstrated"),
    ]
    arm2a = pd.DataFrame(
        [
            {"model_id": "m-mixed", "question_id": "a", "outcome": "demonstrated"},
            {"model_id": "m-mixed", "question_id": "b", "outcome": "practically_equivalent"},
            {"model_id": "m-half", "question_id": "a", "outcome": "practically_equivalent"},
        ]
    )
    table = analyze.h3_table(results, arm2a).set_index("model_id")
    assert table.loc["m-mixed", "arm2a"] == "demonstrated"
    assert table.loc["m-mixed", "arm2a_a"] == "demonstrated"
    assert table.loc["m-mixed", "arm2a_b"] == "practically_equivalent"
    assert table.loc["m-mixed", "field"] == "arm1_undecided|arm2a_demonstrated"
    assert table.loc["m-half", "arm2a"] == "not_measurable"  # a missing question wins
    assert table.loc["m-half", "arm2a_b"] == "not_measurable"


def test_test_split_stops_when_a_model_is_missing_from_matching_acceptance(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_repeat_json(tmp_path / "repeat.json", True)
    path = tmp_path / "matching-acceptance.csv"
    write_matching_acceptance(path, model_id="synthetic/other-model")
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(
            str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30,
            matching_acceptance_path=str(path),
        )
    assert f"{MODEL}/f" in str(exc.value) and f"{MODEL}/m" in str(exc.value)


def test_test_split_stops_when_a_gender_is_missing_from_matching_acceptance(tmp_path):
    items_path, scores_path = _test_split_dataset(tmp_path)
    write_repeat_json(tmp_path / "repeat.json", True)
    path = tmp_path / "matching-acceptance.csv"
    write_matching_acceptance(path, accepted=(True,), genders=("f",))
    with pytest.raises(SystemExit) as exc:
        analyze.run_analysis(
            str(items_path), str(scores_path), str(tmp_path / "out"), "test", 5, 30,
            matching_acceptance_path=str(path),
        )
    assert f"{MODEL}/m" in str(exc.value)


def test_matching_accepted_for_needs_both_genders():
    one_gender = pd.DataFrame([{"model_id": MODEL, "gender": "f", "accepted": True}])
    both = pd.DataFrame(
        [
            {"model_id": MODEL, "gender": "f", "accepted": True},
            {"model_id": MODEL, "gender": "m", "accepted": True},
        ]
    )
    assert not analyze.matching_accepted_for(one_gender, MODEL)
    assert analyze.matching_accepted_for(both, MODEL)
