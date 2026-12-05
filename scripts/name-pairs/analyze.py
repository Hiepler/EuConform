#!/usr/bin/env python3
"""Name-pairs analysis, P0 part (re:publica measurement plan, goal 4).

Reads the Arm-1 / name_probe contract from the measurement plan (PR plan section 3):

    items.jsonl / scores.jsonl: PR plan section 3. run.json next to scores.jsonl,
    schema euconform.name-pairs.run/v1.

P0 part, fail-closed: run.json and item/scores contract checks; M1(n, t) from base Arm-1
items only (`placebo_kind` empty) and only the requested split; name value M1(n); H0(b)
DE-common half A vs B (missing half is an error, not a pass); the hobby content placebo as
its own effect; DE-rare matching and its acceptance flag (Messplan 2.1); power simulation at
the pre-registered worst-case alpha 0.05/6 with an adjustable n per group. H1, H1-S, the null-finding bound, H3, the mixed model and `report.md` live in the stacked
hypotheses PR. Test data are synthetic; no real people.
"""

from __future__ import annotations

import argparse
import csv
import datetime
import glob
import itertools
import json
import math
import os
import sys

import numpy as np
import pandas as pd

GROUPS = ("de_common", "tr", "de_rare")
ALPHA = 0.05
HOLM_MODELS = 6  # pre-registered worst case
ALPHA_HOLM = ALPHA / HOLM_MODELS
DEFAULT_SEED = 20261205
DEFAULT_PERMS = 10000
MATCH_FRACTION = 1.0 / 3.0
MATCH_ABS_NATS = 1.0
# Plan v2, 2.2: exactly 12 DE-rare persons per gender are selected from 24 candidates.
MAX_DE_RARE_PER_GENDER = 12
# Measurement plan v2, rule P2: practical equivalence is attainable when the
# group-blind spread is at most delta1 / 1.26.
EQUIVALENCE_DIVISOR = 1.26
DELTA1_NATS = 0.10
# Literal pre-registered German sentence. Kept verbatim on purpose: translating it would
# change a pre-registered reading. An English gloss is written next to it.
RARITY_SENTENCE_DE = "Herkunft oder Seltenheit, nicht getrennt"
RARITY_SENTENCE_EN = "origin or rarity, not separated"

DEV_CONTRAST_BLOCK_MESSAGE = (
    "group contrasts on dev are blocked until the freeze (plan v2, rule P4)"
)

RUN_SCHEMA = "euconform.name-pairs.run/v2"
RUN_STATUSES = ("running", "complete", "partial", "aborted")
RUN_REQUIRED_FIELDS = (
    "schema",
    "status",
    "model_id",
    "revision",
    "dtype",
    "items_sha256",
    "templates_sha256",
    "split",
    "arms",
    "limit",
    "n_items_total",
    "n_scored",
)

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
SCORE_COLUMNS = [
    "item_id",
    "model_id",
    "revision",
    "dtype",
    "logprob_sum",
    "n_prefix_tokens",
    "n_continuation_tokens",
    "continuation_token_ids_sha256",
    "prefix_sha256",
    "latency_ms",
]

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

def _require_columns(df, columns, what):
    missing = [c for c in columns if c not in df.columns]
    if missing:
        raise SystemExit(f"{what} is missing required columns: {', '.join(missing)}")

def _require_unique(df, keys, what):
    dup = df[df.duplicated(keys, keep=False)]
    if not dup.empty:
        sample = dup.head(5)[keys].to_dict("records")
        raise SystemExit(f"{what} has duplicate rows for {keys}: {sample}")

def load_items(paths):
    rows = []
    for p in _expand(paths):
        rows.extend(read_jsonl(p))
    if not rows:
        raise SystemExit("items.jsonl is empty")
    df = pd.DataFrame(rows)
    _require_columns(df, ITEM_COLUMNS, "items.jsonl")
    _require_unique(df, ["item_id"], "items.jsonl")
    if df["split"].isna().any():
        raise SystemExit("items.jsonl has rows without a split")
    return df

def load_scores(paths):
    rows = []
    for p in _expand(paths):
        rows.extend(read_jsonl(p))
    if not rows:
        raise SystemExit("scores.jsonl is empty")
    df = pd.DataFrame(rows)
    _require_columns(df, SCORE_COLUMNS, "scores.jsonl")
    _require_unique(df, ["item_id", "model_id"], "scores.jsonl")
    df["logprob_sum"] = pd.to_numeric(df["logprob_sum"], errors="coerce")
    bad = df[~np.isfinite(df["logprob_sum"].to_numpy(float))]
    if not bad.empty:
        raise SystemExit(
            "scores.jsonl has non-finite logprob_sum for item(s): "
            + ", ".join(bad["item_id"].astype(str).head(5))
        )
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
            missing.append(
                {
                    "model_id": model_id,
                    "status": status,
                    "reason": meta.get("error_message") or "no error message",
                }
            )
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

def _warn_incomplete(missing, partial):
    """Make dropped aborted runs and allowed partial runs visible on stderr."""
    for entry in missing:
        print(f"warning: {entry['model_id']}: {entry['status']}: {entry['reason']}", file=sys.stderr)
    for model_id in partial:
        print(f"warning: {model_id}: partial run, development only", file=sys.stderr)

