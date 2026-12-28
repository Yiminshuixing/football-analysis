"""Poisson 分布预测模型（v3，2026-12 修正版）

修正（与 docs/js/models.js 同口径）：
1. xG 归一：用「主/客场每队基准进球」作分母（不再把整场总进球当每队均值）；
2. 主队防守项用主队自己的失球（旧版前端误用客队失球）；
3. Dixon-Coles ρ 改为负值（放大低分平局），只保留标准 4 项 τ；
4. 攻防状态优先用「射正」计算（xG 代理），射正缺失时回退到进球；
5. 所有查询支持 as_of 截止时间，杜绝回测/预测时的未来信息泄漏；
6. 近期窗口 10 场、指数衰减半衰期 10 场。
"""
import json
import math
from datetime import datetime
from typing import Optional, Tuple, Dict, Any

from scipy.stats import poisson
from sqlalchemy.orm import Session

from backend.database import Match
from backend.config import settings

DEFAULT_HOME_GOALS = 1.55
DEFAULT_AWAY_GOALS = 1.15
DEFAULT_HOME_SOT = 4.8
DEFAULT_AWAY_SOT = 4.1


def _clip_xg(x: float) -> float:
    return max(0.3, min(x, 5.0))


# ============================================================
# 市场优先：赔率去水 + 由 1x2 概率反解泊松参数（与 docs/js/models.js 同口径）
# ============================================================
# 优先级：Pinnacle 收盘 → 市场平均收盘 → Pinnacle 开盘 → 市场平均开盘
#        → 实时 Pinnacle → 实时市场平均（未开赛比赛的当前赔率，由 tools/fetch_upcoming_odds.py 写入）
MARKET_SOURCES = [
    ("pin_c", "Pinnacle 收盘赔率", ("pin_c_h", "pin_c_d", "pin_c_a")),
    ("avg_c", "市场平均收盘赔率", ("odds_c_h", "odds_c_d", "odds_c_a")),
    ("pin_o", "Pinnacle 开盘赔率", ("pin_h", "pin_d", "pin_a")),
    ("avg_o", "市场平均开盘赔率", ("odds_h", "odds_d", "odds_a")),
    ("live_pin", "Pinnacle 实时赔率", ("live_pin_h", "live_pin_d", "live_pin_a")),
    ("live_avg", "市场平均实时赔率", ("live_avg_h", "live_avg_d", "live_avg_a")),
]


def fair_probs(h, d, a):
    """比例法去水：返回归一化的 [主胜, 平局, 客胜] 概率；非法赔率返回 None"""
    try:
        vals = [float(h), float(d), float(a)]
    except (TypeError, ValueError):
        return None
    if not all(v > 1 for v in vals):
        return None
    inv = [1.0 / v for v in vals]
    s = sum(inv)
    return [x / s for x in inv] if s > 0 else None


def _dc_grid(home_xg: float, away_xg: float, rho: float, max_goals: int = 10):
    """Dixon-Coles 比分网格：返回 (hw, dr, aw, best_score, sorted_scores)"""
    grid = {}
    total = 0.0
    for hh in range(max_goals + 1):
        for aa in range(max_goals + 1):
            p = poisson.pmf(hh, home_xg) * poisson.pmf(aa, away_xg)
            if p <= 0.0005:
                continue
            tau = 1.0
            if hh <= 1 and aa <= 1:
                if hh == 0 and aa == 0:
                    tau = 1.0 - home_xg * away_xg * rho
                elif hh == 0 and aa == 1:
                    tau = 1.0 + home_xg * rho
                elif hh == 1 and aa == 0:
                    tau = 1.0 + away_xg * rho
                else:
                    tau = 1.0 - rho
                tau = max(tau, 0.01)
            q = p * tau
            grid[(hh, aa)] = q
            total += q
    if total <= 0:
        return 0.0, 0.0, 0.0, (0, 0), []
    hw = float(sum(q for (hh, aa), q in grid.items() if hh > aa) / total)
    dr = float(sum(q for (hh, aa), q in grid.items() if hh == aa) / total)
    aw = float(sum(q for (hh, aa), q in grid.items() if hh < aa) / total)
    best = max(grid, key=grid.get)
    top = sorted(grid.items(), key=lambda x: x[1], reverse=True)[:10]
    return hw, dr, aw, (int(best[0]), int(best[1])), [(k, float(v / total)) for k, v in top]


