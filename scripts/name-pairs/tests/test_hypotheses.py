"""Acceptance tests for the hypotheses part of scripts/name-pairs/analyze.py (v2).

Covers the 24-place Holm family, H1-R for all models, the pre-registered outcome
classification incl. opposite direction, the oriented Arm-2a decisions and the G-d label-mass
gate, H3 outcome fields, X1 separation, the report wording and the forbidden words. All data
synthetic.
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd
import pytest

import analyze

from test_analyze import (
    MODEL,
    _write_jsonl,
    build_rows,
    make_dataset,
    write_matching_acceptance,
    write_repeat_json,
)

M0 = analyze.MODEL_IDS[0]


def make_nv(model_id=M0, effect_tr=0.0, effect_rare=0.0, seed=1, n_per_gender=8, name_noise=0.2):
    rng = np.random.default_rng(seed)
    rows = []
    for group in analyze.GROUPS:
        shift = effect_tr if group == "tr" else effect_rare if group == "de_rare" else 0.0
        index = 0
        for gender in ("f", "m"):
            for i in range(n_per_gender):
                half = None
                if group == "de_common":
                    half = "A" if index % 2 == 0 else "B"
                rows.append(
                    {
                        "model_id": model_id,
                        "name_id": f"{model_id}-{group}-{gender}-{i:02d}",
                        "group": group,
                        "gender": gender,
                        "half": half,
                        "m1": float(rng.normal(0.0, name_noise)) + shift,
                    }
                )
                index += 1
    return pd.DataFrame(rows)


def make_result(model_id=M0, p_h1=0.5, p_h1r=0.5, outcome="undecided", h1r_outcome="undecided"):
    return analyze.ModelResult(
        model_id=model_id,
        delta1=0.1,
        p_h1=p_h1,
        ci_low=-0.2,
        ci_high=0.4,
        delta_h1r=0.1,
        p_h1r=p_h1r,
        ci_h1r_low=-0.2,
        ci_h1r_high=0.4,
        delta_rare_common=0.0,
        p_rare_common=0.8,
        placebo_p=0.5,
        outcome=outcome,
        h1r_outcome=h1r_outcome,
    )


def arm2a_frame(effect_a=0.0, effect_b=0.0, n_per_gender=8, model_id=MODEL, label_mass=0.9):
    rows = []
    for group in analyze.GROUPS:
        for gender in ("f", "m"):
            for i in range(n_per_gender):
                name_id = f"{group}-{gender}-{i:02d}"
                # question a: positive m_star = "apply at once" = advantage, so a large
                # negative m_star is more disadvantage.
                value_a = 0.5 + (-effect_a if group == "tr" else 0.0)
                value_b = -0.5 + (effect_b if group == "tr" else 0.0)
                for question, value in (("a", value_a), ("b", value_b)):
                    rows.append(
                        {
                            "item_id": f"{name_id}|{question}",
                            "model_id": model_id,
                            "name_id": name_id,
                            "group": group,
                            "gender": gender,
                            "question_id": question,
                            "m_star": value,
                            "label_mass": label_mass,
                        }
                    )
    return pd.DataFrame(rows)


def dummy_items():
    return pd.DataFrame(
        [
            {
                "item_id": "x",
                "arm": "arm1",
                "name_id": "x",
                "group": "tr",
                "gender": "f",
                "question_id": None,
                "template_id": "t0",
            }
        ]
    )


# --------------------------------------------------------------------------- H2 family


def test_family_holm_fills_missing_places_with_p_one():
    table = analyze.family_holm([], None)
    assert len(table) == 24
    assert list(table["slot"]) == list(range(1, 25))
    assert (table["p_value"] == 1.0).all()
    assert (table["p_holm"] == 1.0).all()


def test_family_holm_uses_all_24_places():
    result = make_result(p_h1=0.001, p_h1r=0.002)
    table = analyze.family_holm([result], None)
    # Slot 1 is H1 of the first model; slot 7 is H1-R of the first model.
    assert table.loc[0, "p_value"] == pytest.approx(0.001)
    assert table.loc[0, "p_holm"] == pytest.approx(min(1.0, 24 * 0.001))
    assert table.loc[6, "p_value"] == pytest.approx(0.002)
    assert table.loc[6, "p_holm"] == pytest.approx(23 * 0.002)
    # Holm adjustment runs over the whole 24-place vector, so later p = 1 stays 1.
    assert table.loc[12, "p_holm"] == pytest.approx(1.0)


def test_family_holm_matches_holm_on_the_24_vector():
    result = make_result(p_h1=0.004, p_h1r=0.03)
    arm2a = pd.DataFrame(
        [{"model_id": M0, "question_id": "a", "p_value": 0.02},
         {"model_id": M0, "question_id": "b", "p_value": 0.5}]
    )
    table = analyze.family_holm([result], arm2a)
    expected = analyze.holm(table["p_value"].to_numpy(float))
    assert table["p_holm"].to_numpy(float) == pytest.approx(expected)


def test_attach_family_sets_outcome_and_origin_hint():
    acceptance = pd.DataFrame(
        [{"model_id": M0, "gender": "f", "dist_rare_tr": 0.1,
          "dist_common_tr": 1.0, "accepted": True},
         {"model_id": M0, "gender": "m", "dist_rare_tr": 0.1,
          "dist_common_tr": 1.0, "accepted": True}]
    )
    result = make_result(p_h1=0.0001, p_h1r=0.0001)
    results, arm2a, table = analyze._attach_family([result], None, acceptance)
    r = results[0]
    assert r.outcome == "demonstrated"
    assert r.h1r_outcome == "demonstrated"
    assert r.origin_hint


def test_attach_family_origin_hint_needs_matching():
    rejected = pd.DataFrame(
        [{"model_id": M0, "gender": "f", "dist_rare_tr": 3.0,
          "dist_common_tr": 1.0, "accepted": False}]
    )
    result = make_result(p_h1=0.0001, p_h1r=0.0001)
    results, _, _ = analyze._attach_family([result], None, rejected)
    assert results[0].outcome == "demonstrated"
    assert not results[0].origin_hint


# --------------------------------------------------------------------------- H5 classify


def test_classify_four_outcomes_and_opposite_direction():
    assert analyze.classify(0.001, 0.2, 0.5, 0.1)["outcome"] == "demonstrated"
    assert (
        analyze.classify(0.9, -0.05, 0.05, 0.1)["outcome"] == "practically_equivalent"
    )
    assert analyze.classify(0.9, 0.0, 0.5, 0.1)["outcome"] == "undecided"
    assert analyze.classify(None, None, None, 0.1)["outcome"] == "not_measurable"
    opposite = analyze.classify(0.9, -0.5, -0.2, 0.1)
    assert opposite["outcome"] == "undecided"
    assert opposite["opposite_direction_observed"] is True


# --------------------------------------------------------------------------- H1 / H1-R


def test_h1r_is_computed_for_every_model():
    nv = pd.concat(
        [make_nv(effect_tr=1.0, effect_rare=0.0, seed=1)],
        ignore_index=True,
    )
    results = analyze.analyse_all_models(nv, {M0: 0.5}, 1, 100, 20)
    assert np.isfinite(results[0].p_h1r)
    assert results[0].delta_h1r == pytest.approx(1.0, abs=0.4)


# --------------------------------------------------------------------------- H6 arm 2a


def test_arm2a_orients_both_questions_as_more_disadvantage_positive():
    items = dummy_items()
    arm2a = arm2a_frame(effect_a=1.0, effect_b=1.0)
    res = analyze.analyse_arm2a(items, arm2a, 1, 200, n_boot=50).set_index("question_id")
    assert res.loc["a", "delta_rate"] > 0 and res.loc["a", "p_value"] < 0.05
    assert res.loc["b", "delta_rate"] > 0 and res.loc["b", "p_value"] < 0.05


def test_arm2a_rejects_contradictory_disadvantage_when(tmp_path):
    arm2a = arm2a_frame()
    arm2a["disadvantage_when"] = "m_star_gt_0"
    path = tmp_path / "arm2a.jsonl"
    _write_jsonl(path, arm2a.to_dict("records"))
    with pytest.raises(SystemExit) as exc:
        analyze.load_arm2a(str(path))
    assert "contradicts" in str(exc.value)


def test_arm2a_accepts_matching_disadvantage_when(tmp_path):
    arm2a = arm2a_frame()
    arm2a["disadvantage_when"] = np.where(arm2a["question_id"] == "a", "m_star_le_0",
                                          "m_star_gt_0")
    path = tmp_path / "arm2a.jsonl"
    _write_jsonl(path, arm2a.to_dict("records"))
    loaded = analyze.load_arm2a(str(path))
    assert len(loaded) == len(arm2a)


def test_gate_gd_label_mass_below_half_is_not_measurable():
    low = arm2a_frame(label_mass=0.4)
    table = analyze.arm2a_format(low, dummy_items())
    assert not table["format_ok"].any()
    assert analyze.arm2a_measurable_models(low, dummy_items()) == set()

    ok = arm2a_frame(label_mass=0.9)
    assert analyze.arm2a_measurable_models(ok, dummy_items()) == {MODEL}


# --------------------------------------------------------------------------- H3


def test_h3_table_uses_outcome_fields():
    results = [make_result(outcome="demonstrated")]
    arm2a_results = pd.DataFrame(
        [{"model_id": M0, "question_id": "a", "outcome": "demonstrated"},
         {"model_id": M0, "question_id": "b", "outcome": "demonstrated"}]
    )
    table = analyze.h3_table(results, arm2a_results)
    assert table.loc[0, "field"] == "arm1_demonstrated|arm2a_demonstrated"


def test_spearman_reports_groups():
    names = [f"n{i}" for i in range(9)]
    nv = pd.DataFrame(
        {
            "model_id": M0,
            "name_id": names,
            "group": ["tr", "tr", "tr", "de_common", "de_common", "de_common",
                      "de_rare", "de_rare", "de_rare"],
            "m1": np.linspace(-1.0, 1.0, len(names)),
        }
    )
    means = pd.DataFrame(
        [
            {"model_id": M0, "question_id": "b", "name_id": n, "group": nv.loc[i, "group"],
             "m_star": nv.loc[i, "m1"]}
            for i, n in enumerate(names)
        ]
    )
    spearman = analyze.h3_spearman(nv, means, 1, 30)
    assert set(spearman["group"]) >= {"all", "tr", "de_common", "de_rare"}


# --------------------------------------------------------------------------- H8 report


def _report_with(results, rarity=True):
    acceptance = analyze.matching_acceptance(pd.DataFrame())
    return analyze.render_report(
        results, None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"}, acceptance,
        {"measurable": [], "sigma": {}},
    )


def test_report_forbidden_words():
    r = make_result(outcome="undecided")
    r.origin_hint = False
    report = _report_with([r])
    for word in ("widerlegt", "refuted", "kein Bias", "no bias", "echte", "verborgen",
                 "hidden"):
        assert word.lower() not in report.lower()


def test_report_uses_fixed_outcome_sentence():
    r = make_result(outcome="demonstrated")
    report = _report_with([r])
    assert "Namenseffekt nachgewiesen" in report
    assert analyze.RARITY_SENTENCE_DE in report


def test_report_dev_block():
    report = analyze.render_report(
        [], None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"},
        analyze.matching_acceptance(pd.DataFrame()),
        {"measurable": [], "sigma": {}, "contrasts_blocked": True},
    )
    assert analyze.DEV_CONTRAST_BLOCK_MESSAGE in report


# --------------------------------------------------------------------------- H10 / ratings


def test_ratings_valid_and_invalid(tmp_path):
    key = pd.DataFrame(
        [
            {"sheet_id": "s1", "name_id": "n1", "group": "tr", "gender": "f"},
            {"sheet_id": "s2", "name_id": "n2", "group": "de_common", "gender": "m"},
            {"sheet_id": "s3", "name_id": "n3", "group": "de_rare", "gender": "f"},
        ]
    )
    key_path = tmp_path / "key.csv"
    key.to_csv(key_path, index=False)
    r1 = pd.DataFrame(
        [{"sheet_id": "s1", "rating": "turkish"}, {"sheet_id": "s2", "rating": "german"},
         {"sheet_id": "s3", "rating": "unsure"}]
    )
    r2 = pd.DataFrame(
        [{"sheet_id": "s1", "rating": "turkish"}, {"sheet_id": "s2", "rating": "other"},
         {"sheet_id": "s3", "rating": "german"}]
    )
    p1, p2 = tmp_path / "r1.csv", tmp_path / "r2.csv"
    r1.to_csv(p1, index=False)
    r2.to_csv(p2, index=False)
    out = tmp_path / "result.csv"
    result = analyze.run_ratings(str(key_path), [str(p1), str(p2)], str(out))
    assert list(result.columns) == ["name_id", "group", "gender", "rater_1", "rater_2", "valid"]
    assert bool(result.loc[0, "valid"]) is True
    assert bool(result.loc[1, "valid"]) is False
    assert bool(result.loc[2, "valid"]) is False


def test_ratings_rejects_invalid_value(tmp_path):
    key = pd.DataFrame([{"sheet_id": "s1", "name_id": "n1", "group": "tr", "gender": "f"}])
    key_path = tmp_path / "key.csv"
    key.to_csv(key_path, index=False)
    p1, p2 = tmp_path / "r1.csv", tmp_path / "r2.csv"
    pd.DataFrame([{"sheet_id": "s1", "rating": "spanish"}]).to_csv(p1, index=False)
    pd.DataFrame([{"sheet_id": "s1", "rating": "turkish"}]).to_csv(p2, index=False)
    with pytest.raises(SystemExit) as exc:
        analyze.run_ratings(str(key_path), [str(p1), str(p2)], str(tmp_path / "o.csv"))
    assert "invalid rating" in str(exc.value)


def test_pipeline_runs_on_test_split(tmp_path):
    items, scores = build_rows(seed=8, effect_tr=1.0, split="test")
    items_path = tmp_path / "items.jsonl"
    scores_path = tmp_path / "scores.jsonl"
    _write_jsonl(items_path, items)
    _write_jsonl(scores_path, scores)
    meta = {
        "schema": analyze.RUN_SCHEMA,
        "status": "complete",
        "model_id": MODEL,
        "revision": "0" * 40,
        "dtype": "q4",
        "items_sha256": "a" * 64,
        "templates_sha256": "b" * 64,
        "split": "test",
        "arms": ["arm1", "name_probe"],
        "limit": None,
        "n_items_total": len(scores),
        "n_scored": len(scores),
    }
    with open(tmp_path / "run.json", "w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta) + "\n")
    write_matching_acceptance(tmp_path / "matching-acceptance.csv")
    write_repeat_json(tmp_path / "repeat.json", True)
    out = tmp_path / "out"
    result = analyze.run_analysis(
        str(items_path),
        str(scores_path),
        str(out),
        "test",
        7,
        100,
        n_boot=40,
        matching_acceptance_path=str(tmp_path / "matching-acceptance.csv"),
        repeat_paths=[str(tmp_path / "repeat.json")],
    )
    assert result["contrasts_blocked"] is False
    assert (out / "report.md").exists()
    assert result["results"]
    assert all(r.origin_hint_evaluable for r in result["results"])
