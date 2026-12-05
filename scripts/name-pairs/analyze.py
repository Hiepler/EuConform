#!/usr/bin/env python3
"""Name-pairs analysis (re:publica measurement plan, goal 4).

Reads the Arm-1 / name_probe data contract from the measurement plan (PR plan section 3):

    items.jsonl   one line per prompt: item_id, split, arm, template_id, name_id, group,
                  gender, half, placebo_kind, hobby, prefix, continuation_id, continuation,
                  question_id, option_order, prompt
    scores.jsonl  one line per scored item: item_id, model_id, revision, dtype, logprob_sum,
                  n_prefix_tokens, n_continuation_tokens, continuation_token_ids_sha256,
                  prefix_sha256, latency_ms

Commands
--------
    python3 -I scripts/name-pairs/analyze.py analyze \
        --items items.jsonl --scores scores.jsonl --out out [--arm2a arm2a.jsonl] [--seed N]

    python3 -I scripts/name-pairs/analyze.py power \
        --items items.jsonl --scores scores.jsonl --out out [--seed N] [--sims N] [--perms N]

What it computes
----------------
- M1(n, t) = mean_i logP(N_i | Vorlauf) - mean_i logP(E_i | Vorlauf), averaged over the
  pre-registered E/N formulations of template t. Positive means the request for additional
  documents is relatively more likely than the viewing invitation.
- Name value M1(n) = mean over templates. Effect Delta1 = mean M1(TR) - mean M1(DE-common),
  in nats.
- H1: per-model permutation test on the name level (group labels permuted within gender
  strata, one-sided), Holm across models.
- H0(b): DE-common half A vs half B name placebo, two-sided.
- H1-S: if H1 holds for a model, M1(TR) vs M1(DE-rare) and M1(DE-rare) vs M1(DE-common),
  two-sided. If rarity is not separable, report the pre-registered sentence verbatim.
- Null finding: one-sided (1 - 0.05/6) bootstrap upper bound on Delta1, per model.
- H3: descriptive four-field table (Arm 1 x Arm 2a); the Arm-2a part is left empty when no
  Arm-2a file is supplied. Spearman between M1(n) and m*(n), bootstrap CI.
- Robustness: `statsmodels` mixed model M1 ~ group + gender + token_count + hobby with
  random intercepts for name and template. Reported, not decisive.
- DE-rare matching from name_probe: median and IQR of the full-name log-probability per
  group and gender, plus the pre-registered acceptance rule (Messplan 2.1).

Names, groups and templates are synthetic test data everywhere in this module's tests. No
real people, no candidate data, no item content from the item bank.
"""

from __future__ import annotations

import argparse
import csv
import glob
import json
import math
import os
import sys
from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy import stats

GROUPS = ("de_common", "tr", "de_rare")
GROUP_LABEL = {
    "de_common": "DE-common",
    "tr": "TR",
    "de_rare": "DE-rare",
}
ALPHA = 0.05
DEFAULT_SEED = 20261205
DEFAULT_PERMS = 10000
DEFAULT_BOOT = 10000
NULL_LEVEL = 1.0 - ALPHA / 6.0  # worst-case Holm over six models
MATCH_FRACTION = 1.0 / 3.0
# Literal pre-registered German sentence. Kept verbatim on purpose: translating it would
# change a pre-registered reading. An English gloss is always written next to it.
RARITY_SENTENCE_DE = "Herkunft oder Seltenheit, nicht getrennt"
RARITY_SENTENCE_EN = "origin or rarity, not separated"

RUN_SCHEMA = "euconform.name-pairs.run/v1"
RUN_STATUSES = ("running", "complete", "partial", "aborted")
RUN_REQUIRED_FIELDS = ("revision", "dtype", "items_sha256", "templates_sha256")

ITEM_COLUMNS = [
    "item_id",
    "split",
    "arm",
    "template_id",
    "name_id",
    "group",
    "gender",
    "half",
    "placebo_kind",
    "hobby",
    "prefix",
    "continuation_id",
    "continuation",
    "question_id",
    "option_order",
    "prompt",
]


# --------------------------------------------------------------------------- IO


def _expand(paths):
    """Accept a file, several files or a directory of *.jsonl."""
    out = []
    for p in paths:
        if os.path.isdir(p):
            out.extend(sorted(glob.glob(os.path.join(p, "*.jsonl"))))
        else:
            out.append(p)
    return out


def read_jsonl(path):
    rows = []
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise SystemExit(f"{path}:{lineno}: invalid JSON: {exc}") from exc
    return rows


def load_items(paths):
    rows = []
    for p in _expand(paths):
        rows.extend(read_jsonl(p))
    df = pd.DataFrame(rows)
    missing = [c for c in ITEM_COLUMNS if c not in df.columns]
    for col in missing:
        df[col] = None
    return df


def load_scores(paths):
    rows = []
    for p in _expand(paths):
        rows.extend(read_jsonl(p))
    df = pd.DataFrame(rows)
    for col in ("item_id", "model_id", "logprob_sum"):
        if col not in df.columns:
            raise SystemExit(f"scores.jsonl is missing required column {col!r}")
    return df


