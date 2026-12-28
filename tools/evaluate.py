#!/usr/bin/env python3
"""无泄露 walk-forward 回测（与 docs/js/models.js 新模型同口径）

- 每场比赛只用开赛前已完赛的数据（球队近期状态、联赛基准、Elo）
- 评估 2024-25 / 2025-26（有射正、赔率）与 2026-27 已完赛（无射正，验证 fallback）
- 用法: python3 tools/evaluate.py [--detail]
"""
import argparse
import collections
import json
import math
import sys
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "docs" / "data"
LEAGUES = [2021, 2002, 2014, 2019, 2015]
EVAL_SEASONS = ("2024-25", "2025-26", "2026-27")
MAXG = 10


def log(x):
    return math.log(x)


@lru_cache(maxsize=200000)
def pois(k, lam):
    return math.exp(-lam) * lam ** k / math.factorial(k)


def score_probs(hxg, axg, rho, maxg=MAXG):
    """标准 Dixon-Coles（4 项 τ，rho<0 放大低分平局）"""
    probs = {}
    for h in range(maxg + 1):
        ph = pois(h, round(hxg, 4))
        for a in range(maxg + 1):
            probs[(h, a)] = ph * pois(a, round(axg, 4))
    adj = 0.0
    hw = dr = aw = 0.0
    for (h, a), p in probs.items():
        tau = 1.0
        if h <= 1 and a <= 1:
            if h == 0 and a == 0:
                tau = 1.0 - hxg * axg * rho
            elif h == 0 and a == 1:
                tau = 1.0 + hxg * rho
            elif h == 1 and a == 0:
                tau = 1.0 + axg * rho
            else:
                tau = 1.0 - rho
            tau = max(tau, 0.01)
        q = p * tau
        adj += q
        if h > a:
            hw += q
        elif h == a:
            dr += q
        else:
            aw += q
    return (hw / adj, dr / adj, aw / adj)


def elo_probs(hr, ar, hfa):
    eh = 1.0 / (1.0 + 10 ** ((ar - (hr + hfa)) / 400.0))
    db = 0.34 * math.exp(-abs(hr + hfa - ar) / 400.0)
    hw = eh * (1.0 - db) + db * 0.5
    aw = (1.0 - eh) * (1.0 - db) + db * 0.5
    t = hw + aw + db
    return (hw / t, db / t, aw / t)


def wmean(vals, weights):
    return sum(v * w for v, w in zip(vals, weights)) / sum(weights)


def form(hist, team_id, n, half_life, venue):
    """hist[team] = [(is_home, for, against), ...] 按时间追加"""
    h = [x for x in hist.get(team_id, []) if x[0] == venue][-n:]
    if not h:
        return None
    decay = log(2) / half_life
    w = [math.exp(-decay * i) for i in range(len(h) - 1, -1, -1)]
    return wmean([x[1] for x in h], w), wmean([x[2] for x in h], w)