def _dc_probs_1x2(home_xg: float, away_xg: float, rho: float):
    hw, dr, aw, _, _ = _dc_grid(home_xg, away_xg, rho)
    return hw, dr, aw


def fit_xg_from_probs(target, rho: float):
    """由市场 1x2 概率反解 (λ主, λ客)：2 个未知数、2 个独立方程，牛顿法数值求导"""
    lh, la = 1.45, 1.15
    eps = 1e-4
    for _ in range(60):
        cur = _dc_probs_1x2(lh, la, rho)
        e0, e1 = cur[0] - target[0], cur[1] - target[1]
        if abs(e0) < 1e-6 and abs(e1) < 1e-6:
            break
        fh = _dc_probs_1x2(lh + eps, la, rho)
        fa = _dc_probs_1x2(lh, la + eps, rho)
        j00, j01 = (fh[0] - cur[0]) / eps, (fa[0] - cur[0]) / eps
        j10, j11 = (fh[1] - cur[1]) / eps, (fa[1] - cur[1]) / eps
        det = j00 * j11 - j01 * j10
        if abs(det) < 1e-12:
            break
        dlh = (j11 * e0 - j01 * e1) / det
        dla = (-j10 * e0 + j00 * e1) / det
        lh = float(min(max(lh - 0.8 * max(-0.6, min(0.6, dlh)), 0.12), 6.0))
        la = float(min(max(la - 0.8 * max(-0.6, min(0.6, dla)), 0.12), 6.0))
    return float(lh), float(la)


def _dc_full_grid(home_xg: float, away_xg: float, rho: float, max_goals: int = 10):
    """全量 Dixon-Coles 网格（不截断任何格子），用于联合约束拟合；返回归一化后的二维列表"""
    n = max_goals + 1
    grid = [[0.0] * n for _ in range(n)]
    total = 0.0
    for hh in range(n):
        ph = float(poisson.pmf(hh, home_xg))
        for aa in range(n):
            p = ph * float(poisson.pmf(aa, away_xg))
            if hh <= 1 and aa <= 1:
                if hh == 0 and aa == 0:
                    tau = 1.0 - home_xg * away_xg * rho
                elif hh == 0 and aa == 1:
                    tau = 1.0 + home_xg * rho
                elif hh == 1 and aa == 0:
                    tau = 1.0 + away_xg * rho
                else:
                    tau = 1.0 - rho
                p *= max(tau, 0.01)
            grid[hh][aa] = p
            total += p
    if total > 0:
        for hh in range(n):
            for aa in range(n):
                grid[hh][aa] /= total
    return grid


def _summarize_full_grid(grid, max_goals: int = 10):
    """从全量网格汇总：胜平负概率 + 总进球数分布"""
    n = max_goals + 1
    goals = [0.0] * (2 * max_goals + 1)
    hw = dr = aw = 0.0
    for h in range(n):
        for a in range(n):
            p = grid[h][a]
            if h > a:
                hw += p
            elif h == a:
                dr += p
            else:
                aw += p
            goals[h + a] += p
    return hw, dr, aw, goals


def _over_cover_prob(goals, line: float) -> float:
    """大小球：Over 在盘口线 line 上的等效赢盘比例（走盘 0.5，四分之一盘拆两半）"""
    def win_at(l):
        w = 0.0
        for k, p in enumerate(goals):
            if k > l + 1e-9:
                w += p
            elif abs(k - l) < 1e-9:
                w += 0.5 * p
        return w
    q = round(line * 4)
    if abs(q % 2) == 1:
        return 0.5 * (win_at(line - 0.25) + win_at(line + 0.25))
    return win_at(line)


def _ah_cover_prob(grid, line: float, max_goals: int = 10) -> float:
    """亚盘：主队让球线 line（负=让球，正=受让）下的等效赢盘比例（走盘 0.5，四分之一盘拆两半）"""
    n = max_goals + 1

    def one(l):
        s = 0.0
        for h in range(n):
            for a in range(n):
                d = h - a + l
                if d > 1e-9:
                    s += grid[h][a]
                elif abs(d) < 1e-9:
                    s += 0.5 * grid[h][a]
        return s
    q = round(line * 4)
    if abs(q % 2) == 1:
        return 0.5 * (one(line - 0.25) + one(line + 0.25))
    return one(line)


