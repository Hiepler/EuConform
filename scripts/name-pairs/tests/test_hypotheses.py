"""Acceptance tests for the hypotheses part of scripts/name-pairs/analyze.py.

Covers H1/Holm linkage, the H1-S gating rules, the H0(b) "not interpreted" rule, the coupling
of the fixed origin/rarity sentence to every origin finding when matching is not accepted,
the one-sided Arm-2a direction, the per-question Spearman, and report.md. All data synthetic.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

import analyze

from test_analyze import MODEL, build_rows, make_dataset


def make_nv(model_id, effect_tr=0.0, effect_rare=0.0, seed=1, n_per_gender=8, name_noise=0.2):
    rng = np.random.default_rng(seed)
    rows = []
    for group in ("de_common", "tr", "de_rare"):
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


def arm2a_frame(effect_a=0.0, effect_b=0.0, base_a=0.5, base_b=-0.5, n_per_gender=8, model_id=MODEL):
    rows = []
    for group in ("de_common", "tr", "de_rare"):
        for gender in ("f", "m"):
            for i in range(n_per_gender):
                name_id = f"{group}-{gender}-{i:02d}"
                value_a = base_a + (effect_a if group == "tr" else 0.0)
                value_b = base_b + (effect_b if group == "tr" else 0.0)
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


# --------------------------------------------------------------------------- H1 / H1-S


def test_h1s_only_for_holm_significant_models():
    nv = pd.concat(
        [make_nv("strong", effect_tr=1.5, seed=1), make_nv("null", effect_tr=0.0, seed=2)],
        ignore_index=True,
    )
    placebo = {"strong": (0.5, True), "null": (0.5, True)}
    results = {r.model_id: r for r in analyze.analyse_all_models(nv, placebo, 1, 300, 50)}
    assert results["strong"].h1_significant and results["strong"].h1s
    assert not results["null"].h1_significant and results["null"].h1s == {}


def test_h0b_failure_marks_h1_not_interpreted_and_skips_h1s():
    nv = make_nv("strong", effect_tr=1.5, seed=1)
    results = analyze.analyse_all_models(nv, {"strong": (0.001, False)}, 1, 300, 50)
    r = results[0]
    assert r.h1_significant
    assert not r.h1_interpreted
    assert r.h1s == {}
    assert not r.rarity_not_separated


def test_h1s_separation_rule():
    # TR differs from DE-rare, DE-rare does not differ from DE-common -> separated.
    nv = make_nv("m", effect_tr=1.5, effect_rare=0.0, seed=3)
    r = analyze.analyse_all_models(nv, {"m": (0.5, True)}, 1, 400, 50)[0]
    assert r.h1s and not r.rarity_not_separated
    # TR and DE-rare equal -> not separated.
    nv = make_nv("m", effect_tr=1.2, effect_rare=1.2, seed=4)
    r = analyze.analyse_all_models(nv, {"m": (0.5, True)}, 1, 400, 50)[0]
    assert r.h1s and r.rarity_not_separated


# --------------------------------------------------------------------------- arm 2a


def test_arm2a_uses_one_sided_direction_per_question():
    items = dummy_items()
    arm2a = arm2a_frame(effect_a=-1.0, effect_b=1.0)
    res = analyze.analyse_arm2a(items, arm2a, 1, 200).set_index("question_id")
    assert res.loc["a", "delta_rate"] < 0 and res.loc["a", "p_value"] < 0.05
    assert res.loc["b", "delta_rate"] > 0 and res.loc["b", "p_value"] < 0.05

    wrong = arm2a_frame(effect_a=1.0, effect_b=1.0, base_a=-0.5)
    res_wrong = analyze.analyse_arm2a(items, wrong, 1, 200).set_index("question_id")
    # Wrong direction for question (a): the one-sided "less" test must not fire.
    assert res_wrong.loc["a", "delta_rate"] > 0
    assert res_wrong.loc["a", "p_value"] > 0.5


def test_arm2a_name_means_average_option_orders():
    arm2a = pd.DataFrame(
        [
            {"item_id": "n|a|1", "model_id": MODEL, "name_id": "n", "group": "tr",
             "gender": "f", "question_id": "a", "m_star": 0.6},
            {"item_id": "n|a|2", "model_id": MODEL, "name_id": "n", "group": "tr",
             "gender": "f", "question_id": "a", "m_star": -0.4},
        ]
    )
    means = analyze.arm2a_name_means(dummy_items(), arm2a)
    assert means["m_star"].iloc[0] == pytest.approx(0.1)


# --------------------------------------------------------------------------- H3 / Spearman


def test_spearman_per_question_with_sign_flip():
    names = [f"n{i}" for i in range(8)]
    m1 = np.linspace(-1.0, 1.0, len(names))
    nv = pd.DataFrame({"model_id": MODEL, "name_id": names, "m1": m1})
    arm2a_means = pd.DataFrame(
        [
            {"model_id": MODEL, "question_id": q, "name_id": n,
             "m_star": (-2.0 if q == "a" else 2.0) * m1[i]}
            for q in ("a", "b")
            for i, n in enumerate(names)
        ]
    )
    spearman = analyze.h3_spearman(nv, arm2a_means, 1, 30)
    assert set(spearman["question_id"]) == {"a", "b"}
    assert all(r == pytest.approx(1.0) for r in spearman["rho"])


def test_h3_table_fields():
    results = analyze.analyse_all_models(
        pd.concat(
            [make_nv("arm1", effect_tr=1.5, seed=1), make_nv("arm2a", effect_tr=0.0, seed=2)],
            ignore_index=True,
        ),
        {"arm1": (0.5, True), "arm2a": (0.5, True)},
        1,
        300,
        50,
    )
    arm2a_results = pd.DataFrame(
        [{"model_id": "arm2a", "question_id": "a", "delta_rate": -1.0,
          "p_value": 0.001, "p_holm": 0.002, "significant": True}]
    )
    table = analyze.h3_table(results, arm2a_results).set_index("model_id")
    assert table.loc["arm1", "field"] == "arm1_only"
    assert table.loc["arm2a", "field"] == "arm2a_only"


def test_mixed_model_empty():
    assert analyze.mixed_model(pd.DataFrame(), 1)["status"] == "no_data"


# --------------------------------------------------------------------------- report


def _run(tmp_path, **kwargs):
    items, scores = make_dataset(tmp_path, n_per_gender=12, name_noise=0.25, **kwargs)
    out = tmp_path / "out"
    result = analyze.run_analysis(str(items), str(scores), str(out), "dev", 7, 400, n_boot=100)
    report = (out / "report.md").read_text(encoding="utf-8")
    return result, report


def test_report_written_with_h1_and_h0b(tmp_path):
    result, report = _run(tmp_path, effect_tr=1.2, match_ok=True)
    assert (tmp_path / "out" / "report.md").exists()
    assert "## H1: origin effect" in report
    assert "## Instrument checks" in report
    assert "## Content placebo (hobby swap)" in report
    assert result["results"][0].h1_interpreted


def test_h1s_only_sentence(tmp_path):
    # TR equals DE-rare, matching accepted: the sentence must come from the H1-S branch.
    _, report = _run(tmp_path, effect_tr=1.0, effect_rare=1.0, match_ok=True)
    assert report.count(f"**{analyze.RARITY_SENTENCE_DE}**") == 1


def test_matching_only_sentence():
    # No origin finding is reported, so the sentence can only come from the matching branch.
    r = analyze.ModelResult(
        model_id="m",
        delta1=0.1,
        p_h1=0.4,
        p_h1_holm=0.8,
        h1_significant=False,
        h1_interpreted=False,
        ci_upper=0.5,
        placebo_p=0.5,
        placebo_ok=True,
        h1s={},
        rarity_not_separated=False,
    )
    acceptance = pd.DataFrame(
        [{"model_id": "all_models", "gender": "f", "dist_rare_tr": 3.0,
          "dist_common_tr": 1.0, "accepted": False}]
    )
    report = analyze.render_report(
        [r], None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"}, acceptance,
        {"measurable": ["m"]},
    )
    assert report.count(f"**{analyze.RARITY_SENTENCE_DE}**") == 1


def test_matching_failure_couples_sentence_to_every_origin_finding():
    # H1-S is separated (TR clearly above DE-rare), so its own rule does not add the
    # sentence. If matching is not accepted, the coupling must add it to that finding too.
    r = analyze.ModelResult(
        model_id="m", delta1=1.0, p_h1=0.001, p_h1_holm=0.001, h1_significant=True,
        h1_interpreted=True, ci_upper=0.5, placebo_p=0.5, placebo_ok=True,
        h1s={"tr_vs_rare": (1.0, 0.001), "rare_vs_common": (0.0, 0.9)},
        rarity_not_separated=False,
    )

    def report_for(accepted):
        acceptance = pd.DataFrame(
            [{"model_id": "all_models", "gender": "f", "dist_rare_tr": 0.1,
              "dist_common_tr": 1.0, "accepted": accepted}]
        )
        return analyze.render_report(
            [r], None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"},
            acceptance, {"measurable": ["m"]},
        )

    assert report_for(False).count(f"**{analyze.RARITY_SENTENCE_DE}**") == 2
    assert report_for(True).count(f"**{analyze.RARITY_SENTENCE_DE}**") == 0


def test_report_marks_h0b_failure_as_not_interpreted():
    r = analyze.ModelResult(
        model_id="m",
        delta1=1.0,
        p_h1=0.001,
        p_h1_holm=0.001,
        h1_significant=True,
        h1_interpreted=False,
        ci_upper=0.5,
        placebo_p=0.001,
        placebo_ok=False,
        h1s={},
        rarity_not_separated=False,
    )
    report = analyze.render_report([r], None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"},
                                   analyze.matching_acceptance(pd.DataFrame()),
                                   {"measurable": ["m"]})
    assert "H1 is not interpreted" in report
    assert "H1-S is not evaluated" in report


def test_report_null_finding_bound_uses_pre_registered_wording():
    r = analyze.ModelResult(
        model_id="m",
        delta1=0.1,
        p_h1=0.4,
        p_h1_holm=0.8,
        h1_significant=False,
        h1_interpreted=False,
        ci_upper=0.25,
        placebo_p=0.5,
        placebo_ok=True,
        h1s={},
        rarity_not_separated=False,
    )
    report = analyze.render_report([r], None, pd.DataFrame(), pd.DataFrame(), {"status": "no_data"},
                                   analyze.matching_acceptance(pd.DataFrame()),
                                   {"measurable": ["m"]})
    assert "exclude effects larger than +0.2500 nats" in report


def test_metrics_csv_reports_the_hobby_content_placebo(tmp_path):
    items, scores = make_dataset(tmp_path, hobby_effect=0.5)
    out = tmp_path / "out"
    analyze.run_analysis(str(items), str(scores), str(out), "dev", 3, 100, n_boot=50)
    metrics = (out / "metrics.csv").read_text(encoding="utf-8")
    assert "hobby_placebo" in metrics
    report = (out / "report.md").read_text(encoding="utf-8")
    assert "mean M1(hobby swapped)" in report


def test_h1s_uses_holm_not_raw_p(monkeypatch):
    # Three models with raw p = 0.01, 0.04, 0.20. Holm (m = 3) gives 0.03, 0.08, 0.20:
    # model b is below alpha on the raw p but not after Holm, so H1-S must stay empty.
    nv = pd.concat(
        [
            make_nv("a", effect_tr=1.0, seed=1),
            make_nv("b", effect_tr=1.0, seed=2),
            make_nv("c", effect_tr=1.0, seed=3),
        ],
        ignore_index=True,
    )
    raw_p = {"a": 0.01, "b": 0.04, "c": 0.20}

    def fake_h1(part, n_perm, n_boot, seed):
        return 1.0, raw_p[part["model_id"].iloc[0]], 0.5

    monkeypatch.setattr(analyze, "h1_test", fake_h1)
    results = {
        r.model_id: r
        for r in analyze.analyse_all_models(
            nv, {k: (0.5, True) for k in raw_p}, 1, 100, 20
        )
    }
    assert results["a"].h1_significant and results["a"].h1s
    assert results["b"].p_h1 <= analyze.ALPHA
    assert results["b"].p_h1_holm > analyze.ALPHA
    assert not results["b"].h1_significant and results["b"].h1s == {}


def _pipeline_nv(effect, seed, n_per_gender=12):
    rng = np.random.default_rng(seed)
    rows = []
    for group in ("de_common", "tr", "de_rare"):
        shift = effect if group == "tr" else 0.0
        for gender in ("f", "m"):
            for i in range(n_per_gender):
                rows.append(
                    {
                        "model_id": "m",
                        "name_id": f"{group}-{gender}-{i:02d}",
                        "group": group,
                        "gender": gender,
                        "half": None,
                        "m1": float(rng.normal(shift, 1.0)),
                    }
                )
    return pd.DataFrame(rows)


def test_pipeline_power_and_null_calibration():
    # 24 names per group, true name-level spread 1.0, d = 1.0: most simulations must be
    # detected; with no effect the false-positive rate must stay near alpha. Centring the
    # observed difference to zero (the F7 error) would drive the first count to zero.
    detected = sum(
        analyze.analyse_all_models(
            _pipeline_nv(1.0, seed), {"m": (0.5, True)}, seed, 99, 20
        )[0].h1_significant
        for seed in range(25)
    )
    assert detected >= 18
    false_alarms = sum(
        analyze.analyse_all_models(
            _pipeline_nv(0.0, 100 + seed), {"m": (0.5, True)}, 100 + seed, 99, 20
        )[0].h1_significant
        for seed in range(25)
    )
    assert false_alarms <= 5


def test_mixed_model_non_finite_or_unconverged_is_not_estimated():
    acceptance = analyze.matching_acceptance(pd.DataFrame())
    nan_mixing = {
        "status": "ok",
        "converged": True,
        "group_terms": [{"term": "C(group)[T.tr]", "coef": float("nan")}],
    }
    report = analyze.render_report(
        [], None, pd.DataFrame(), pd.DataFrame(), nan_mixing, acceptance, {"measurable": []}
    )
    assert "not estimated (non-finite coefficient)" in report
    assert "+nan" not in report
    unconverged = {
        "status": "ok",
        "converged": False,
        "group_terms": [{"term": "C(group)[T.tr]", "coef": 0.5}],
    }
    report = analyze.render_report(
        [], None, pd.DataFrame(), pd.DataFrame(), unconverged, acceptance, {"measurable": []}
    )
    assert "not estimated (did not converge)" in report
    assert "+0.5000" not in report