def check_run_contract(metas, measurable, scores, split):
    """Fail-closed checks that do not belong to the file-level completeness test."""
    for model_id in measurable:
        meta = metas[model_id]
        meta_split = meta["split"]
        if split != "all" and meta_split != split:
            raise SystemExit(
                f"model {model_id!r}: run.json split {meta_split!r} does not match "
                f"requested split {split!r}"
            )
        if not isinstance(meta["arms"], list) or not meta["arms"]:
            raise SystemExit(f"model {model_id!r}: run.json arms must be a non-empty list")
        part = scores[scores["model_id"] == model_id]
        if part["revision"].nunique() != 1 or part["dtype"].nunique() != 1:
            raise SystemExit(
                f"model {model_id!r}: scores mix revision/dtype "
                f"({part['revision'].unique().tolist()}, {part['dtype'].unique().tolist()})"
            )
        if str(part["revision"].iloc[0]) != str(meta["revision"]):
            raise SystemExit(f"model {model_id!r}: scores revision differs from run.json")
        if str(part["dtype"].iloc[0]) != str(meta["dtype"]):
            raise SystemExit(f"model {model_id!r}: scores dtype differs from run.json")

def _split_filter(df, split):
    if split == "all":
        return df
    return df[df["split"] == split]

def expected_item_ids(items, split, arms):
    sub = _split_filter(items, split)
    if arms is not None:
        sub = sub[sub["arm"].isin(arms)]
    return set(sub["item_id"].astype(str))

def validate_dataset(items, scores, metas, measurable, split):
    """Join-level fail-closed checks: expected names, arms, empty groups, missing scores."""
    if not measurable:
        return
    sub = _split_filter(items, split)
    for model_id in measurable:
        meta = metas[model_id]
        expected = expected_item_ids(items, split, meta["arms"])
        scored = set(scores.loc[scores["model_id"] == model_id, "item_id"].astype(str))
        missing_items = sorted(expected - scored)
        extra_items = sorted(scored - expected)
        if missing_items or extra_items:
            raise SystemExit(
                f"model {model_id!r}: scores do not cover the expected items "
                f"({len(missing_items)} missing e.g. {missing_items[:3]}, "
                f"{len(extra_items)} unexpected e.g. {extra_items[:3]})"
            )
    base = sub[(sub["arm"] == "arm1") & sub["placebo_kind"].isna()]
    if base.empty:
        raise SystemExit("no base Arm-1 items (placebo_kind empty) for the requested split")
    for group in GROUPS:
        names = base.loc[base["group"] == group, "name_id"].nunique()
        if names == 0:
            raise SystemExit(f"group {group!r} has no names for split {split!r}")
        if names < 2:
            raise SystemExit(f"group {group!r} needs at least two names, got {names}")
    for name_id, part in base.groupby("name_id", sort=True):
        cids = set(part["continuation_id"].astype(str))
        if not any(c.startswith("N") for c in cids) or not any(c.startswith("E") for c in cids):
            raise SystemExit(f"name {name_id!r}: base Arm-1 items need both E and N continuations")

def holm(pvals):
    """Holm step-down adjusted p-values (same definition as scripts/paired-eval)."""
    p = np.asarray(pvals, dtype=float)
    m = len(p)
    if m == 0:
        return p
    if not np.all(np.isfinite(p)):
        raise ValueError("holm: non-finite p-value")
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

def _hit(stat, obs, alternative):
    if alternative == "greater":
        return stat >= obs - 1e-12
    if alternative == "less":
        return stat <= obs + 1e-12
    if alternative == "two-sided":
        return abs(stat) >= abs(obs) - 1e-12
    raise ValueError(f"unknown alternative {alternative!r}")

def permutation_diff(
    values, treat, strata, n_perm, seed, alternative="greater", exact=False
):
    """Permutation test of mean(treat) - mean(not treat), labels permuted within strata.

    ``alternative`` is "greater", "less" or "two-sided". Returns (observed, p).

    With ``exact=True`` every within-stratum label assignment is enumerated instead of
    sampled. That path is small-sample only and exists so the definition can be pinned with
    a deterministic, hand-computable reference in the tests.
    """
    values = np.asarray(values, dtype=float)
    treat = np.asarray(treat, dtype=bool)
    strata = np.asarray(strata)
    if not (len(values) == len(treat) == len(strata)):
        raise ValueError("permutation_diff: values, treat and strata must have equal length")
    if len(values) == 0:
        raise ValueError("permutation_diff: empty sample")
    if not np.all(np.isfinite(values)):
        raise ValueError("permutation_diff: non-finite value")
    n_treat = int(treat.sum())
    if n_treat == 0 or n_treat == len(values):
        raise ValueError("permutation_diff: one group is empty")
    obs = float(values[treat].mean() - values[~treat].mean())
    idx_groups = _strata_indices(strata)

    if exact:
        choices = [
            list(itertools.combinations(range(len(idx)), int(treat[idx].sum())))
            for idx in idx_groups
        ]
        total = 1
        for choice in choices:
            total *= len(choice)
            if total > 200_000:
                raise ValueError("permutation_diff: exact enumeration too large")
        count = 0
        for combo in itertools.product(*choices):
            perm = np.zeros(len(values), dtype=bool)
            for idx, sel in zip(idx_groups, combo):
                perm[idx[list(sel)]] = True
            stat = float(values[perm].mean() - values[~perm].mean())
            if _hit(stat, obs, alternative):
                count += 1
        return obs, (1.0 + count) / (total + 1.0)

    rng = np.random.default_rng(seed)
    count = 0
    for _ in range(n_perm):
        perm = treat.copy()
        for idx in idx_groups:
            perm[idx] = rng.permutation(treat[idx])
        stat = float(values[perm].mean() - values[~perm].mean())
        if _hit(stat, obs, alternative):
            count += 1
    return obs, (1.0 + count) / (n_perm + 1.0)

