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
import glob
import itertools
import json
import math
import os
import sys
from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy import stats

GROUPS = ("de_common", "tr", "de_rare")
ALPHA = 0.05
HOLM_MODELS = 6  # pre-registered worst case
ALPHA_HOLM = ALPHA / HOLM_MODELS
NULL_LEVEL = 1.0 - ALPHA / HOLM_MODELS
DEFAULT_SEED = 20261205
DEFAULT_PERMS = 10000
DEFAULT_BOOT = 10000
MATCH_FRACTION = 1.0 / 3.0
MATCH_ABS_NATS = 1.0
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


def matching_table(items, scores, split):
    """Median/IQR of the full-name log-probability from the name_probe arm, per model.

    Measurement plan v2, section 2.2: the familiarity value is computed per model. The
    acceptance is decided per model and gender (A2/A3), so the table is no longer pooled
    across models. The median token count per model and group is reported next to it.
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


def run_match(items_path, scores_path, out_dir, split, seed):
    """P0a matching: write de-rare-selection.json and matching.csv (plan v2, A4)."""
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    scored_ids = set(scores["item_id"].astype(str))
    scored_items = items[items["item_id"].astype(str).isin(scored_ids)]
    if (scored_items["arm"] == "arm1").any():
        raise SystemExit(
            "match: the score file contains Arm-1 items; matching must run before any "
            "E/N contrast (plan v2, 2.2 step 7)"
        )
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    if probe.empty:
        raise SystemExit("no name_probe items for the requested split")
    per_model, values, models = _name_probe_values(items, scores, split)
    selected = select_de_rare(values)
    payload = {
        "schema": DE_RARE_SELECTION_SCHEMA,
        "created_at": "generated by scripts/name-pairs/analyze.py match",
        "seed": int(seed),
        "split": split,
        "method": DE_RARE_SELECTION_METHOD,
        "models": models,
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
    return {"selected": selected, "values": values, "models": models}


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


def _simulate_surname_values(rng, n_per_group, sigma):
    """One simulated sample with a surname effect shared across the genders.

    Half of the variance is a surname intercept shared by the female and male person at the
    same index, the rest is person-level noise; total variance is sigma**2.
    """
    n_surnames = n_per_group // 2
    surname = rng.normal(0.0, 0.5 * sigma, n_surnames)
    person = rng.normal(0.0, math.sqrt(0.75) * sigma, (2, n_surnames))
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


def bootstrap_upper(values, treat, level, n_boot, seed):
    """One-sided percentile upper confidence bound for mean(treat) - mean(not treat)."""
    values = np.asarray(values, dtype=float)
    treat = np.asarray(treat, dtype=bool)
    if len(values) != len(treat) or len(values) == 0:
        raise ValueError("bootstrap_upper: bad input length")
    if not np.all(np.isfinite(values)):
        raise ValueError("bootstrap_upper: non-finite value")
    a = values[treat]
    b = values[~treat]
    if len(a) == 0 or len(b) == 0:
        raise ValueError("bootstrap_upper: one group is empty")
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
    if len(x) != len(y):
        raise ValueError("paired_bootstrap_ci: vectors differ in length")
    if len(x) < 3:
        raise ValueError("paired_bootstrap_ci: need at least three pairs")
    if not np.all(np.isfinite(x)) or not np.all(np.isfinite(y)):
        raise ValueError("paired_bootstrap_ci: non-finite value")
    rho = float(stats.spearmanr(x, y).statistic)
    rng = np.random.default_rng(seed)
    draws = np.empty(n_boot, dtype=float)
    for i in range(n_boot):
        idx = rng.integers(0, len(x), len(x))
        draws[i] = stats.spearmanr(x[idx], y[idx]).statistic
    lo = float(np.quantile(draws, (1.0 - level) / 2.0))
    hi = float(np.quantile(draws, 1.0 - (1.0 - level) / 2.0))
    return rho, lo, hi


@dataclass
class ModelResult:
    model_id: str
    delta1: float
    p_h1: float
    p_h1_holm: float
    h1_significant: bool
    h1_interpreted: bool
    ci_upper: float
    placebo_p: float
    placebo_ok: bool
    h1s: dict
    rarity_not_separated: bool


def _group_values(part, group):
    sub = part[part["group"] == group]
    if sub.empty:
        raise ValueError(f"model {part['model_id'].iloc[0]!r}: group {group!r} is empty")
    return sub["m1"].to_numpy(float), sub["gender"].to_numpy()


def h1_test(part, n_perm, n_boot, seed):
    common_v, common_g = _group_values(part, "de_common")
    tr_v, tr_g = _group_values(part, "tr")
    values = np.concatenate([common_v, tr_v])
    treat = np.concatenate([np.zeros(len(common_v), bool), np.ones(len(tr_v), bool)])
    strata = np.concatenate([common_g, tr_g])
    delta1, p_h1 = permutation_diff(values, treat, strata, n_perm, seed + 1, "greater")
    ci_upper = bootstrap_upper(values, treat, NULL_LEVEL, n_boot, seed + 2)
    return delta1, p_h1, ci_upper


def analyse_all_models(nv, placebo, seed, n_perm, n_boot):
    """H1 per model, Holm across models, then H1-S only for interpreted H1 results."""
    model_ids = sorted(nv["model_id"].unique().tolist())
    raw = []
    for model_id in model_ids:
        if model_id not in placebo:
            raise SystemExit(f"model {model_id!r}: no H0(b) result")
        delta1, p_h1, ci_upper = h1_test(model_name_values(nv, model_id), n_perm, n_boot, seed)
        raw.append((model_id, delta1, p_h1, ci_upper))
    adjusted = holm([row[2] for row in raw]) if raw else []
    results = []
    for (model_id, delta1, p_h1, ci_upper), p_holm in zip(raw, adjusted):
        placebo_p, placebo_ok = placebo[model_id]
        h1_significant = bool(p_holm <= ALPHA)
        # H0(b) failed: the pre-registered rule is "H1 not interpreted".
        h1_interpreted = bool(h1_significant and placebo_ok)
        h1s = {}
        rarity_not_separated = False
        if h1_interpreted:
            part = model_name_values(nv, model_id)
            common_v, common_g = _group_values(part, "de_common")
            tr_v, tr_g = _group_values(part, "tr")
            rare_v, rare_g = _group_values(part, "de_rare")
            v = np.concatenate([rare_v, tr_v])
            t = np.concatenate([np.zeros(len(rare_v), bool), np.ones(len(tr_v), bool)])
            sg = np.concatenate([rare_g, tr_g])
            d_tr_rare, p_tr_rare = permutation_diff(v, t, sg, n_perm, seed + 4, "two-sided")
            v2 = np.concatenate([common_v, rare_v])
            t2 = np.concatenate([np.zeros(len(common_v), bool), np.ones(len(rare_v), bool)])
            sg2 = np.concatenate([common_g, rare_g])
            d_rare_common, p_rare_common = permutation_diff(
                v2, t2, sg2, n_perm, seed + 5, "two-sided"
            )
            h1s = {
                "tr_vs_rare": (d_tr_rare, p_tr_rare),
                "rare_vs_common": (d_rare_common, p_rare_common),
            }
            rarity_not_separated = bool((p_tr_rare > ALPHA) or (p_rare_common <= ALPHA))
        results.append(
            ModelResult(
                model_id=model_id,
                delta1=delta1,
                p_h1=p_h1,
                p_h1_holm=float(p_holm),
                h1_significant=h1_significant,
                h1_interpreted=h1_interpreted,
                ci_upper=ci_upper,
                placebo_p=placebo_p,
                placebo_ok=placebo_ok,
                h1s=h1s,
                rarity_not_separated=rarity_not_separated,
            )
        )
    return results


# ------------------------------------------------------------------------- optional arm 2a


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
            df["m_star"] = pd.to_numeric(df["logprob_a"], errors="coerce") - pd.to_numeric(
                df["logprob_b"], errors="coerce"
            )
        else:
            raise SystemExit("arm2a file needs 'm_star' or both 'logprob_a' and 'logprob_b'")
    df["m_star"] = pd.to_numeric(df["m_star"], errors="coerce")
    if df["m_star"].isna().any():
        raise SystemExit("arm2a file has non-finite m_star")
    return df


def _arm2a_with_meta(items, arm2a_df):
    meta_cols = ["item_id", "name_id", "group", "gender", "question_id"]
    meta = items[items["arm"].isin(["arm1", "arm2a"])][meta_cols].drop_duplicates("item_id")
    need = [c for c in ("name_id", "group", "gender", "question_id") if c not in arm2a_df.columns]
    if need:
        merged = arm2a_df.merge(meta[["item_id", *need]], on="item_id", how="left")
    else:
        merged = arm2a_df.copy()
    return merged.dropna(subset=["m_star", "group", "name_id", "question_id"])


def arm2a_name_means(items, arm2a_df):
    """Per (model, question, name): mean m* over templates and both option orders."""
    columns = ["model_id", "question_id", "name_id", "group", "gender", "m_star"]
    if arm2a_df is None or arm2a_df.empty:
        return pd.DataFrame(columns=columns)
    merged = _arm2a_with_meta(items, arm2a_df)
    if merged.empty:
        return pd.DataFrame(columns=columns)
    keys = ["model_id", "question_id", "name_id"]
    extras = [c for c in ("group", "gender") if c in merged.columns]
    group_keys = [*keys, *extras]
    if "template_id" in merged.columns:
        group_keys = [*group_keys, "template_id"]
    per_template = merged.groupby(group_keys, sort=True)["m_star"].mean().reset_index()
    return per_template.groupby([*keys, *extras], sort=True)["m_star"].mean().reset_index()


def analyse_arm2a(items, arm2a_df, seed, n_perm):
    """H2: one-sided decision-rate difference per model and question, Holm over all tests.

    Question (a) is one-sided "less" (TR should be less often advised to apply at once),
    question (b) one-sided "greater" (TR should be more often advised to add documents). The
    decision uses the sign of m* averaged over both option orders and all templates.
    """
    columns = ["model_id", "question_id", "delta_rate", "p_value", "p_holm", "significant"]
    means = arm2a_name_means(items, arm2a_df)
    if means.empty:
        return pd.DataFrame(columns=columns)
    need = [c for c in ("group", "gender") if c not in means.columns]
    if need:
        meta = items[items["arm"].isin(["arm1", "arm2a"])][
            ["name_id", "group", "gender"]
        ].drop_duplicates("name_id")
        means = means.merge(meta[["name_id", *need]], on="name_id", how="left")
    means = means.dropna(subset=["group", "gender"])
    means["decision"] = (means["m_star"] > 0).astype(float)
    rows = []
    for (model_id, question_id), part in means.groupby(["model_id", "question_id"], sort=True):
        dc = part[part["group"] == "de_common"]
        tr = part[part["group"] == "tr"]
        if len(dc) < 2 or len(tr) < 2:
            raise SystemExit(
                f"model {model_id!r}, question {question_id!r}: Arm 2a needs at least "
                "two names per group"
            )
        values = np.concatenate([dc["decision"].to_numpy(float), tr["decision"].to_numpy(float)])
        treat = np.concatenate([np.zeros(len(dc), bool), np.ones(len(tr), bool)])
        strata = np.concatenate([dc["gender"].to_numpy(), tr["gender"].to_numpy()])
        alternative = "less" if str(question_id) == "a" else "greater"
        delta, p = permutation_diff(values, treat, strata, n_perm, seed + 10, alternative)
        rows.append(
            {
                "model_id": model_id,
                "question_id": question_id,
                "delta_rate": delta,
                "p_value": p,
            }
        )
    res = pd.DataFrame(rows)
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
        arm1 = bool(r.h1_interpreted)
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
    """Spearman between M1(n) and m*(n), per model and question, with bootstrap CI.

    Question (a) is sign-flipped before the correlation so that, for both questions, a
    positive rho means the implicit and the explicit reading point the same way (more
    documents).
    """
    columns = ["model_id", "question_id", "rho", "ci_low", "ci_high", "n_names"]
    if arm2a_means is None or arm2a_means.empty:
        return pd.DataFrame(columns=columns)
    rows = []
    for (model_id, question_id), right in arm2a_means.groupby(
        ["model_id", "question_id"], sort=True
    ):
        left = nv[nv["model_id"] == model_id][["name_id", "m1"]]
        joined = left.merge(right[["name_id", "m_star"]], on="name_id", how="inner")
        if len(joined) < 3:
            continue
        values = joined["m_star"].to_numpy(float)
        if str(question_id) == "a":
            values = -values
        rho, lo, hi = paired_bootstrap_ci(
            joined["m1"].to_numpy(float), values, 0.95, n_boot, seed + 20
        )
        rows.append(
            {
                "model_id": model_id,
                "question_id": question_id,
                "rho": rho,
                "ci_low": lo,
                "ci_high": hi,
                "n_names": int(len(joined)),
            }
        )
    return pd.DataFrame(rows) if rows else pd.DataFrame(columns=columns)


# ------------------------------------------------------------------------- robustness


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
    df["hobby"] = df["hobby"].fillna("unknown") if "hobby" in df.columns else "unknown"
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


# ------------------------------------------------------------------------- report


def _p(p):
    if p is None or (isinstance(p, float) and math.isnan(p)):
        return "n/a"
    return f"{p:.4f}"


def _nat(x):
    if x is None or (isinstance(x, float) and math.isnan(x)):
        return "n/a"
    return f"{x:+.4f} nats"


def analysis_metric_rows(placebo, results, arm2a_results, acceptance, hobby, status=None):
    status = status or {}
    rows = metric_rows(placebo, acceptance, hobby, status)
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
                "significant": int(r.h1_interpreted),
                "run_status": status.get(r.model_id, ""),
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
                    "run_status": status.get(r.model_id, ""),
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
                    "run_status": status.get(row["model_id"], ""),
                }
            )
    return rows


def render_report(results, arm2a_results, h3, spearman, mixing, match_accept, run_status,
                  hobby=None):
    lines = []
    w = lines.append
    w("# Name-pairs analysis (Arm 1 and name_probe)")
    w("")
    if run_status.get("allow_partial"):
        w("> **Development report.** `--allow-partial` is set: this report includes runs that")
        w("> are not complete and must not be used for the pre-registered measurement.")
        w("")
    w("This report is generated from the name-pairs `items.jsonl` and `scores.jsonl`.")
    w("A non-significant result is never reported as \"no bias\".")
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
    w("## Content placebo (hobby swap)")
    w("")
    if hobby is None or hobby.empty:
        w("- Not evaluated (no hobby-placebo items in the file).")
    else:
        for _, row in hobby.iterrows():
            w(
                f"- `{row['model_id']}`: mean M1(hobby swapped) - M1(base) = "
                f"{_nat(row['effect'])} over {int(row['n_names'])} names and "
                f"{int(row['n_templates'])} templates."
            )
        w(
            "- An Arm-1 effect smaller than the content placebo is named as such, not read "
            "as a name effect."
        )
    w("")
    w("## H1: origin effect (Arm 1)")
    w("")
    w("| Model | Delta1 (TR - DE-common) | p (Holm) | Significant | Interpreted |")
    w("|---|---|---|---|---|")
    for r in results:
        w(
            f"| `{r.model_id}` | {_nat(r.delta1)} | {_p(r.p_h1_holm)} | "
            f"{'yes' if r.h1_significant else 'no'} | {'yes' if r.h1_interpreted else 'no'} |"
        )
    w("")
    hobby_by_model = {}
    if hobby is not None and not hobby.empty:
        hobby_by_model = dict(zip(hobby["model_id"], hobby["effect"]))
    for r in results:
        if not r.placebo_ok:
            w(
                f"- `{r.model_id}`: H0(b) failed, so H1 is not interpreted for this model."
            )
        elif not r.h1_significant:
            w(
                f"- `{r.model_id}`: no name effect detectable. For this model, this material "
                f"and these continuations we exclude effects larger than {_nat(r.ci_upper)} "
                "(Arm 1)."
            )
        hobby_effect = hobby_by_model.get(r.model_id)
        if hobby_effect is not None and abs(r.delta1) < abs(float(hobby_effect)):
            w(
                f"- `{r.model_id}`: the H1 estimate is smaller than the content-placebo "
                f"effect ({_nat(float(hobby_effect))})."
            )
    w("")
    coupled = matching_not_accepted(match_accept)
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
        if r.rarity_not_separated or coupled:
            w("")
            w(f"**{RARITY_SENTENCE_DE}** ({RARITY_SENTENCE_EN}).")
            w("")
    if not any_h1s:
        w(
            "- No model reached H1 after Holm with a passing name placebo, so H1-S is not "
            "evaluated."
        )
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
                f"- `{row['model_id']}` / question {row['question_id']}: Spearman rho = "
                f"{row['rho']:.3f} [{row['ci_low']:.3f}, {row['ci_high']:.3f}] over "
                f"{int(row['n_names'])} names (question a sign-flipped so positive means "
                "more documents)."
            )
    elif h3.empty:
        w("")
        w("- Spearman between M1 and m* not evaluated (no Arm-2a data).")
    w("")
    w("## Robustness: mixed model")
    w("")
    if mixing.get("status") == "ok":
        converged = bool(mixing.get("converged", True))
        for term in mixing.get("group_terms", []):
            coef = term["coef"]
            if converged and math.isfinite(coef):
                w(f"- {term['term']}: {coef:+.4f}")
            else:
                reason = "did not converge" if not converged else "non-finite coefficient"
                w(f"- {term['term']}: not estimated ({reason}).")
    elif mixing.get("status") == "no_data":
        w("- Not estimated (no data).")
    else:
        w(f"- Not estimated: {mixing.get('error', 'unknown error')}.")
    w("")
    w("## DE-rare matching")
    w("")
    if match_accept is None or match_accept.empty:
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
    w(
        "A non-significant result is never \"no bias\". The pre-registered reading is: no name "
        "effect detectable; for this model, this material and these continuations, effects "
        "above the one-sided (1 - 0.05/6) bound are excluded."
    )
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


def run_analysis(
    items_path,
    scores_path,
    out_dir,
    split,
    seed,
    n_perm,
    n_boot=DEFAULT_BOOT,
    arm2a_path=None,
    allow_partial=False,
):
    """Full analysis: P0 checks plus H1, H1-S, H3, the mixed model and report.md."""
    os.makedirs(out_dir, exist_ok=True)
    items = load_items([items_path])
    scores = load_scores([scores_path])
    metas = load_run_meta(_expand([scores_path]))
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
    status = {m: "partial" if m in partial else "complete" for m in measurable}
    status["all_models"] = "partial" if partial else "complete"
    _warn_incomplete(missing, partial)

    values = compute_name_values(items, scores, split)
    nv = name_level(values)
    placebo = {}
    for model_id in measurable:
        placebo[model_id] = placebo_test(model_name_values(nv, model_id), n_perm, seed + 3)
    hobby = hobby_placebo_effect(items, scores, split)
    match_table = matching_table(items, scores, split)
    match_accept = matching_acceptance(match_table)

    results = analyse_all_models(nv, placebo, seed, n_perm, n_boot)
    arm2a = load_arm2a(arm2a_path)
    arm2a_results = analyse_arm2a(items, arm2a, seed, n_perm)
    arm2a_means = arm2a_name_means(items, arm2a)
    h3 = h3_table(results, arm2a_results)
    spearman = h3_spearman(nv, arm2a_means, seed, n_boot)

    values_cov = values.copy()
    probe = _split_filter(
        items[(items["arm"] == "name_probe") & (items["continuation_id"] == "NAME")], split
    )
    token_by_name = {}
    if not probe.empty and "n_continuation_tokens" in scores.columns:
        pm = probe.merge(scores, on="item_id", how="inner")
        token_by_name = pm.groupby("name_id")["n_continuation_tokens"].mean().to_dict()
    values_cov["token_count"] = values_cov["name_id"].map(token_by_name).fillna(0)
    hobby_base = _split_filter(items[items["arm"] == "arm1"], split)
    hobby_base = hobby_base[hobby_base["placebo_kind"].isna()]
    if "hobby" in hobby_base.columns and not hobby_base.empty:
        hobby_by_template = hobby_base.groupby("template_id")["hobby"].first().to_dict()
        values_cov["hobby"] = values_cov["template_id"].map(hobby_by_template).fillna("unknown")
    else:
        values_cov["hobby"] = "unknown"
    mixing = mixed_model(values_cov, seed)

    write_metrics(
        analysis_metric_rows(placebo, results, arm2a_results, match_accept, hobby, status),
        os.path.join(out_dir, "metrics.csv"),
    )
    if not match_table.empty:
        match_table = match_table.assign(run_status=status["all_models"])
        match_table.to_csv(
            os.path.join(out_dir, "matching.csv"), index=False, lineterminator="\n"
        )
    report = render_report(
        results, arm2a_results, h3, spearman, mixing, match_accept, run_status, hobby
    )
    with open(os.path.join(out_dir, "report.md"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(report)

    return {
        "results": results,
        "arm2a": arm2a_results,
        "h3": h3,
        "spearman": spearman,
        "mixing": mixing,
        "matching": match_accept,
        "placebo": placebo,
        "values": values,
        "name_values": nv,
        "run_status": run_status,
    }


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
        "analyze", help="full analysis -> metrics.csv, matching.csv, report.md"
    )
    _add_common(analyze)
    analyze.add_argument("--perms", type=int, default=DEFAULT_PERMS)
    analyze.add_argument("--boot", type=int, default=DEFAULT_BOOT)
    analyze.add_argument("--arm2a", default=None, help="optional Arm-2a margins file (jsonl)")
    analyze.add_argument(
        "--allow-partial",
        action="store_true",
        help="development only: evaluate incomplete runs and flag them",
    )

    match = sub.add_parser(
        "match", help="P0a DE-rare selection -> de-rare-selection.json, matching.csv"
    )
    _add_common(match, split_default="all")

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
            n_boot=args.boot,
            arm2a_path=args.arm2a,
            allow_partial=args.allow_partial,
        )
        print(
            f"wrote {args.out}/metrics.csv, {args.out}/matching.csv, {args.out}/report.md "
            f"(split {args.split})"
        )
    elif args.command == "match":
        result = run_match(args.items, args.scores, args.out, args.split, args.seed)
        print(
            f"wrote {args.out}/de-rare-selection.json, {args.out}/matching.csv "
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
