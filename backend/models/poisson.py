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