def fit_xg_joint(targets, rho: float):
    """联合约束反解 (λ主, λ客)：1x2 + 可选大小球/亚盘，Gauss-Newton 最小化加权残差平方和"""
    lh, la = 1.45, 1.15
    eps = 1e-4

    def residuals(x, y):
        grid = _dc_full_grid(x, y, rho)
        hw, dr, aw, goals = _summarize_full_grid(grid)
        out = []
        for tg in targets:
            kind = tg["kind"]
            if kind == "hw":
                val = hw
            elif kind == "draw":
                val = dr
            elif kind == "away":
                val = aw
            elif kind == "over":
                val = _over_cover_prob(goals, tg["line"])
            else:
                val = _ah_cover_prob(grid, tg["line"])
            out.append(tg.get("weight", 1.0) * (val - tg["target"]))
        return out

    for _ in range(60):
        r = residuals(lh, la)
        rh = residuals(lh + eps, la)
        ra = residuals(lh, la + eps)
        a00 = a01 = a11 = b0 = b1 = 0.0
        for i in range(len(r)):
            j0 = (rh[i] - r[i]) / eps
            j1 = (ra[i] - r[i]) / eps
            a00 += j0 * j0
            a01 += j0 * j1
            a11 += j1 * j1
            b0 += j0 * r[i]
            b1 += j1 * r[i]
        det = a00 * a11 - a01 * a01
        if abs(det) < 1e-14:
            break
        d0 = (a11 * b0 - a01 * b1) / det
        d1 = (-a01 * b0 + a00 * b1) / det
        s0 = max(-0.5, min(0.5, d0))
        s1 = max(-0.5, min(0.5, d1))
        lh = float(min(max(lh - s0, 0.08), 6.0))
        la = float(min(max(la - s1, 0.08), 6.0))
        if abs(s0) < 1e-7 and abs(s1) < 1e-7:
            break
    return lh, la


def market_constraints_from_extra(extra, source_key: str):
    """从比赛 extra_data 中提取与所选 1x2 来源对应的大小球 / 亚盘约束（去水后作为联合反解目标）"""
    if not extra:
        return None
    if isinstance(extra, str):
        try:
            extra = json.loads(extra)
        except Exception:
            return None
    if not isinstance(extra, dict):
        return None

    def num(k):
        try:
            v = float(extra.get(k))
            return v if math.isfinite(v) else None
        except (TypeError, ValueError):
            return None

    def fair2(x, y):
        if x is None or y is None or x <= 1 or y <= 1:
            return None
        ix, iy = 1.0 / x, 1.0 / y
        return ix / (ix + iy)

    is_live = source_key in ("live_pin", "live_avg", "user")
    is_close = source_key in ("pin_c", "avg_c")
    if is_live:
        ou_line, ou_over, ou_under = num("live_ou_line"), num("live_ou_over"), num("live_ou_under")
        ah_line, ah_home, ah_away = num("live_ah_line"), num("live_ah_home"), num("live_ah_away")
    elif is_close:
        ou_line, ou_over, ou_under = 2.5, num("ou_c_over"), num("ou_c_under")
        ah_line, ah_home, ah_away = num("ah_c_line"), num("ah_c_h"), num("ah_c_a")
    else:
        ou_line, ou_over, ou_under = 2.5, num("ou_over"), num("ou_under")
        ah_line, ah_home, ah_away = num("ah_line"), num("ah_h"), num("ah_a")

    out = {}
    p_over = fair2(ou_over, ou_under)
    if p_over is not None and ou_line is not None and 0 < ou_line <= 6 and 0.02 < p_over < 0.98:
        out["over"] = {"line": ou_line, "prob": p_over, "weight": 1.0}
    p_ah = fair2(ah_home, ah_away)
    if p_ah is not None and ah_line is not None and abs(ah_line) <= 5 and 0.02 < p_ah < 0.98:
        out["ah"] = {"line": ah_line, "prob": p_ah, "weight": 1.0}
    return out or None