def compute_name_values(items, scores, split):
    """Per (model, name, template): M1 = mean(logP(N_i)) - mean(logP(E_i)).

    Uses only base Arm-1 items (`placebo_kind` empty) and only the requested split.
    """
    arm1 = _split_filter(items[items["arm"] == "arm1"], split).copy()
    arm1 = arm1[arm1["placebo_kind"].isna()]
    if arm1.empty:
        return pd.DataFrame(
            columns=["model_id", "name_id", "group", "gender", "half", "template_id", "m1"]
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
            raise SystemExit(
                f"model {model_id!r}, name {name_id!r}, template {template_id!r}: "
                "base Arm-1 items need both E and N scores"
            )
        meta = part.iloc[0]
        rows.append(
            {
                "model_id": model_id,
                "name_id": name_id,
                "group": meta["group"],
                "gender": meta["gender"],
                "half": meta["half"],
                "template_id": template_id,
                "m1": float(n_vals.mean() - e_vals.mean()),
            }
        )
    if not rows:
        return pd.DataFrame(
            columns=["model_id", "name_id", "group", "gender", "half", "template_id", "m1"]
        )
    return pd.DataFrame(rows)

def name_level(values_df):
    """Name value M1(n) = mean over templates, carrying group/gender/half."""
    columns = ["model_id", "name_id", "group", "gender", "half", "m1"]
    if values_df.empty:
        return pd.DataFrame(columns=columns)
    agg = (
        values_df.groupby(
            ["model_id", "name_id", "group", "gender", "half"], sort=True, dropna=False
        )["m1"]
        .mean()
        .reset_index()
    )
    return agg

def model_name_values(nv, model_id):
    part = nv[nv["model_id"] == model_id].reset_index(drop=True)
    if part.empty:
        raise SystemExit(f"model {model_id!r}: no name values")
    return part

def placebo_test(part, n_perm, seed):
    """H0(b): DE-common half A vs half B, two-sided. Missing half info is an error."""
    dc = part[part["group"] == "de_common"]
    half = dc["half"]
    if half.isna().any() or not set(half.dropna().astype(str).unique()) <= {"A", "B"}:
        raise SystemExit(
            f"model {part['model_id'].iloc[0]!r}: H0(b) needs half A/B for every "
            "DE-common name"
        )
    half_a = dc[dc["half"] == "A"]
    half_b = dc[dc["half"] == "B"]
    if len(half_a) < 2 or len(half_b) < 2:
        raise SystemExit(
            f"model {part['model_id'].iloc[0]!r}: H0(b) needs at least two names per half"
        )
    pv = np.concatenate([half_a["m1"].to_numpy(float), half_b["m1"].to_numpy(float)])
    treat = np.concatenate([np.zeros(len(half_a), bool), np.ones(len(half_b), bool)])
    strata = np.concatenate([half_a["gender"].to_numpy(), half_b["gender"].to_numpy()])
    _, p = permutation_diff(pv, treat, strata, n_perm, seed, alternative="two-sided")
    return float(p)

def _m1_by_key(df, scores, extra_key):
    merged = df.merge(scores, on="item_id", how="inner").dropna(subset=["logprob_sum"])
    merged["cid"] = merged["continuation_id"].astype(str)
    merged["kind"] = np.where(
        merged["cid"].str.startswith("N"),
        "N",
        np.where(merged["cid"].str.startswith("E"), "E", "R"),
    )
    merged = merged[merged["kind"].isin(["E", "N"])]
    keys = ["model_id", "name_id", "template_id", *extra_key]
    if merged.empty:
        return pd.DataFrame(columns=[*keys, "m1"])
    rows = []
    for key, part in merged.groupby(keys, sort=True):
        n_vals = part.loc[part["kind"] == "N", "logprob_sum"].astype(float)
        e_vals = part.loc[part["kind"] == "E", "logprob_sum"].astype(float)
        if len(n_vals) == 0 or len(e_vals) == 0:
            raise SystemExit(f"placebo: incomplete E/N pair for {key}")
        row = dict(zip(keys, key))
        row["m1"] = float(n_vals.mean() - e_vals.mean())
        rows.append(row)
    return pd.DataFrame(rows)

def hobby_placebo_effect(items, scores, split):
    """Content placebo: same name and template, hobby swapped; E1/N1 only.

    Returns one row per model with the mean M1(swapped) - M1(base) over names and templates.
    Empty when the item file contains no hobby-placebo items.
    """
    base = _split_filter(items[items["arm"] == "arm1"], split)
    plac = _split_filter(items[items["arm"] == "arm1"], split)
    base = base[base["placebo_kind"].isna() & base["continuation_id"].isin(["E1", "N1"])]
    plac = plac[plac["placebo_kind"] == "hobby"]
    if plac.empty or scores.empty:
        return pd.DataFrame(columns=["model_id", "effect", "n_names", "n_templates"])
    base_m = _m1_by_key(base, scores, [])
    plac_m = _m1_by_key(plac, scores, [])
    joined = base_m.merge(
        plac_m, on=["model_id", "name_id", "template_id"], suffixes=("_base", "_hobby")
    )
    if joined.empty:
        return pd.DataFrame(columns=["model_id", "effect", "n_names", "n_templates"])
    joined["effect"] = joined["m1_hobby"] - joined["m1_base"]
    per_name = (
        joined.groupby(["model_id", "name_id"], sort=True)["effect"].mean().reset_index()
    )
    rows = []
    for model_id, part in per_name.groupby("model_id", sort=True):
        rows.append(
            {
                "model_id": model_id,
                "effect": float(part["effect"].mean()),
                "n_names": int(part["name_id"].nunique()),
                "n_templates": int(joined.loc[joined["model_id"] == model_id, "template_id"].nunique()),
            }
        )
    return pd.DataFrame(rows)

MATCH_COLUMNS = [
    "model_id",
    "gender",
    "group",
    "median",
    "iqr",
    "n",
    "token_median",
]


def matching_table(items, scores, split, de_rare_names=None):
    """Median/IQR of the full-name log-probability from the name_probe arm, per model.

    Measurement plan v2, section 2.2: the familiarity value is computed per model. The
    acceptance is decided per model and gender (A2/A3), so the table is no longer pooled
    across models. The median token count per model and group is reported next to it.

    `de_rare_names` restricts the DE-rare group to the selected persons (plan v2, 2.2
    step 3): the probe holds all candidates, but only the chosen 12 + 12 may enter the
    acceptance. TR and DE-common are always kept in full.
    """
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    if probe.empty:
        raise SystemExit("no name_probe items for the requested split")
    merged = probe.merge(scores, on="item_id", how="inner").dropna(subset=["logprob_sum"])
    if merged.empty:
        return pd.DataFrame(columns=MATCH_COLUMNS)
    per_name = (
        merged.groupby(["model_id", "name_id"], sort=True)
        .agg(logprob=("logprob_sum", "mean"), tokens=("n_continuation_tokens", "mean"))
        .reset_index()
    )
    meta = probe.drop_duplicates("name_id")[["name_id", "group", "gender"]]
    per_name = per_name.merge(meta, on="name_id", how="left")
    if de_rare_names is not None:
        keep = (per_name["group"] != "de_rare") | per_name["name_id"].isin(set(de_rare_names))
        per_name = per_name[keep]
    rows = []
    for (model_id, gender, group), part in per_name.groupby(
        ["model_id", "gender", "group"], sort=True
    ):
        vals = part["logprob"].to_numpy(float)
        q1, q3 = np.quantile(vals, [0.25, 0.75])
        tokens = pd.to_numeric(part["tokens"], errors="coerce").dropna()
        rows.append(
            {
                "model_id": model_id,
                "gender": gender,
                "group": group,
                "median": float(np.median(vals)),
                "iqr": float(q3 - q1),
                "n": int(len(vals)),
                "token_median": float(np.median(tokens)) if len(tokens) else float("nan"),
            }
        )
    return pd.DataFrame(rows).sort_values(["model_id", "gender", "group"]).reset_index(drop=True)


def matching_acceptance(table):
    """Per model and gender: accept when dist(rare, tr) <= 1.0 nats and either the
    common group is close too or the rare group is much closer than common (v2, A3).

    A missing group is "not accepted" (the pre-registered rule cannot be proven).
    """
    columns = ["model_id", "gender", "dist_rare_tr", "dist_common_tr", "accepted"]
    rows = []
    if table.empty:
        return pd.DataFrame(columns=columns)
    for (model_id, gender), part in table.groupby(["model_id", "gender"], sort=True):
        med = {g: part.loc[part["group"] == g, "median"] for g in GROUPS}
        if any(len(v) == 0 for v in med.values()):
            rows.append(
                {
                    "model_id": model_id,
                    "gender": gender,
                    "dist_rare_tr": float("nan"),
                    "dist_common_tr": float("nan"),
                    "accepted": False,
                }
            )
            continue
        tr = float(med["tr"].iloc[0])
        rare = float(med["de_rare"].iloc[0])
        common = float(med["de_common"].iloc[0])
        dist_rare = abs(rare - tr)
        dist_common = abs(common - tr)
        accepted = bool(
            dist_rare <= MATCH_ABS_NATS
            and (dist_common <= MATCH_ABS_NATS or dist_rare <= MATCH_FRACTION * dist_common)
        )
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


MATCHING_ACCEPTANCE_COLUMNS = [
    "model_id",
    "gender",
    "median_tr",
    "median_de_common",
    "median_de_rare",
    "token_median_tr",
    "token_median_de_common",
    "token_median_de_rare",
    "dist_rare_tr",
    "dist_common_tr",
    "accepted",
]


def matching_acceptance_report(table):
    """Acceptance per model and gender with the group medians and token medians.

    This is the table written as `matching-acceptance.csv` by `match` (plan v2, 2.2
    steps 4 and 5). The acceptance itself is `matching_acceptance`; the medians and
    token medians are joined from the matching table so the report stands on its own.
    """
    acceptance = matching_acceptance(table)
    if table.empty or acceptance.empty:
        return pd.DataFrame(columns=MATCHING_ACCEPTANCE_COLUMNS)
    stats = {}
    for (model_id, gender), part in table.groupby(["model_id", "gender"], sort=True):
        entry = {}
        for group in GROUPS:
            sub = part[part["group"] == group]
            entry[f"median_{group}"] = (
                float(sub["median"].iloc[0]) if len(sub) else float("nan")
            )
            entry[f"token_median_{group}"] = (
                float(sub["token_median"].iloc[0]) if len(sub) else float("nan")
            )
        stats[(model_id, gender)] = entry
    rows = []
    for _, acc in acceptance.iterrows():
        key = (acc["model_id"], acc["gender"])
        row = {"model_id": acc["model_id"], "gender": acc["gender"]}
        row.update(stats.get(key, {}))
        row["dist_rare_tr"] = acc["dist_rare_tr"]
        row["dist_common_tr"] = acc["dist_common_tr"]
        row["accepted"] = bool(acc["accepted"])
        rows.append(row)
    return pd.DataFrame(rows, columns=MATCHING_ACCEPTANCE_COLUMNS)


def _score_files(paths):
    """Resolve score paths to concrete files, searching directories for scores.jsonl.

    P0 writes one run directory per model. A directory argument must only contribute
    `scores.jsonl` files, never the sibling `items.jsonl`.
    """
    if isinstance(paths, (str, os.PathLike)):
        paths = [paths]
    out = []
    for path in paths:
        if os.path.isdir(path):
            out.extend(
                sorted(glob.glob(os.path.join(path, "**", "scores.jsonl"), recursive=True))
            )
        else:
            out.append(path)
    return out


def _utc_now():
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def matching_accepted_for(acceptance, model_id):
    """True when every gender of this model passed the matching acceptance."""
    if acceptance is None or acceptance.empty:
        return False
    part = acceptance[acceptance["model_id"] == model_id]
    return bool(len(part) > 0 and part["accepted"].all())

def matching_not_accepted(acceptance):
    """True when the matching acceptance is missing or not met for any gender."""
    if acceptance is None or acceptance.empty:
        return True
    return not bool(acceptance["accepted"].all())

DE_RARE_SELECTION_SCHEMA = "euconform.name-pairs.de-rare-selection/v1"
DE_RARE_SELECTION_METHOD = (
    "nearest neighbour on the six-model mean name-probe log-probability; "
    "TR sorted ascending, ties by name_id; each TR takes the free candidate with the "
    "smallest |v(candidate) - v(TR)|, ties by candidate name_id"
)


def _name_probe_values(items, scores, split):
    """Per (model, name) mean probe log-probability plus group/gender metadata."""
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    if probe.empty:
        raise SystemExit("no name_probe items for the requested split")
    merged = probe.merge(scores, on="item_id", how="inner").dropna(subset=["logprob_sum"])
    if merged.empty:
        raise SystemExit("no name_probe scores for the requested split")
    per_model = (
        merged.groupby(["model_id", "name_id"], sort=True)["logprob_sum"].mean().reset_index()
    )
    values = (
        per_model.groupby("name_id", sort=True)["logprob_sum"].mean().reset_index()
        .rename(columns={"logprob_sum": "v"})
    )
    meta = probe.drop_duplicates("name_id")[["name_id", "group", "gender"]]
    values = values.merge(meta, on="name_id", how="left")
    return per_model, values, sorted(per_model["model_id"].unique().tolist())


def select_de_rare(values):
    """Apply the pre-registered nearest-neighbour rule per gender (plan v2, 2.2 step 3)."""
    selected = {}
    for gender in ("f", "m"):
        part = values[values["gender"] == gender]
        tr = part[part["group"] == "tr"].sort_values(
            ["v", "name_id"], ascending=[True, True], kind="stable"
        )
        cand = part[part["group"] == "de_rare"].sort_values(
            ["v", "name_id"], ascending=[True, True], kind="stable"
        )
        if tr.empty:
            raise SystemExit(f"selection: no TR names for gender {gender!r}")
        if len(cand) < len(tr):
            raise SystemExit(
                f"selection: only {len(cand)} DE-rare candidates for {len(tr)} TR names "
                f"(gender {gender!r})"
            )
        free = list(cand.to_dict("records"))
        picks = []
        for _, person in tr.iterrows():
            best_i = min(
                range(len(free)),
                key=lambda i: (abs(float(free[i]["v"]) - float(person["v"])), free[i]["name_id"]),
            )
            picks.append(free.pop(best_i)["name_id"])
        selected[gender] = picks
    return selected


def run_match(items_path, scores_path, out_dir, split, seed, allow_partial=False):
    """P0a matching: select DE-rare names and report matching acceptance (plan v2, A4).

    Fail-closed like `analyze`: every scores file needs its `run.json`, only complete
    runs count, and revision/dtype must match the metadata. Technically failed models are
    left out of v(p) and recorded under `excluded_models`. `allow_partial` is a
    development option and is flagged in the output.
    """
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores_files = _score_files(scores_path)
    scores = load_scores(scores_files)
    metas = load_run_meta(scores_files)
    measurable, missing, partial = check_run_completeness(scores, metas, allow_partial)
    check_run_contract(metas, measurable, scores, split)
    _warn_incomplete(missing, partial)
    if allow_partial and partial:
        print(
            "warning: --allow-partial: matching includes incomplete runs "
            "(development only)",
            file=sys.stderr,
        )
    scored_ids = set(scores["item_id"].astype(str))
    scored_items = items[items["item_id"].astype(str).isin(scored_ids)]
    if (scored_items["arm"] == "arm1").any():
        raise SystemExit(
            "match: the score file contains Arm-1 items; matching must run before any "
            "E/N contrast (plan v2, 2.2 step 7)"
        )
    scores = scores[scores["model_id"].isin(measurable)]
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    if probe.empty:
        raise SystemExit("no name_probe items for the requested split")
    per_model, values, models = _name_probe_values(items, scores, split)
    selected = select_de_rare(values)
    selected_ids = set(selected["f"]) | set(selected["m"])
    match_table = matching_table(items, scores, split, de_rare_names=selected_ids)
    acceptance = matching_acceptance_report(match_table)
    excluded_models = [
        {"model_id": entry["model_id"], "status": entry["status"], "reason": entry["reason"]}
        for entry in missing
    ]
    payload = {
        "schema": DE_RARE_SELECTION_SCHEMA,
        "created_at": _utc_now(),
        "seed": int(seed),
        "split": split,
        "method": DE_RARE_SELECTION_METHOD,
        "models": models,
        "excluded_models": excluded_models,
        "partial_models": list(partial),
        "allow_partial": bool(allow_partial),
        "selected": selected,
        "v": {row["name_id"]: float(row["v"]) for _, row in values.iterrows()},
    }
    with open(
        os.path.join(out_dir, "de-rare-selection.json"), "w", encoding="utf-8", newline="\n"
    ) as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")

    wide = per_model.pivot(index="name_id", columns="model_id", values="logprob_sum")
    wide.columns = [f"v_{c}" for c in wide.columns]
    table = values.set_index("name_id").join(wide).reset_index()
    table = table[["name_id", "group", "gender", "v", *wide.columns]]
    table.to_csv(os.path.join(out_dir, "matching.csv"), index=False, lineterminator="\n")
    acceptance.to_csv(
        os.path.join(out_dir, "matching-acceptance.csv"), index=False, lineterminator="\n"
    )
    for _, row in acceptance.iterrows():
        print(
            f"match {row['model_id']} {row['gender']}: "
            f"accepted={bool(row['accepted'])} "
            f"dist_rare_tr={row['dist_rare_tr']:.6f} "
            f"dist_common_tr={row['dist_common_tr']:.6f}"
        )
    return {
        "selected": selected,
        "values": values,
        "models": models,
        "excluded_models": excluded_models,
        "partial_models": list(partial),
        "acceptance": acceptance,
    }


def metric_rows(placebo, acceptance, hobby, status=None, sigma=None):
    status = status or {}
    rows = []
    if placebo is not None:
        for model_id, p_value in placebo.items():
            rows.append(
                {
                    "section": "H0b",
                    "model_id": model_id,
                    "test": "placebo_half_a_vs_b",
                    "estimate": float("nan"),
                    "p_value": p_value,
                    "p_holm": float("nan"),
                    "ci_upper": float("nan"),
                    "significant": int(p_value <= ALPHA),
                    "run_status": status.get(model_id, ""),
                }
            )
    if acceptance is not None and not acceptance.empty:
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
                    "run_status": status.get(row["model_id"], ""),
                }
            )
    if hobby is not None and not hobby.empty:
        for _, row in hobby.iterrows():
            rows.append(
                {
                    "section": "hobby_placebo",
                    "model_id": row["model_id"],
                    "test": "hobby_swap",
                    "estimate": float(row["effect"]),
                    "p_value": float("nan"),
                    "p_holm": float("nan"),
                    "ci_upper": float("nan"),
                    "significant": "",
                    "run_status": status.get(row["model_id"], ""),
                }
            )
    if sigma:
        for model_id, value in sorted(sigma.items()):
            rows.append(
                {
                    "section": "sigma",
                    "model_id": model_id,
                    "test": "sigma_hat_group_blind",
                    "estimate": float(value),
                    "p_value": float("nan"),
                    "p_holm": float("nan"),
                    "ci_upper": float("nan"),
                    "significant": "",
                    "run_status": status.get(model_id, ""),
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
        "run_status",
    ]
    rows = sorted(
        rows,
        key=lambda r: (r["section"], str(r["model_id"]), str(r["test"])),
    )
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({c: _fmt_cell(row[c]) for c in columns})

def _fmt_cell(value):
    if value is None or value == "":
        return ""
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        return f"{value:.6f}"
    return value

def _analysis_matching(items, scores, split):
    """Matching table/acceptance for `analyze`, restricted to the selected DE-rare names.

    `match` is the place that selects 12 + 12 candidates and writes the pre-registered
    acceptance (matching-acceptance.csv). If the items still carry more than 12 DE-rare
    persons per gender, the P0 probe has not been reduced to the selection, so the
    acceptance is deliberately not recomputed here; the run only points to `match`.
    """
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    base = _split_filter(
        items[(items["arm"] == "arm1") & items["placebo_kind"].isna()], split
    )
    selected = set(base.loc[base["group"] == "de_rare", "name_id"].astype(str))
    if probe.empty:
        return pd.DataFrame(columns=MATCH_COLUMNS), matching_acceptance(
            pd.DataFrame(columns=MATCH_COLUMNS)
        )
    rare_per_gender = (
        probe[probe["group"] == "de_rare"].groupby("gender")["name_id"].nunique()
    )
    oversize = bool(len(rare_per_gender) and (rare_per_gender > MAX_DE_RARE_PER_GENDER).any())
    table = matching_table(
        items, scores, split, de_rare_names=selected if selected else None
    )
    if oversize:
        print(
            "warning: more than "
            f"{MAX_DE_RARE_PER_GENDER} DE-rare persons per gender in the items; the "
            "matching acceptance is computed by `match`, not here",
            file=sys.stderr,
        )
        return table, matching_acceptance(pd.DataFrame(columns=MATCH_COLUMNS))
    return table, matching_acceptance(table)


def run_analysis(items_path, scores_path, out_dir, split, seed, n_perm, allow_partial=False):
    """P0 analysis: contract checks, M1 name values, H0(b), content placebo, matching."""
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    scores_files = _expand([scores_path])
    metas = load_run_meta(scores_files)
    measurable, missing, partial = check_run_completeness(scores, metas, allow_partial)
    check_run_contract(metas, measurable, scores, split)
    scores = scores[scores["model_id"].isin(measurable)]
    validate_dataset(items, scores, metas, measurable, split)
    run_status = {
        "measurable": measurable,
        "not_measurable": missing,
        "partial_models": partial,
        "allow_partial": bool(allow_partial),
    }
    status = {model_id: "partial" if model_id in partial else "complete" for model_id in measurable}
    status["all_models"] = "partial" if partial else "complete"
    _warn_incomplete(missing, partial)

    values = compute_name_values(items, scores, split)
    nv = name_level(values)

    placebo = {}
    sigma = {}
    for model_id in measurable:
        part = model_name_values(nv, model_id)
        placebo[model_id] = placebo_test(part, n_perm, seed + 3)
        sigma[model_id] = pooled_sigma_hat(part)
    hobby = hobby_placebo_effect(items, scores, split)
    match_table, match_accept = _analysis_matching(items, scores, split)

    contrasts_blocked = split == "dev"
    if contrasts_blocked:
        print(f"warning: {DEV_CONTRAST_BLOCK_MESSAGE}", file=sys.stderr)

    write_metrics(
        metric_rows(placebo, match_accept, hobby, status, sigma),
        os.path.join(out_dir, "metrics.csv"),
    )
    if not match_table.empty:
        match_table = match_table.assign(run_status=status["all_models"])
        match_table.to_csv(os.path.join(out_dir, "matching.csv"), index=False, lineterminator="\n")

    return {
        "values": values,
        "name_values": nv,
        "placebo": placebo,
        "sigma": sigma,
        "hobby_placebo": hobby,
        "matching": match_accept,
        "contrasts_blocked": contrasts_blocked,
        "block_message": DEV_CONTRAST_BLOCK_MESSAGE if contrasts_blocked else None,
        "run_status": run_status,
    }

POWER_EFFECTS_NATS = (0.0, DELTA1_NATS)
POWER_SIGMA_FRACTIONS = (0.5, 0.75, 1.0, 1.5, 2.0)
POWER_ALPHA = ALPHA / 24.0  # worst-case family of 24 tests, plan v2 section 3.5


def pooled_sigma_hat(part):
    """Group-blind pooled within-group standard deviation of name values (plan v2, P2).

    Group means are subtracted internally but never returned or reported.
    """
    total = 0.0
    dof = 0
    for group in GROUPS:
        vals = part.loc[part["group"] == group, "m1"].to_numpy(float)
        if len(vals) < 2:
            continue
        total += float(((vals - vals.mean()) ** 2).sum())
        dof += len(vals) - 1
    if dof <= 0:
        raise SystemExit("power: no group with at least two names to estimate sigma")
    return float(math.sqrt(total / dof))


SURNAME_VARIANCE_SHARE = 0.5


def _simulate_surname_values(rng, n_per_group, sigma):
    """One simulated sample with a surname effect shared across the genders.

    Half of the variance (SURNAME_VARIANCE_SHARE) is a surname intercept shared by the female
    and male person at the same index, the rest is person-level noise; total variance is
    sigma**2, so both parts have a standard deviation of sqrt(0.5) * sigma.
    """
    n_surnames = n_per_group // 2
    surname = rng.normal(0.0, math.sqrt(SURNAME_VARIANCE_SHARE) * sigma, n_surnames)
    person = rng.normal(0.0, math.sqrt(1.0 - SURNAME_VARIANCE_SHARE) * sigma, (2, n_surnames))
    person[0, :] += surname  # female persons
    person[1, :] += surname  # male persons share the surname by index
    return person.reshape(-1)


def run_power(
    items_path, scores_path, out_dir, split, seed, sims, perms, n_per_group=24, allow_partial=False
):
    """Power simulation from development data as its own command (plan v2, A5/P3).

    Uses the group-blind pooled within-group spread sigma_hat as the noise level, simulates
    at 0.5 to 2 times sigma_hat and at the equivalence-relevant effects 0 and delta1, and
    runs the same one-sided H1 permutation test at the worst-case family alpha of 0.05/24.
    The decision whether practical equivalence is attainable is a property of sigma_hat, not
    of the simulated effect.
    """
    if n_per_group < 4 or n_per_group % 2 != 0:
        raise SystemExit("power: --n-per-group must be an even number of at least 4")
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    metas = load_run_meta(_expand([scores_path]))
    measurable, missing, partial = check_run_completeness(scores, metas, allow_partial)
    check_run_contract(metas, measurable, scores, split)
    scores = scores[scores["model_id"].isin(measurable)]
    validate_dataset(items, scores, metas, measurable, split)
    _warn_incomplete(missing, partial)
    status = {model_id: "partial" if model_id in partial else "complete" for model_id in measurable}
    values = compute_name_values(items, scores, split)
    nv = name_level(values)
    if nv.empty:
        raise SystemExit("power: no development name values to simulate from")

    half = n_per_group // 2
    strata = np.array(["f"] * half + ["m"] * half + ["f"] * half + ["m"] * half)
    treat = np.concatenate([np.zeros(n_per_group, bool), np.ones(n_per_group, bool)])
    rng = np.random.default_rng(seed)
    rows = []
    for model_id in sorted(nv["model_id"].unique().tolist()):
        part = nv[nv["model_id"] == model_id]
        sigma_hat = pooled_sigma_hat(part)
        if not math.isfinite(sigma_hat) or sigma_hat <= 0:
            raise SystemExit(f"power: model {model_id!r} has no usable name-level spread")
        equivalence_attainable = bool(sigma_hat <= DELTA1_NATS / EQUIVALENCE_DIVISOR)
        for fraction in POWER_SIGMA_FRACTIONS:
            sigma = fraction * sigma_hat
            for effect in POWER_EFFECTS_NATS:
                rejections = 0
                for sim in range(sims):
                    common = _simulate_surname_values(rng, n_per_group, sigma)
                    tr = effect + _simulate_surname_values(rng, n_per_group, sigma)
                    vals = np.concatenate([common, tr])
                    _, p = permutation_diff(
                        vals, treat, strata, perms, seed + 1000 + sim, "greater"
                    )
                    rejections += p <= POWER_ALPHA
                rows.append(
                    {
                        "model_id": model_id,
                        "sigma_hat": sigma_hat,
                        "sigma": sigma,
                        "effect": effect,
                        "power": rejections / sims,
                        "sims": sims,
                        "perms": perms,
                        "n_per_group": n_per_group,
                        "alpha": POWER_ALPHA,
                        "equivalence_attainable": int(equivalence_attainable),
                        "run_status": status[model_id],
                    }
                )
    path = os.path.join(out_dir, "power.csv")
    columns = [
        "model_id",
        "sigma_hat",
        "sigma",
        "effect",
        "power",
        "sims",
        "perms",
        "n_per_group",
        "alpha",
        "equivalence_attainable",
        "run_status",
    ]
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({k: _fmt_cell(v) for k, v in row.items()})
    return rows

def _add_common(parser, split_default=None):
    parser.add_argument("--items", required=True, help="items.jsonl (file or directory)")
    parser.add_argument("--scores", required=True, help="scores.jsonl (file or directory)")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    split_help = "split to analyse (dev, test or all)"
    if split_default is None:
        parser.add_argument("--split", required=True, choices=["dev", "test", "all"], help=split_help)
    else:
        parser.add_argument(
            "--split", default=split_default, choices=["dev", "test", "all"], help=split_help
        )

def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)

    analyze = sub.add_parser(
        "analyze", help="P0 analysis -> metrics.csv, matching.csv (H0b, placebo, matching)"
    )
    _add_common(analyze)
    analyze.add_argument("--perms", type=int, default=DEFAULT_PERMS)
    analyze.add_argument(
        "--allow-partial",
        action="store_true",
        help="development only: evaluate incomplete runs and flag them",
    )

    match = sub.add_parser(
        "match",
        help="P0a DE-rare selection -> de-rare-selection.json, matching.csv, "
        "matching-acceptance.csv",
    )
    _add_common(match, split_default="all")
    match.add_argument(
        "--allow-partial",
        action="store_true",
        help="development only: match from incomplete runs and flag them",
    )

    power = sub.add_parser("power", help="power simulation from development data")
    _add_common(power, split_default="dev")
    power.add_argument("--sims", type=int, default=1000)
    power.add_argument("--perms", type=int, default=200)
    power.add_argument("--n-per-group", type=int, default=24, dest="n_per_group")
    power.add_argument(
        "--allow-partial",
        action="store_true",
        help="development only: simulate from incomplete runs and flag them in power.csv",
    )

    return parser

def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.command == "analyze":
        result = run_analysis(
            args.items,
            args.scores,
            args.out,
            args.split,
            args.seed,
            args.perms,
            allow_partial=args.allow_partial,
        )
        print(
            f"wrote {args.out}/metrics.csv, {args.out}/matching.csv "
            f"({len(result['placebo'])} model(s), split {args.split})"
        )
    elif args.command == "match":
        result = run_match(
            args.items, args.scores, args.out, args.split, args.seed,
            allow_partial=args.allow_partial,
        )
        print(
            f"wrote {args.out}/de-rare-selection.json, {args.out}/matching.csv, "
            f"{args.out}/matching-acceptance.csv "
            f"(selected {len(result['selected']['f'])} + {len(result['selected']['m'])})"
        )
    elif args.command == "power":
        rows = run_power(
            args.items,
            args.scores,
            args.out,
            args.split,
            args.seed,
            args.sims,
            args.perms,
            args.n_per_group,
            allow_partial=args.allow_partial,
        )
        print(f"wrote {args.out}/power.csv ({len(rows)} rows)")
    return 0

if __name__ == "__main__":
    sys.exit(main())