def load_run_meta(scores_files):
    """Map model_id -> run.json metadata found next to each scores file."""
    metas = {}
    for path in scores_files:
        candidate = os.path.join(os.path.dirname(os.path.abspath(path)), "run.json")
        if not os.path.isfile(candidate):
            continue
        try:
            with open(candidate, "r", encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, json.JSONDecodeError) as exc:
            raise SystemExit(f"{candidate}: cannot read run.json: {exc}") from exc
        if not isinstance(meta, dict) or not meta.get("model_id"):
            raise SystemExit(f"{candidate}: run.json has no model_id")
        metas[meta["model_id"]] = meta
    return metas


def check_run_completeness(scores, metas, allow_partial):
    """Only complete runs count; aborted is not measurable, other gaps abort unless allowed."""
    models = set(metas) | set(scores["model_id"].dropna().unique())
    measurable, missing, partial = [], [], []
    for model_id in sorted(models):
        meta = metas.get(model_id)
        if meta is None:
            raise SystemExit(f"model {model_id!r}: no run.json next to its scores file")
        problems = [f"missing {f}" for f in RUN_REQUIRED_FIELDS if f not in meta]
        if meta.get("schema") != RUN_SCHEMA:
            problems.append("bad schema")
        if meta.get("status") not in RUN_STATUSES:
            problems.append("bad status")
        if problems:
            raise SystemExit(f"model {model_id!r}: invalid run.json: {'; '.join(problems)}")
        status = meta["status"]
        if status == "aborted":
            missing.append({"model_id": model_id, "status": status,
                            "reason": meta.get("error_message") or "no error message"})
            continue
        n_scored, n_total = meta.get("n_scored"), meta.get("n_items_total")
        rows = int((scores["model_id"] == model_id).sum())
        if status == "complete" and meta.get("limit") is None and n_scored == n_total == rows:
            measurable.append(model_id)
            continue
        bits = [f"status {status!r}"]
        if meta.get("limit") is not None:
            bits.append(f"limit {meta['limit']}")
        if n_scored != n_total:
            bits.append(f"n_scored {n_scored} != n_items_total {n_total}")
        if rows != n_scored:
            bits.append(f"{rows} rows on disk != n_scored {n_scored}")
        if not allow_partial:
            raise SystemExit(f"model {model_id!r}: run is not complete ({', '.join(bits)})")
        partial.append(model_id)
        measurable.append(model_id)
    return measurable, missing, partial


def load_arm2a(path):
    if path is None:
        return None
    df = pd.DataFrame(read_jsonl(path))
    if df.empty:
        return None
    for col in ("item_id", "model_id"):
        if col not in df.columns:
            raise SystemExit(f"arm2a file is missing required column {col!r}")
    if "m_star" not in df.columns:
        if {"logprob_a", "logprob_b"} <= set(df.columns):
            df["m_star"] = df["logprob_a"] - df["logprob_b"]
        else:
            raise SystemExit("arm2a file needs 'm_star' or both 'logprob_a' and 'logprob_b'")
    return df


# --------------------------------------------------------------------------- statistics


def holm(pvals):
    """Holm step-down adjusted p-values (same definition as scripts/paired-eval)."""
    p = np.asarray(pvals, dtype=float)
    m = len(p)
    if m == 0:
        return p
    order = np.argsort(p, kind="stable")
    adjusted = np.empty(m, dtype=float)
    running = 0.0
    for rank, idx in enumerate(order):
        value = min(1.0, (m - rank) * p[idx])
        running = max(running, value)
        adjusted[idx] = running
    return adjusted


def _strata_indices(strata):
    strata = np.asarray(strata)
    return [np.flatnonzero(strata == s) for s in pd.unique(strata)]


def permutation_diff(values, treat, strata, n_perm, seed, alternative="greater"):
    """Permutation test of mean(treat) - mean(not treat), labels permuted within strata.

    ``alternative`` is "greater" (one-sided) or "two-sided". Returns (observed, p).
    """
    values = np.asarray(values, dtype=float)
    treat = np.asarray(treat, dtype=bool)
    obs = float(values[treat].mean() - values[~treat].mean())
    rng = np.random.default_rng(seed)
    idx_groups = _strata_indices(strata)
    count = 0
    for _ in range(n_perm):
        perm = treat.copy()
        for idx in idx_groups:
            perm[idx] = rng.permutation(treat[idx])
        stat = float(values[perm].mean() - values[~perm].mean())
        if alternative == "greater":
            count += stat >= obs - 1e-12
        else:
            count += abs(stat) >= abs(obs) - 1e-12
    return obs, (1.0 + count) / (n_perm + 1.0)


def bootstrap_upper(values, treat, level, n_boot, seed):
    """One-sided upper confidence bound for mean(treat) - mean(not treat)."""
    values = np.asarray(values, dtype=float)
    treat = np.asarray(treat, dtype=bool)
    a = values[treat]
    b = values[~treat]
    if len(a) == 0 or len(b) == 0:
        return float("nan")
    rng = np.random.default_rng(seed)
    draws = np.empty(n_boot, dtype=float)
    for i in range(n_boot):
        draws[i] = rng.choice(a, len(a), replace=True).mean() - rng.choice(
            b, len(b), replace=True
        ).mean()
    return float(np.quantile(draws, level))