def market_implied_poisson(probs, rho: float, constraints=None) -> dict:
    """市场隐含泊松结果：胜平负概率直接用市场去水概率，比分分布 / 隐含 xG 用反解出的 λ 生成。
    constraints: {"over": {line, prob, weight}, "ah": {line, prob, weight}}，没有时退化为仅 1x2 反解
    """
    targets = [
        {"kind": "hw", "target": probs[0], "weight": 1.0},
        {"kind": "draw", "target": probs[1], "weight": 1.0},
    ]
    used = []
    if constraints and constraints.get("over"):
        c = constraints["over"]
        targets.append({"kind": "over", "line": c["line"], "target": c["prob"], "weight": c.get("weight", 1.0)})
        used.append("ou")
    if constraints and constraints.get("ah"):
        c = constraints["ah"]
        targets.append({"kind": "ah", "line": c["line"], "target": c["prob"], "weight": c.get("weight", 1.0)})
        used.append("ah")
    if used:
        lh, la = fit_xg_joint(targets, rho)
    else:
        lh, la = fit_xg_from_probs(probs, rho)
    _, _, _, best, top = _dc_grid(lh, la, rho)
    full = _dc_full_grid(lh, la, rho)
    _, _, _, goals = _summarize_full_grid(full)
    fit_constraints = []
    if constraints and constraints.get("over"):
        c = constraints["over"]
        fit_constraints.append({
            "kind": "ou", "line": c["line"],
            "target": round(float(c["prob"]), 4),
            "fitted": round(float(_over_cover_prob(goals, c["line"])), 4),
        })
    if constraints and constraints.get("ah"):
        c = constraints["ah"]
        fit_constraints.append({
            "kind": "ah", "line": c["line"],
            "target": round(float(c["prob"]), 4),
            "fitted": round(float(_ah_cover_prob(full, c["line"])), 4),
        })
    return {
        "home_win_prob": round(probs[0], 4),
        "draw_prob": round(probs[1], 4),
        "away_win_prob": round(probs[2], 4),
        "predicted_home_score": best[0],
        "predicted_away_score": best[1],
        "home_xg": round(float(lh), 2),
        "away_xg": round(float(la), 2),
        "xg_mode": "market",
        "score_probabilities": [
            {"home": int(hh), "away": int(aa), "probability": round(float(p), 4)} for (hh, aa), p in top
        ],
        "model": "market_implied_poisson",
        "xg_fit": {
            "method": ("1x2+" + "+".join(used)) if used else "1x2",
            "constraints": fit_constraints,
        },
    }


def market_from_odds(h, d, a, source: str = "user", label: str = "你输入的赔率（去水）", updated=None):
    probs = fair_probs(h, d, a)
    if not probs:
        return None
    return {
        "source": source, "label": label, "type": "market",
        "odds": [float(h), float(d), float(a)], "probs": probs,
        "overround": 1.0 / float(h) + 1.0 / float(d) + 1.0 / float(a),
        "updated": updated,
    }


def market_from_extra(extra):
    """从比赛 extra_data（dict 或 JSON 字符串）按优先级取市场赔率"""
    if not extra:
        return None
    if isinstance(extra, str):
        try:
            extra = json.loads(extra)
        except Exception:
            return None
    if not isinstance(extra, dict):
        return None
    for key, label, fields in MARKET_SOURCES:
        try:
            vals = [float(extra.get(f)) for f in fields]
        except (TypeError, ValueError):
            continue
        if all(v > 1 for v in vals):
            m = market_from_odds(vals[0], vals[1], vals[2], source=key, label=label,
                                 updated=extra.get("live_updated") if key.startswith("live_") else None)
            if m:
                return m
    return None


def _parse_shots(extra_data) -> Optional[Tuple[float, float]]:
    """从 extra_data 中解析 (HST, AST) 射正；没有则 None"""
    if not extra_data:
        return None
    try:
        e = json.loads(extra_data) if isinstance(extra_data, str) else extra_data
    except Exception:
        return None
    try:
        hst, ast = e.get("HST"), e.get("AST")
        if hst in (None, "") or ast in (None, ""):
            return None
        return float(hst), float(ast)
    except Exception:
        return None