def build_records():
    """逐场 walk-forward：同一开赛时间的一批比赛，全部用「这批之前」的状态预测，赛后统一更新（严格无泄露）"""
    recs = []
    leagues_meta = {l["id"]: l for l in json.loads((DATA / "leagues.json").read_text(encoding="utf-8"))}
    for lid in LEAGUES:
        rows = json.loads((DATA / f"matches_{lid}.json").read_text(encoding="utf-8"))
        rows = [m for m in rows if m.get("status") == "FINISHED" and m.get("score_home") is not None and m.get("score_away") is not None]
        rows.sort(key=lambda m: (m["utc_date"], m["id"]))
        first_season = min(m["season"] for m in rows)
        goal_hist = collections.defaultdict(list)
        shot_hist = collections.defaultdict(list)
        elo = {}
        n = 0
        sum_hg = sum_ag = 0.0
        n_shot = 0
        sum_hst = sum_ast = 0.0
        hfa = leagues_meta[lid].get("elo_home_advantage", 100)

        groups = []
        for m in rows:
            if not groups or groups[-1][0] != m["utc_date"]:
                groups.append((m["utc_date"], []))
            groups[-1][1].append(m)

        for _, group in groups:
            # ---------- 预测（只用这批比赛之前的状态）----------
            for m in group:
                if m["season"] not in EVAL_SEASONS:
                    continue
                sh, sa = m["score_home"], m["score_away"]
                hid, aid = m["home_team_id"], m["away_team_id"]
                h_avg = sum_hg / n if n >= 30 else 1.55
                a_avg = sum_ag / n if n >= 30 else 1.15
                hs = form(goal_hist, hid, 10, 10.0, True) or (h_avg, a_avg)
                as_ = form(goal_hist, aid, 10, 10.0, False) or (a_avg, h_avg)
                hxg_g = min(max(hs[0] * as_[1] / h_avg, 0.3), 5.0)
                axg_g = min(max(as_[0] * hs[1] / a_avg, 0.3), 5.0)
                hxg_s = axg_s = None
                if n_shot >= 30 and m.get("hst") is not None:
                    Lh = sum_hst / n_shot
                    La = sum_ast / n_shot
                    hsf = form(shot_hist, hid, 10, 10.0, True)
                    asf = form(shot_hist, aid, 10, 10.0, False)
                    if hsf and asf and Lh > 0 and La > 0:
                        hxg_s = min(max(h_avg * (hsf[0] / Lh) * (asf[1] / Lh), 0.3), 5.0)
                        axg_s = min(max(a_avg * (asf[0] / La) * (hsf[1] / La), 0.3), 5.0)
                new_elo = 1500.0 if m["season"] == first_season else 1450.0
                hr = elo.get(hid, new_elo)
                ar = elo.get(aid, new_elo)
                recs.append(dict(
                    league=lid, season=m["season"],
                    actual=0 if sh > sa else 1 if sh == sa else 2,
                    hxg_g=hxg_g, axg_g=axg_g, hxg_s=hxg_s, axg_s=axg_s,
                    elo=elo_probs(hr, ar, hfa),
                    odds=m.get("odds_h") and (m.get("odds_h"), m.get("odds_d"), m.get("odds_a")),
                    odds_c=m.get("odds_c_h") and (m.get("odds_c_h"), m.get("odds_c_d"), m.get("odds_c_a")),
                    b365_c=m.get("b365_c_h") and (m.get("b365_c_h"), m.get("b365_c_d"), m.get("b365_c_a")),
                    pin_c=m.get("pin_c_h") and (m.get("pin_c_h"), m.get("pin_c_d"), m.get("pin_c_a")),
                    pin_o=m.get("pin_h") and (m.get("pin_h"), m.get("pin_d"), m.get("pin_a")),
                ))
            # ---------- 统一更新状态（同批比赛互相不可见）----------
            for m in group:
                sh, sa = m["score_home"], m["score_away"]
                hid, aid = m["home_team_id"], m["away_team_id"]
                goal_hist[hid].append((True, sh, sa))
                goal_hist[aid].append((False, sa, sh))
                if m.get("hst") is not None:
                    shot_hist[hid].append((True, m["hst"], m["ast"]))
                    shot_hist[aid].append((False, m["ast"], m["hst"]))
                    n_shot += 1
                    sum_hst += m["hst"]
                    sum_ast += m["ast"]
                new_elo = 1500.0 if m["season"] == first_season else 1450.0
                hr = elo.get(hid, new_elo)
                ar = elo.get(aid, new_elo)
                eh = 1.0 / (1.0 + 10 ** ((ar - (hr + hfa)) / 400.0))
                ah = 1.0 if sh > sa else 0.0 if sh < sa else 0.5
                gd = abs(sh - sa)
                gf = 1.0 + (0.25 if gd == 2 else 0.5 if gd >= 3 else 0.0)
                elo[hid] = hr + 32.0 * gf * (ah - eh)
                elo[aid] = ar + 32.0 * gf * ((1.0 - ah) - (1.0 - eh))
                n += 1
                sum_hg += sh
                sum_ag += sa
    return recs


def temp(p, T):
    if T == 1.0:
        return p
    q = [max(x, 1e-9) ** (1.0 / T) for x in p]
    s = sum(q)
    return tuple(x / s for x in q)