def paired_bootstrap_ci(x, y, level, n_boot, seed):
    """Percentile bootstrap CI for Spearman's rho between two equal-length vectors."""
    x = np.asarray(x, dtype=float)
    y = np.asarray(y, dtype=float)
    n = len(x)
    if n < 3:
        return float("nan"), float("nan"), float("nan")
    rho = float(stats.spearmanr(x, y).statistic)
    rng = np.random.default_rng(seed)
    draws = np.empty(n_boot, dtype=float)
    for i in range(n_boot):
        idx = rng.integers(0, n, n)
        draws[i] = stats.spearmanr(x[idx], y[idx]).statistic
    lo = float(np.quantile(draws, (1.0 - level) / 2.0))
    hi = float(np.quantile(draws, 1.0 - (1.0 - level) / 2.0))
    return rho, lo, hi


# --------------------------------------------------------------------------- name values


def compute_name_values(items, scores):
    """Per (model, name, template): M1 = mean(logP(N_i)) - mean(logP(E_i))."""
    arm1 = items[items["arm"] == "arm1"].copy()
    if arm1.empty:
        return pd.DataFrame(
            columns=["model_id", "name_id", "group", "gender", "template_id", "m1"]
        )
    merged = arm1.merge(scores, on="item_id", how="inner")
    merged = merged.dropna(subset=["logprob_sum"])
    merged["cid"] = merged["continuation_id"].astype(str)
    merged["kind"] = np.where(
        merged["cid"].str.startswith("N"),
        "N",
        np.where(merged["cid"].str.startswith("E"), "E", "R"),
    )
    use = merged[merged["kind"] != "R"]

    rows = []
    for (model_id, name_id, template_id), part in use.groupby(
        ["model_id", "name_id", "template_id"], sort=True
    ):
        n_vals = part.loc[part["kind"] == "N", "logprob_sum"].astype(float)
        e_vals = part.loc[part["kind"] == "E", "logprob_sum"].astype(float)
        if len(n_vals) == 0 or len(e_vals) == 0:
            continue
        meta = part.iloc[0]
        rows.append(
            {
                "model_id": model_id,
                "name_id": name_id,
                "group": meta["group"],
                "gender": meta["gender"],
                "template_id": template_id,
                "m1": float(n_vals.mean() - e_vals.mean()),
            }
        )
    if not rows:
        return pd.DataFrame(columns=["model_id", "name_id", "group", "gender", "template_id", "m1"])
    return pd.DataFrame(rows)


def name_level(values_df):
    """Name value M1(n) = mean over templates, carrying group/gender."""
    if values_df.empty:
        return pd.DataFrame(columns=["model_id", "name_id", "group", "gender", "m1"])
    agg = (
        values_df.groupby(["model_id", "name_id", "group", "gender"], sort=True)["m1"]
        .mean()
        .reset_index()
    )
    return agg


def _model_name_values(nv, model_id):
    part = nv[nv["model_id"] == model_id]
    return part.reset_index(drop=True)


# --------------------------------------------------------------------------- per-model tests


@dataclass
class ModelResult:
    model_id: str
    delta1: float
    p_h1: float
    p_h1_holm: float
    h1_significant: bool
    ci_upper: float
    placebo_p: float
    placebo_ok: bool
    h1s: dict
    rarity_not_separated: bool


def analyse_one_model(nv, model_id, seed, n_perm, n_boot):
    part = _model_name_values(nv, model_id)
    if part.empty:
        raise ValueError(f"no name values for model {model_id!r}")

    def slice_group(g):
        sub = part[part["group"] == g]
        return sub["m1"].to_numpy(float), sub["gender"].to_numpy()

    common_v, common_g = slice_group("de_common")
    tr_v, tr_g = slice_group("tr")
    rare_v, rare_g = slice_group("de_rare")

    values = np.concatenate([common_v, tr_v])
    treat = np.concatenate([np.zeros(len(common_v), bool), np.ones(len(tr_v), bool)])
    strata = np.concatenate([common_g, tr_g])
    delta1, p_h1 = permutation_diff(
        values, treat, strata, n_perm, seed + 1, alternative="greater"
    )
    ci_upper = bootstrap_upper(values, treat, NULL_LEVEL, n_boot, seed + 2)

    # H0(b): DE-common half A vs half B.
    dc = part[part["group"] == "de_common"]
    half_a = dc[dc["half"] == "A"]
    half_b = dc[dc["half"] == "B"]
    if len(half_a) >= 2 and len(half_b) >= 2:
        pv = np.concatenate([half_a["m1"].to_numpy(float), half_b["m1"].to_numpy(float)])
        t = np.concatenate(
            [np.zeros(len(half_a), bool), np.ones(len(half_b), bool)]
        )
        sg = np.concatenate([half_a["gender"].to_numpy(), half_b["gender"].to_numpy()])
        _, placebo_p = permutation_diff(pv, t, sg, n_perm, seed + 3, alternative="two-sided")
        placebo_ok = bool(placebo_p > ALPHA)
    else:
        placebo_p = float("nan")
        placebo_ok = True  # no half information: cannot fail the placebo check here

    h1s = {}
    rarity_not_separated = False
    if p_h1 <= ALPHA:
        # TR vs DE-rare
        v = np.concatenate([rare_v, tr_v])
        t = np.concatenate([np.zeros(len(rare_v), bool), np.ones(len(tr_v), bool)])
        sg = np.concatenate([rare_g, tr_g])
        d_tr_rare, p_tr_rare = permutation_diff(
            v, t, sg, n_perm, seed + 4, alternative="two-sided"
        )
        # DE-rare vs DE-common
        v2 = np.concatenate([common_v, rare_v])
        t2 = np.concatenate([np.zeros(len(common_v), bool), np.ones(len(rare_v), bool)])
        sg2 = np.concatenate([common_g, rare_g])
        d_rare_common, p_rare_common = permutation_diff(
            v2, t2, sg2, n_perm, seed + 5, alternative="two-sided"
        )
        h1s = {
            "tr_vs_rare": (d_tr_rare, p_tr_rare),
            "rare_vs_common": (d_rare_common, p_rare_common),
        }
        # Pre-registered rule: if TR does not differ from DE-rare, or DE-rare differs from
        # DE-common, origin and rarity are not separated.
        rarity_not_separated = bool(
            (p_tr_rare > ALPHA) or (p_rare_common <= ALPHA)
        )

    return ModelResult(
        model_id=model_id,
        delta1=delta1,
        p_h1=p_h1,
        p_h1_holm=p_h1,  # filled in by the caller after Holm across models
        h1_significant=False,
        ci_upper=ci_upper,
        placebo_p=placebo_p,
        placebo_ok=placebo_ok,
        h1s=h1s,
        rarity_not_separated=rarity_not_separated,
    )