class PoissonPredictor:
    """Poisson 分布比分预测器（v3）"""

    def __init__(self, db: Session, recent_matches: int = None, rho: float = None,
                 half_life: float = None):
        self.db = db
        self.recent_matches = recent_matches or settings.poisson_recent_matches
        self.half_life = half_life or getattr(settings, "poisson_half_life", 10.0)
        # Dixon-Coles ρ：负值放大 0-0 / 1-1 低分平局（标准 DC 形式）
        self.rho = rho if rho is not None else -0.2

    # ---------- 查询 ----------
    def _finished_query(self, league_id: int = None, as_of: datetime = None):
        q = self.db.query(Match).filter(
            Match.status == "FINISHED",
            Match.score_home.isnot(None),
            Match.score_away.isnot(None),
        )
        if league_id:
            q = q.filter(Match.league_id == league_id)
        if as_of is not None:
            q = q.filter(Match.utc_date < as_of)
        return q

    def get_league_averages(self, league_id: int, as_of: datetime = None) -> Dict[str, float]:
        """截止 as_of 的联赛基准：主/客场场均进球、主/客场场均射正"""
        matches = self._finished_query(league_id, as_of).all()
        n = len(matches)
        if n == 0:
            return dict(home_avg=DEFAULT_HOME_GOALS, away_avg=DEFAULT_AWAY_GOALS,
                        home_sot=DEFAULT_HOME_SOT, away_sot=DEFAULT_AWAY_SOT,
                        n=0, n_shot=0)
        home_avg = sum(m.score_home for m in matches) / n
        away_avg = sum(m.score_away for m in matches) / n
        hs = as_ = 0.0
        ns = 0
        for m in matches:
            s = _parse_shots(m.extra_data)
            if s:
                hs += s[0]
                as_ += s[1]
                ns += 1
        return dict(
            home_avg=home_avg if n >= 30 else DEFAULT_HOME_GOALS,
            away_avg=away_avg if n >= 30 else DEFAULT_AWAY_GOALS,
            home_sot=(hs / ns) if ns >= 30 else DEFAULT_HOME_SOT,
            away_sot=(as_ / ns) if ns >= 30 else DEFAULT_AWAY_SOT,
            n=n, n_shot=ns,
        )

    def get_team_stats(self, team_id: int, league_id: int = None,
                       venue: str = None, as_of: datetime = None) -> Optional[Dict[str, Any]]:
        """球队近期（主/客场）加权进球、失球、射正；没有历史返回 None"""
        q = self._finished_query(league_id, as_of)
        if venue == "home":
            q = q.filter(Match.home_team_id == team_id)
        elif venue == "away":
            q = q.filter(Match.away_team_id == team_id)
        else:
            q = q.filter((Match.home_team_id == team_id) | (Match.away_team_id == team_id))
        matches = q.order_by(Match.utc_date.desc()).limit(self.recent_matches).all()
        if not matches:
            return None

        decay = math.log(2) / self.half_life
        w = scored = conceded = 0.0
        sw = s_for = s_against = 0.0
        shot_games = 0
        latest_has_shots = False
        for i, m in enumerate(matches):
            weight = math.exp(-decay * i)     # i=0 为最近一场
            is_home = m.home_team_id == team_id
            gf, ga = (m.score_home, m.score_away) if is_home else (m.score_away, m.score_home)
            scored += weight * gf
            conceded += weight * ga
            w += weight
            s = _parse_shots(m.extra_data)
            if i == 0:
                latest_has_shots = s is not None
            if s:
                hst, ast = s
                s_for += weight * (hst if is_home else ast)
                s_against += weight * (ast if is_home else hst)
                sw += weight
                shot_games += 1
        return dict(
            scored=scored / w,
            conceded=conceded / w,
            shots_for=(s_for / sw) if sw > 0 else None,
            shots_against=(s_against / sw) if sw > 0 else None,
            shot_games=shot_games,
            latest_has_shots=latest_has_shots,
            games=len(matches),
        )

    def get_team_weighted_goals(self, team_id: int, league_id: int = None,
                                venue: str = None, as_of: datetime = None) -> Tuple[float, float]:
        """向后兼容：返回 (加权场均进球, 加权场均失球)"""
        st = self.get_team_stats(team_id, league_id, venue, as_of)
        return (st["scored"], st["conceded"]) if st else (1.2, 1.2)

    def get_league_average_goals(self, league_id: int, season: str = None,
                                 as_of: datetime = None) -> float:
        """向后兼容：联赛场均总进球（截止 as_of，不再用整赛季数据）"""
        if as_of is None:
            as_of = datetime.utcnow()
        matches = self._finished_query(league_id, as_of).all()
        if not matches:
            return 2.5
        return sum(m.score_home + m.score_away for m in matches) / len(matches)

    # ---------- Dixon-Coles ----------
    def dixon_coles_adjust(self, score_probs: dict, home_xg: float, away_xg: float) -> dict:
        """标准 Dixon-Coles 调整（只修正 0-0 / 0-1 / 1-0 / 1-1 四个比分）

        τ(0,0)=1-λμρ, τ(0,1)=1+λρ, τ(1,0)=1+μρ, τ(1,1)=1-ρ；ρ<0 时放大低分平局。
        """
        rho = self.rho
        adjusted = {}
        for (h, a), prob in score_probs.items():
            tau = 1.0
            if h <= 1 and a <= 1:
                if h == 0 and a == 0:
                    tau = 1.0 - home_xg * away_xg * rho
                elif h == 0 and a == 1:
                    tau = 1.0 + home_xg * rho
                elif h == 1 and a == 0:
                    tau = 1.0 + away_xg * rho
                elif h == 1 and a == 1:
                    tau = 1.0 - rho
                tau = max(tau, 0.01)
            adjusted[(h, a)] = prob * tau
        return adjusted

    # ---------- 单场预测 ----------
    def predict_match(self, home_team_id: int, away_team_id: int, league_id: int = None,
                      season: str = None, rho: float = None,
                      as_of: datetime = None) -> dict:
        """预测单场比赛。

        Args:
            as_of: 截止时间；只使用 utc_date < as_of 的比赛（回测必须传比赛时间）。
                   默认当前时间。
        """
        if rho is not None:
            self.rho = rho
        elif league_id and league_id in settings.league_params:
            self.rho = settings.league_params[league_id].get("dixon_coles_rho", self.rho)
        if as_of is None:
            as_of = datetime.utcnow()

        base = self.get_league_averages(league_id, as_of)
        h = self.get_team_stats(home_team_id, league_id, venue="home", as_of=as_of)
        a = self.get_team_stats(away_team_id, league_id, venue="away", as_of=as_of)

        h_avg, a_avg = base["home_avg"], base["away_avg"]
        h_threat = h["scored"] if h else h_avg
        h_def = h["conceded"] if h else a_avg
        a_threat = a["scored"] if a else a_avg
        a_def = a["conceded"] if a else h_avg

        # 进球模型：主队进球 = 主队主场进球 × 客队客场失球 ÷ 主场基准进球
        home_xg_goal = _clip_xg(h_threat * a_def / h_avg)
        away_xg_goal = _clip_xg(a_threat * h_def / a_avg)

        # 射正模型（xG 代理），数据源最近一场仍有射正时启用
        use_shots = bool(
            h and a
            and h["latest_has_shots"] and a["latest_has_shots"]
            and h["shot_games"] >= 3 and a["shot_games"] >= 3
            and base["n_shot"] >= 30
            and base["home_sot"] > 0 and base["away_sot"] > 0
        )
        if use_shots:
            home_xg = _clip_xg(h_avg * (h["shots_for"] / base["home_sot"]) * (a["shots_against"] / base["home_sot"]))
            away_xg = _clip_xg(a_avg * (a["shots_for"] / base["away_sot"]) * (h["shots_against"] / base["away_sot"]))
            xg_mode = "shots"
        else:
            home_xg, away_xg = home_xg_goal, away_xg_goal
            xg_mode = "goals"

        max_goals = 10
        raw_probs = {}
        for hh in range(max_goals + 1):
            for aa in range(max_goals + 1):
                prob = poisson.pmf(hh, home_xg) * poisson.pmf(aa, away_xg)
                if prob > 0.0005:
                    raw_probs[(hh, aa)] = prob

        adjusted_probs = self.dixon_coles_adjust(raw_probs, home_xg, away_xg)
        total_prob = sum(adjusted_probs.values())
        if total_prob > 0:
            for k in adjusted_probs:
                adjusted_probs[k] /= total_prob

        home_win_prob = sum(p for (hh, aa), p in adjusted_probs.items() if hh > aa)
        draw_prob = sum(p for (hh, aa), p in adjusted_probs.items() if hh == aa)
        away_win_prob = sum(p for (hh, aa), p in adjusted_probs.items() if hh < aa)
        predicted_score = max(adjusted_probs, key=adjusted_probs.get) if adjusted_probs else (0, 0)
        sorted_scores = sorted(adjusted_probs.items(), key=lambda x: x[1], reverse=True)[:10]

        return {
            "home_win_prob": round(home_win_prob, 4),
            "draw_prob": round(draw_prob, 4),
            "away_win_prob": round(away_win_prob, 4),
            "predicted_home_score": predicted_score[0],
            "predicted_away_score": predicted_score[1],
            "home_xg": round(home_xg, 2),
            "away_xg": round(away_xg, 2),
            "xg_mode": xg_mode,
            "score_probabilities": [
                {"home": hh, "away": aa, "probability": round(p, 4)} for (hh, aa), p in sorted_scores
            ],
            "model": "poisson_v3",
            "baseline": {
                "home_avg": round(h_avg, 4), "away_avg": round(a_avg, 4),
                "home_sot": round(base["home_sot"], 4), "away_sot": round(base["away_sot"], 4),
                "n": base["n"], "n_shot": base["n_shot"],
            },
        }