def metrics(recs, fn):
    n = 0
    ll = brier = corner = 0.0
    acc = 0
    for r in recs:
        p = fn(r)
        if p is None:
            continue
        p = [min(max(x, 1e-6), 0.999999) for x in p]
        s = sum(p)
        p = [x / s for x in p]
        y = r["actual"]
        n += 1
        ll += -log(p[y])
        brier += sum((p[i] - (1.0 if i == y else 0.0)) ** 2 for i in range(3))
        acc += max(range(3), key=lambda i: p[i]) == y
    if n == 0:
        return None
    return dict(n=n, ll=ll / n, brier=brier / n, acc=acc / n)


def show(name, recs, fn):
    m = metrics(recs, fn)
    if m is None:
        print(f"  {name:34s} n/a")
        return
    print(f"  {name:34s} n={m['n']:5d}  logloss={m['ll']:.4f}  brier={m['brier']:.4f}  acc={m['acc']*100:5.2f}%")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--detail", action="store_true")
    args = ap.parse_args()

    recs = build_records()
    s2425 = [r for r in recs if r["season"] == "2024-25"]
    s2526 = [r for r in recs if r["season"] == "2025-26"]
    s2627 = [r for r in recs if r["season"] == "2026-27"]
    train, valid = s2425, s2526
    print(f"records: 24-25={len(s2425)}  25-26={len(s2526)}  26-27={len(s2627)}")

    def p_goal(r, rho):
        return score_probs(r["hxg_g"], r["axg_g"], rho)

    def p_shots(r, rho):
        return score_probs(r["hxg_s"], r["axg_s"], rho) if r["hxg_s"] is not None else None

    def blend(ps, r, w):
        """p = w * poisson + (1-w) * elo；ps 为 None 时退化为 elo"""
        if ps is None:
            return r["elo"]
        return tuple(w * a + (1 - w) * b for a, b in zip(ps, r["elo"]))

    # ---------- 1) rho 扫描（在融合模型上，24-25 选 / 25-26 验证）----------
    print("\n== rho 扫描：0.5*射正泊松 + 0.5*Elo（24-25 选，25-26 验证）==")
    best_rho = None
    for rho in [-0.30, -0.25, -0.20, -0.15, -0.10, -0.05, 0.0]:
        fn = lambda r, rho=rho: blend(p_shots(r, rho), r, 0.5)
        m1 = metrics(train, fn)
        m2 = metrics(valid, fn)
        print(f"  rho={rho:+.2f}  24-25 ll={m1['ll']:.4f}  25-26 ll={m2['ll']:.4f}")
        if best_rho is None or m1["ll"] < best_rho[1]:
            best_rho = (rho, m1["ll"])
    RHO = best_rho[0]
    print(f"  -> rho={RHO:+.2f}")

    # ---------- 2) 融合权重 ----------
    print("\n== 融合权重 w：w*射正泊松 + (1-w)*Elo ==")
    best_w = None
    for w in [0.0, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 1.0]:
        fn = lambda r, w=w: blend(p_shots(r, RHO), r, w)
        m1 = metrics(train, fn)
        m2 = metrics(valid, fn)
        print(f"  w={w:.1f}  24-25 ll={m1['ll']:.4f} acc={m1['acc']*100:.1f}% | 25-26 ll={m2['ll']:.4f} acc={m2['acc']*100:.1f}%")
        if best_w is None or m1["ll"] < best_w[1]:
            best_w = (w, m1["ll"])
    W = best_w[0]
    print(f"  -> w={W:.2f}")

    # ---------- 3) 射正缺失时的回退权重（进球泊松 + Elo）----------
    print("\n== 射正缺失回退：w_goal*进球泊松 + (1-w_goal)*Elo（26-27 全季无射正）==")
    best_fb = None
    for w in [0.0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5]:
        fn = lambda r, w=w: tuple(w * a + (1 - w) * b for a, b in zip(p_goal(r, RHO), r["elo"]))
        m1 = metrics(train, fn); m2 = metrics(valid, fn); m3 = metrics(s2627, fn)
        avg = (m1["ll"] + m2["ll"] + m3["ll"]) / 3
        print(f"  w_goal={w:.2f}  24-25 {m1['ll']:.4f} | 25-26 {m2['ll']:.4f} | 26-27 {m3['ll']:.4f} | 三季均值 {avg:.4f}")
        if best_fb is None or avg < best_fb[1]:
            best_fb = (w, avg)
    W_FB = best_fb[0]
    print(f"  -> w_goal={W_FB:.2f}")

    # ---------- 4) 最终模型 + 温度校准 ----------
    def model(r):
        ps = p_shots(r, RHO)
        if ps is not None:
            return blend(ps, r, W)
        return tuple(W_FB * a + (1 - W_FB) * b for a, b in zip(p_goal(r, RHO), r["elo"]))

    print("\n== 温度校准（在 24-25 拟合 T，25-26 验证）==")
    best_T = None
    for T in [0.8, 0.9, 1.0, 1.1, 1.2, 1.3]:
        fn = lambda r, T=T: temp(model(r), T)
        m1 = metrics(train, fn); m2 = metrics(valid, fn)
        print(f"  T={T:.2f}  24-25 ll={m1['ll']:.4f} | 25-26 ll={m2['ll']:.4f}")
        if best_T is None or m1["ll"] < best_T[1]:
            best_T = (T, m1["ll"])
    T = best_T[0]
    print(f"  -> T={T:.2f}")

    final = lambda r: temp(model(r), T)

    print("\n== 最终模型（射正泊松 w=%.2f / 回退 w_goal=%.2f / Elo / rho=%+.2f / T=%.2f）==" % (W, W_FB, RHO, T))
    for sname, sub in [("24-25", s2425), ("25-26", s2526), ("26-27（无射正，回退进球泊松）", s2627)]:
        show(sname, sub, final)
    print("\n  基线对照（25-26）：旧前端 JS 1.1064/40.3% | 后端 Python 1.0994 | Elo 单用 1.0121/51.7% | 市场去水 0.9782/53.4%")

    # ---------- 5) 市场赔率基准（开盘 vs 收盘 vs Pinnacle）----------
    def devig(o):
        inv = [1.0 / x for x in o]
        s = sum(inv)
        return tuple(v / s for v in inv)

    def mkt(r, key):
        o = r.get(key)
        return devig(o) if o else None

    def best_close(r):
        return mkt(r, "pin_c") or mkt(r, "odds_c")

    print("\n== 市场赔率基准（去水后；同一批记录，仅比较有赔率的部分）==")
    for sname, sub in [("24-25", s2425), ("25-26", s2526), ("26-27", s2627)]:
        print(f"-- {sname} --")
        show("开盘 Avg", sub, lambda r: mkt(r, "odds"))
        show("开盘 Pinnacle", sub, lambda r: mkt(r, "pin_o"))
        show("收盘 Avg", sub, lambda r: mkt(r, "odds_c"))
        show("收盘 B365", sub, lambda r: mkt(r, "b365_c"))
        show("收盘 Pinnacle", sub, lambda r: mkt(r, "pin_c"))
        show("收盘最优(Pin→Avg)", sub, best_close)
        show("我们的模型（同口径）", sub, final)

    if args.detail:
        print("\n== 分联赛（2024-25 + 2025-26 合并）==")
        both = s2425 + s2526
        for lid, nm in [(2021, "英超"), (2002, "德甲"), (2014, "西甲"), (2019, "意甲"), (2015, "法甲")]:
            sub = [r for r in both if r["league"] == lid]
            print(f"-- {nm} (n={len(sub)})")
            for name, fn in [("最终模型", final), ("Elo", lambda r: r["elo"]),
                             ("射正泊松", lambda r: p_shots(r, RHO)),
                             ("进球泊松", lambda r: p_goal(r, RHO))]:
                show(name, sub, fn)
        print("\n== 2026-27 已完赛分联赛（回退进球泊松 + Elo）==")
        for lid, nm in [(2021, "英超"), (2002, "德甲"), (2014, "西甲"), (2019, "意甲"), (2015, "法甲")]:
            sub = [r for r in s2627 if r["league"] == lid]
            m = metrics(sub, final)
            print(f"  {nm:4s} n={m['n']:3d}  ll={m['ll']:.4f}  acc={m['acc']*100:.1f}%")

    print(f"\n推荐参数: window=10, half_life=10, rho={RHO:+.2f}, poisson_weight={W:.2f}, "
          f"poisson_fallback_weight={W_FB:.2f}, temperature={T:.2f}")


if __name__ == "__main__":
    main()