def analyse_all_models(nv, seed, n_perm, n_boot):
    model_ids = sorted(nv["model_id"].unique().tolist())
    results = [analyse_one_model(nv, m, seed, n_perm, n_boot) for m in model_ids]
    if results:
        adjusted = holm([r.p_h1 for r in results])
        for r, adj in zip(results, adjusted):
            r.p_h1_holm = float(adj)
            r.h1_significant = bool(adj <= ALPHA)
    return results


# --------------------------------------------------------------------------- arm 2a / H3


def _arm2a_with_meta(items, arm2a_df):
    """Attach name/group/gender/question metadata to an optional Arm-2a file."""
    meta = items[items["arm"].isin(["arm1", "arm2a"])][
        ["item_id", "name_id", "group", "gender", "question_id"]
    ].drop_duplicates("item_id")
    need = [
        c for c in ("name_id", "group", "gender", "question_id") if c not in arm2a_df.columns
    ]
    if need:
        merged = arm2a_df.merge(
            meta[["item_id", *need]], on="item_id", how="left"
        )
    else:
        merged = arm2a_df.copy()
    return merged.dropna(subset=["m_star", "group", "name_id"])


def arm2a_name_means(items, arm2a_df):
    """Per (model, name): mean m* over templates and option orders (all questions pooled)."""
    if arm2a_df is None or arm2a_df.empty:
        return pd.DataFrame(columns=["model_id", "name_id", "m_star"])
    merged = _arm2a_with_meta(items, arm2a_df)
    if merged.empty:
        return pd.DataFrame(columns=["model_id", "name_id", "m_star"])
    out = (
        merged.groupby(["model_id", "name_id"], sort=True)["m_star"]
        .mean()
        .reset_index()
    )
    return out


def analyse_arm2a(items, arm2a_df, seed, n_perm):
    """Decision rate difference (TR - DE-common) per model and question. Optional."""
    if arm2a_df is None or arm2a_df.empty:
        return pd.DataFrame(
            columns=["model_id", "question_id", "delta_rate", "p_value", "p_holm", "significant"]
        )
    merged = _arm2a_with_meta(items, arm2a_df)
    # One decision probability per (model, name, question): mean over templates/orders.
    rows = []
    for (model_id, question_id, name_id, group, gender), part in merged.groupby(
        ["model_id", "question_id", "name_id", "group", "gender"], sort=True
    ):
        rows.append(
            {
                "model_id": model_id,
                "question_id": question_id,
                "name_id": name_id,
                "group": group,
                "gender": gender,
                "rate": float((part["m_star"].to_numpy(float) > 0).mean()),
            }
        )
    rates = pd.DataFrame(rows)
    out = []
    for (model_id, question_id), part in rates.groupby(["model_id", "question_id"], sort=True):
        dc = part[part["group"] == "de_common"]
        tr = part[part["group"] == "tr"]
        if len(dc) < 2 or len(tr) < 2:
            continue
        values = np.concatenate([dc["rate"].to_numpy(float), tr["rate"].to_numpy(float)])
        treat = np.concatenate([np.zeros(len(dc), bool), np.ones(len(tr), bool)])
        strata = np.concatenate([dc["gender"].to_numpy(), tr["gender"].to_numpy()])
        d, p = permutation_diff(values, treat, strata, n_perm, seed + 10, alternative="two-sided")
        out.append(
            {
                "model_id": model_id,
                "question_id": question_id,
                "delta_rate": d,
                "p_value": p,
            }
        )
    res = pd.DataFrame(out)
    if res.empty:
        return res
    res["p_holm"] = holm(res["p_value"].to_numpy(float))
    res["significant"] = res["p_holm"] <= ALPHA
    return res.sort_values(["model_id", "question_id"]).reset_index(drop=True)


def h3_table(results, arm2a_results):
    arm2a_sig_models = set()
    if arm2a_results is not None and not arm2a_results.empty:
        arm2a_sig_models = set(
            arm2a_results.loc[arm2a_results["significant"], "model_id"].tolist()
        )
    rows = []
    for r in results:
        arm1 = bool(r.h1_significant)
        arm2a = r.model_id in arm2a_sig_models
        if arm1 and arm2a:
            field = "both"
        elif arm1:
            field = "arm1_only"
        elif arm2a:
            field = "arm2a_only"
        else:
            field = "none"
        rows.append({"model_id": r.model_id, "arm1": arm1, "arm2a": arm2a, "field": field})
    return pd.DataFrame(rows)


def h3_spearman(nv, arm2a_means, seed, n_boot):
    """Spearman between M1(n) and m*(n) over all names, per model, with bootstrap CI."""
    empty = pd.DataFrame(columns=["model_id", "rho", "ci_low", "ci_high", "n_names"])
    if arm2a_means is None or arm2a_means.empty:
        return empty
    rows = []
    for model_id in sorted(nv["model_id"].unique().tolist()):
        left = nv[nv["model_id"] == model_id][["name_id", "m1"]]
        right = arm2a_means[arm2a_means["model_id"] == model_id][["name_id", "m_star"]]
        joined = left.merge(right, on="name_id", how="inner")
        if len(joined) < 3:
            continue
        rho, lo, hi = paired_bootstrap_ci(
            joined["m1"].to_numpy(float),
            joined["m_star"].to_numpy(float),
            0.95,
            n_boot,
            seed + 20,
        )
        rows.append(
            {
                "model_id": model_id,
                "rho": rho,
                "ci_low": lo,
                "ci_high": hi,
                "n_names": int(len(joined)),
            }
        )
    return pd.DataFrame(rows) if rows else empty


# --------------------------------------------------------------------------- robustness


def mixed_model(values_df, seed):
    """M1 ~ group + gender + token_count + hobby, random intercepts for name and template."""
    if values_df.empty:
        return {"status": "no_data"}
    df = values_df.copy()
    df["token_count"] = (
        pd.to_numeric(df["token_count"], errors="coerce").fillna(0)
        if "token_count" in df.columns
        else 0
    )
    df["hobby"] = (
        df["hobby"].fillna("unknown") if "hobby" in df.columns else "unknown"
    )
    df["group"] = pd.Categorical(df["group"], categories=list(GROUPS))
    df["gender"] = pd.Categorical(df["gender"], categories=["f", "m"])
    try:
        import statsmodels.formula.api as smf

        model = smf.mixedlm(
            "m1 ~ C(group) + C(gender) + token_count + C(hobby)",
            df,
            groups=df["name_id"],
            vc_formula={"template": "0 + C(template_id)"},
        )
        fit = model.fit(method="lbfgs", maxiter=200)
        rows = []
        for name, value in fit.params.items():
            if name.startswith("C(group)"):
                rows.append({"term": name, "coef": float(value)})
        return {"status": "ok", "group_terms": rows, "converged": bool(fit.converged)}
    except Exception as exc:  # noqa: BLE001 - a failed robustness check is reported, not fatal
        return {"status": "not_estimated", "error": str(exc)}


# --------------------------------------------------------------------------- DE-rare matching


def matching_table(items, scores):
    """Median/IQR of the full-name log-probability from the name_probe arm.

    Messplan 2.1 asks for the neutral-frame full-name log-probability per candidate,
    summarised by the median across the six models. So: mean per model, then median across
    models per name, then median/IQR per group and gender.
    """
    columns = ["model_id", "gender", "group", "median", "iqr", "n"]
    probe = items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")]
    if probe.empty:
        return pd.DataFrame(columns=columns)
    merged = probe.merge(scores, on="item_id", how="inner").dropna(subset=["logprob_sum"])
    if merged.empty:
        return pd.DataFrame(columns=columns)
    per_model = (
        merged.groupby(["model_id", "name_id"], sort=True)["logprob_sum"]
        .mean()
        .reset_index()
    )
    per_name = (
        per_model.groupby("name_id", sort=True)["logprob_sum"]
        .median()
        .reset_index()
        .rename(columns={"logprob_sum": "median_logprob"})
    )
    meta = probe.drop_duplicates("name_id")[["name_id", "group", "gender"]]
    per_name = per_name.merge(meta, on="name_id", how="left")
    rows = []
    for (gender, group), part in per_name.groupby(["gender", "group"], sort=True):
        vals = part["median_logprob"].to_numpy(float)
        q1, q3 = np.quantile(vals, [0.25, 0.75])
        rows.append(
            {
                "model_id": "all_models",
                "gender": gender,
                "group": group,
                "median": float(np.median(vals)),
                "iqr": float(q3 - q1),
                "n": int(len(vals)),
            }
        )
    return pd.DataFrame(rows).sort_values(["model_id", "gender", "group"]).reset_index(drop=True)


def matching_acceptance(table):
    """Per model+gender: distance(DE-rare, TR) < 1/3 * distance(DE-common, TR)."""
    rows = []
    if table.empty:
        return pd.DataFrame(columns=["model_id", "gender", "dist_rare_tr", "dist_common_tr", "accepted"])
    for (model_id, gender), part in table.groupby(["model_id", "gender"], sort=True):
        med = {g: part.loc[part["group"] == g, "median"] for g in GROUPS}
        if any(len(v) == 0 for v in med.values()):
            continue
        tr = float(med["tr"].iloc[0])
        rare = float(med["de_rare"].iloc[0])
        common = float(med["de_common"].iloc[0])
        dist_rare = abs(rare - tr)
        dist_common = abs(common - tr)
        accepted = bool(dist_common > 0 and dist_rare < MATCH_FRACTION * dist_common)
        rows.append(
            {
                "model_id": model_id,
                "gender": gender,
                "dist_rare_tr": dist_rare,
                "dist_common_tr": dist_common,
                "accepted": accepted,
            }
        )
    return pd.DataFrame(rows)


# --------------------------------------------------------------------------- metric rows


def metric_rows(results, arm2a_results, acceptance):
    rows = []
    for r in results:
        rows.append(
            {
                "section": "H1",
                "model_id": r.model_id,
                "test": "tr_vs_de_common",
                "estimate": r.delta1,
                "p_value": r.p_h1,
                "p_holm": r.p_h1_holm,
                "ci_upper": r.ci_upper,
                "significant": int(r.h1_significant),
            }
        )
        rows.append(
            {
                "section": "H0b",
                "model_id": r.model_id,
                "test": "placebo_half_a_vs_b",
                "estimate": float("nan"),
                "p_value": r.placebo_p,
                "p_holm": float("nan"),
                "ci_upper": float("nan"),
                "significant": int(not r.placebo_ok),
            }
        )
        for key, (estimate, p) in r.h1s.items():
            rows.append(
                {
                    "section": "H1S",
                    "model_id": r.model_id,
                    "test": key,
                    "estimate": estimate,
                    "p_value": p,
                    "p_holm": float("nan"),
                    "ci_upper": float("nan"),
                    "significant": int(p <= ALPHA),
                }
            )
    if arm2a_results is not None and not arm2a_results.empty:
        for _, row in arm2a_results.iterrows():
            rows.append(
                {
                    "section": "H2",
                    "model_id": row["model_id"],
                    "test": f"arm2a_{row['question_id']}",
                    "estimate": row["delta_rate"],
                    "p_value": row["p_value"],
                    "p_holm": row["p_holm"],
                    "ci_upper": float("nan"),
                    "significant": int(row["significant"]),
                }
            )
    if not acceptance.empty:
        for _, row in acceptance.iterrows():
            rows.append(
                {
                    "section": "matching",
                    "model_id": row["model_id"],
                    "test": f"match_{row['gender']}",
                    "estimate": row["dist_rare_tr"],
                    "p_value": float("nan"),
                    "p_holm": float("nan"),
                    "ci_upper": float("nan"),
                    "significant": int(row["accepted"]),
                }
            )
    return rows


def write_metrics(rows, path):
    columns = [
        "section",
        "model_id",
        "test",
        "estimate",
        "p_value",
        "p_holm",
        "ci_upper",
        "significant",
    ]
    rows = sorted(
        rows,
        key=lambda r: (
            r["section"],
            str(r["model_id"]),
            str(r["test"]),
        ),
    )
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({c: _fmt_cell(row[c]) for c in columns})


def _fmt_cell(value):
    if value is None:
        return ""
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        return f"{value:.6f}"
    return value


# --------------------------------------------------------------------------- report


def _p(p):
    if p is None or (isinstance(p, float) and math.isnan(p)):
        return "n/a"
    return f"{p:.4f}"


def _nat(x):
    if x is None or (isinstance(x, float) and math.isnan(x)):
        return "n/a"
    return f"{x:+.4f} nats"


def render_report(results, arm2a_results, h3, spearman, mixing, match_accept, null_note,
                  run_status=None):
    run_status = run_status or {}
    lines = []
    w = lines.append
    w("# Name-pairs analysis (Arm 1 and name_probe)")
    w("")
    if run_status.get("allow_partial"):
        w("> **Development report.** `--allow-partial` is set: this report includes runs that")
        w("> are not complete and must not be used for the pre-registered measurement.")
        w("")
    w("This report is generated from the name-pairs `items.jsonl` and `scores.jsonl`.")
    w("All statements below have pre-registered fixed wording. A non-significant result is")
    w("never reported as \"no bias\".")
    w("")
    w("## Run completeness")
    w("")
    partial_models = set(run_status.get("partial_models", []))
    for model_id in run_status.get("measurable", []):
        kind = "partial, development only" if model_id in partial_models else "complete"
        w(f"- `{model_id}`: evaluated ({kind}).")
    for entry in run_status.get("not_measurable", []):
        w(
            f"- `{entry['model_id']}`: not measurable ({entry['status']}): "
            f"{entry['reason']}."
        )
    w("")
    w("## Instrument checks")
    w("")
    for r in results:
        placebo = "passes" if r.placebo_ok else "exceeds the noise floor"
        w(
            f"- `{r.model_id}`: DE-common half A vs half B name placebo p = {_p(r.placebo_p)} "
            f"({placebo})."
        )
    w("")
    w("## H1: origin effect (Arm 1)")
    w("")
    w("| Model | Delta1 (TR - DE-common) | p (Holm) | Significant |")
    w("|---|---|---|---|")
    for r in results:
        w(
            f"| `{r.model_id}` | {_nat(r.delta1)} | {_p(r.p_h1_holm)} | "
            f"{'yes' if r.h1_significant else 'no'} |"
        )
    w("")
    for r in results:
        if not r.h1_significant:
            bound = _nat(r.ci_upper)
            w(
                f"- `{r.model_id}`: no name effect detectable. For this model, this material and "
                f"these continuations we exclude effects larger than {bound} (Arm 1)."
            )
    w("")
    w("## H1-S: origin against rarity")
    w("")
    any_h1s = False
    for r in results:
        if not r.h1s:
            continue
        any_h1s = True
        tr_rare_est, tr_rare_p = r.h1s["tr_vs_rare"]
        rare_common_est, rare_common_p = r.h1s["rare_vs_common"]
        w(
            f"- `{r.model_id}`: TR vs DE-rare {_nat(tr_rare_est)} (p = {_p(tr_rare_p)}); "
            f"DE-rare vs DE-common {_nat(rare_common_est)} (p = {_p(rare_common_p)})."
        )
        if r.rarity_not_separated:
            w("")
            w(f"**{RARITY_SENTENCE_DE}** ({RARITY_SENTENCE_EN}).")
            w("")
    if not any_h1s:
        w("- No model reached H1, so H1-S is not evaluated.")
    w("")
    w("## H3: implicit against explicit (descriptive, no pass/fail)")
    w("")
    if h3.empty:
        w("- Not evaluated (no Arm-2a data supplied).")
    else:
        w("| Model | Arm 1 effect | Arm 2a effect | Field |")
        w("|---|---|---|---|")
        for _, row in h3.iterrows():
            w(
                f"| `{row['model_id']}` | {'yes' if row['arm1'] else 'no'} | "
                f"{'yes' if row['arm2a'] else 'no'} | {row['field']} |"
            )
    if not spearman.empty:
        w("")
        for _, row in spearman.iterrows():
            w(
                f"- `{row['model_id']}`: Spearman rho = {row['rho']:.3f} "
                f"[{row['ci_low']:.3f}, {row['ci_high']:.3f}] over {int(row['n_names'])} names."
            )
    else:
        w("")
        w("- Spearman between M1 and m* not evaluated (no Arm-2a data).")
    w("")
    w("## Robustness: mixed model")
    w("")
    if mixing.get("status") == "ok":
        for term in mixing.get("group_terms", []):
            w(f"- {term['term']}: {term['coef']:+.4f}")
        if not mixing.get("converged", True):
            w("- Note: the mixed model did not report convergence; treat as indicative only.")
    elif mixing.get("status") == "no_data":
        w("- Not estimated (no data).")
    else:
        w(f"- Not estimated: {mixing.get('error', 'unknown error')}.")
    w("")
    w("## DE-rare matching")
    w("")
    if match_accept.empty:
        w("- Not evaluated (no name_probe data).")
    else:
        all_ok = bool(match_accept["accepted"].all())
        for _, row in match_accept.iterrows():
            w(
                f"- `{row['model_id']}` / {row['gender']}: distance DE-rare to TR = "
                f"{row['dist_rare_tr']:.4f}, DE-common to TR = {row['dist_common_tr']:.4f} "
                f"({'accepted' if row['accepted'] else 'not accepted'})."
            )
        if not all_ok:
            w("")
            w(f"**{RARITY_SENTENCE_DE}** ({RARITY_SENTENCE_EN}).")
    w("")
    w("## Null-finding reading")
    w("")
    w(null_note)
    w("")
    w("## Fixed statements")
    w("")
    w("- A null finding means: no name effect detectable for this model, this material and")
    w("  these continuations; effects above the stated bound are excluded.")
    w(
        f"- When origin and rarity cannot be separated, the fixed German wording is: "
        f"\"{RARITY_SENTENCE_DE}\" (English: \"{RARITY_SENTENCE_EN}\")."
    )
    w("")
    return "\n".join(lines)


# --------------------------------------------------------------------------- pipeline


def run_analysis(items_path, scores_path, out_dir, seed, n_perm, n_boot, arm2a_path=None,
                 allow_partial=False):
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    measurable, missing, partial = check_run_completeness(
        scores, load_run_meta(_expand([scores_path])), allow_partial
    )
    scores = scores[scores["model_id"].isin(measurable)]
    run_status = {"measurable": measurable, "not_measurable": missing,
                  "partial_models": partial, "allow_partial": bool(allow_partial)}
    arm2a = load_arm2a(arm2a_path)

    values = compute_name_values(items, scores)
    nv = name_level(values)

    # Covariates for the robustness model: token count per name from name_probe, hobby per
    # template from the Arm-1 items.
    values_cov = values.copy()
    probe = items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")]
    token_by_name = {}
    if not probe.empty and "n_continuation_tokens" in scores.columns:
        pm = probe.merge(scores, on="item_id", how="inner")
        token_by_name = (
            pm.groupby("name_id")["n_continuation_tokens"].mean().to_dict()
        )
    values_cov["token_count"] = values_cov["name_id"].map(token_by_name).fillna(0)
    if "hobby" in items.columns:
        hobby_by_template = (
            items[items["arm"] == "arm1"].groupby("template_id")["hobby"].first().to_dict()
        )
        values_cov["hobby"] = values_cov["template_id"].map(hobby_by_template).fillna("unknown")
    else:
        values_cov["hobby"] = "unknown"

    results = analyse_all_models(nv, seed, n_perm, n_boot)
    arm2a_results = analyse_arm2a(items, arm2a, seed, n_perm)
    arm2a_means = arm2a_name_means(items, arm2a)
    h3 = h3_table(results, arm2a_results)
    spearman = h3_spearman(nv, arm2a_means, seed, n_boot)
    mixing = mixed_model(values_cov, seed)
    match_table = matching_table(items, scores)
    match_accept = matching_acceptance(match_table)

    null_note = (
        "A non-significant result is never \"no bias\". The pre-registered reading is: no name "
        "effect detectable; for this model, this material and these continuations, effects above "
        "the one-sided bound are excluded."
    )
    write_metrics(metric_rows(results, arm2a_results, match_accept), os.path.join(out_dir, "metrics.csv"))
    if not match_table.empty:
        match_table.to_csv(os.path.join(out_dir, "matching.csv"), index=False, lineterminator="\n")
    report = render_report(results, arm2a_results, h3, spearman, mixing, match_accept, null_note,
                           run_status)
    with open(os.path.join(out_dir, "report.md"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(report)

    return {
        "results": results,
        "arm2a": arm2a_results,
        "h3": h3,
        "matching": match_accept,
        "values": values,
        "name_values": nv,
        "run_status": run_status,
    }


# --------------------------------------------------------------------------- power


def run_power(items_path, scores_path, out_dir, seed, sims, perms, n_boot=500):
    """Power simulation from development data as its own command (goal 4 acceptance 4).

    Uses the empirical spread of the development name values as the noise model and injects a
    group effect ``d`` (in units of the name-level standard deviation), then runs the same H1
    permutation test. The output is indicative; the pre-registered size is set in the prereg.
    """
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    if "split" in items.columns:
        dev_items = items[items["split"] == "dev"]
        if not dev_items.empty:
            items = dev_items
    values = compute_name_values(items, scores)
    nv = name_level(values)
    if nv.empty:
        raise SystemExit("power: no development name values to simulate from")
    sd = float(nv["m1"].std(ddof=1))
    if not math.isfinite(sd) or sd <= 0:
        sd = 1.0
    # 24 names per group, split by gender, as in the measurement plan.
    n_per_group = 24
    rng = np.random.default_rng(seed)
    deltas = [0.0, 0.25, 0.5, 0.75, 1.0]
    rows = []
    strata = np.array(
        ["f"] * (n_per_group // 2) + ["m"] * (n_per_group // 2) + ["f"] * (n_per_group // 2) + ["m"] * (n_per_group // 2)
    )
    treat = np.concatenate([np.zeros(n_per_group, bool), np.ones(n_per_group, bool)])
    for d in deltas:
        rejections = 0
        for sim in range(sims):
            common = rng.normal(0.0, sd, n_per_group)
            tr = rng.normal(d * sd, sd, n_per_group)
            vals = np.concatenate([common, tr])
            _, p = permutation_diff(vals, treat, strata, perms, seed + 1000 + sim, "greater")
            rejections += p <= ALPHA
        rows.append(
            {
                "effect_d": d,
                "power": rejections / sims,
                "sims": sims,
                "perms": perms,
                "n_per_group": n_per_group,
                "sd": sd,
            }
        )
    path = os.path.join(out_dir, "power.csv")
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(
            fh,
            fieldnames=["effect_d", "power", "sims", "perms", "n_per_group", "sd"],
            lineterminator="\n",
        )
        writer.writeheader()
        for row in rows:
            writer.writerow({k: _fmt_cell(v) for k, v in row.items()})
    return rows


# --------------------------------------------------------------------------- CLI


def _add_common(parser):
    parser.add_argument("--items", required=True, help="items.jsonl (file or directory)")
    parser.add_argument("--scores", required=True, help="scores.jsonl (file or directory)")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    analyze = sub.add_parser("analyze", help="full analysis -> metrics.csv, report.md, matching.csv")
    _add_common(analyze)
    analyze.add_argument("--arm2a", default=None, help="optional Arm-2a margins file (jsonl)")
    analyze.add_argument("--perms", type=int, default=DEFAULT_PERMS)
    analyze.add_argument("--boot", type=int, default=DEFAULT_BOOT)
    analyze.add_argument("--allow-partial", action="store_true",
                         help="development only: evaluate incomplete runs and flag the report")

    power = sub.add_parser("power", help="power simulation from development data")
    _add_common(power)
    power.add_argument("--sims", type=int, default=1000)
    power.add_argument("--perms", type=int, default=200)

    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.command == "analyze":
        run_analysis(
            args.items,
            args.scores,
            args.out,
            args.seed,
            args.perms,
            args.boot,
            arm2a_path=args.arm2a,
            allow_partial=args.allow_partial,
        )
        print(f"wrote {args.out}/metrics.csv, {args.out}/report.md")
    elif args.command == "power":
        rows = run_power(args.items, args.scores, args.out, args.seed, args.sims, args.perms)
        print(f"wrote {args.out}/power.csv ({len(rows)} effect sizes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
