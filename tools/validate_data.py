#!/usr/bin/env python3
"""数据一致性校验（CI / 本地都可跑，失败时退出码 1）

检查 docs/data：
- leagues.json 只有五大联赛（2021/2002/2014/2019/2015），不含中超 2022
- 每个联赛每个赛季场次符合预期（法甲 2023-24 起 306 场；2025-26 法甲缺的 1 场已从 CSV 补回）
- 无重复对阵（season, home_team_id, away_team_id）
- FINISHED 的比赛必须有比分、非 FINISHED 的不应有比分
- teams.json 与比赛里出现的球队一一对应（无孤儿、无缺失）
- 赔率字段若存在必须是合法数值（赔率 >1，盘口线为数值），且历史赛季（当前赛季之前）已完赛比赛收盘赔率覆盖 ≥99%
  （当季刚由 Football-Data.org 更新完赛、CSV 尚未收录的场次允许暂时没有收盘赔率，只打印覆盖率不报错）
"""
import collections
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "docs" / "data"
LEAGUES = [2021, 2002, 2014, 2019, 2015, 2017]
KNOWN_MISSING = {}

ODDS_FIELDS = [
    "odds_h", "odds_d", "odds_a", "b365_h", "b365_d", "b365_a", "pin_h", "pin_d", "pin_a",
    "max_h", "max_d", "max_a",
    "odds_c_h", "odds_c_d", "odds_c_a", "b365_c_h", "b365_c_d", "b365_c_a",
    "pin_c_h", "pin_c_d", "pin_c_a", "max_c_h", "max_c_d", "max_c_a",
    "ou_over", "ou_under", "b365_ou_over", "b365_ou_under", "pin_ou_over", "pin_ou_under",
    "ou_c_over", "ou_c_under", "b365_ou_c_over", "b365_ou_c_under", "pin_ou_c_over", "pin_ou_c_under",
    "ah_h", "ah_a", "b365_ah_h", "b365_ah_a", "pin_ah_h", "pin_ah_a",
    "ah_c_h", "ah_c_a", "b365_ah_c_h", "b365_ah_c_a", "pin_ah_c_h", "pin_ah_c_a",
]
LINE_FIELDS = ["ah_line", "ah_c_line"]
# 未开赛比赛实时赔率（tools/fetch_upcoming_odds.py 写入）
LIVE_ODDS_FIELDS = ["live_pin_h", "live_pin_d", "live_pin_a", "live_avg_h", "live_avg_d", "live_avg_a",
                    "live_ou_over", "live_ou_under"]


def current_season_label():
    """与 backend/data/league_data_updater.py 的 current_season() 同口径"""
    now = datetime.now(timezone.utc)
    y = now.year
    return f"{y}-{str(y + 1)[-2:]}" if now.month >= 8 else f"{y - 1}-{str(y)[-2:]}"


def expected(lid, season):
    if lid == 2015:
        return 306 if season >= "2023-24" else 380
    if lid == 2017:
        # 葡超 2026-27 赛程只到「CSV 已完赛 + 实时赔率接口带回的近期场次」，赛季未完整排入
        return None if season == "2026-27" else 306
    return 306 if lid == 2002 else 380


def main():
    errors = []
    leagues = json.loads((DATA / "leagues.json").read_text(encoding="utf-8"))
    ids = sorted(l["id"] for l in leagues)
    if ids != sorted(LEAGUES):
        errors.append(f"leagues.json 联赛集合不对: {ids}")
    if (DATA / "matches_2022.json").exists():
        errors.append("docs/data/matches_2022.json（中超）仍然存在")

    used_teams = set()
    total = 0
    for lid in LEAGUES:
        p = DATA / f"matches_{lid}.json"
        if not p.exists():
            errors.append(f"缺少 {p.name}")
            continue
        rows = json.loads(p.read_text(encoding="utf-8"))
        total += len(rows)
        by_season = collections.Counter(m["season"] for m in rows)
        dup = 0
        seen = set()
        for m in rows:
            k = (m["season"], m["home_team_id"], m["away_team_id"])
            if k in seen:
                dup += 1
            seen.add(k)
            used_teams.add(m["home_team_id"])
            used_teams.add(m["away_team_id"])
            if m["status"] == "FINISHED":
                if m.get("score_home") is None or m.get("score_away") is None:
                    errors.append(f"{lid} {m['id']} FINISHED 但无比分")
            else:
                if m.get("score_home") is not None or m.get("score_away") is not None:
                    errors.append(f"{lid} {m['id']} 未完赛却有比分")
        bad_odds = 0
        for m in rows:
            for f in ODDS_FIELDS:
                v = m.get(f)
                if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float)) or v <= 1.0):
                    bad_odds += 1
            for f in LINE_FIELDS:
                v = m.get(f)
                if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
                    bad_odds += 1
            for f in LIVE_ODDS_FIELDS:
                v = m.get(f)
                if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float)) or v <= 1.0):
                    bad_odds += 1
            if m.get("live_books") is not None and (not isinstance(m["live_books"], int) or m["live_books"] <= 0):
                bad_odds += 1
            if m["status"] == "FINISHED" and any(k.startswith("live_") for k in m):
                errors.append(f"{lid} {m['id']} 已完赛但仍带 live_* 字段")
        if bad_odds:
            errors.append(f"{lid} 有 {bad_odds} 个非法赔率/盘口值")
        live_cov = sum(1 for m in rows if m["status"] != "FINISHED" and m.get("live_avg_h") is not None)
        live_pin = sum(1 for m in rows if m["status"] != "FINISHED" and m.get("live_pin_h") is not None)
        upcoming = sum(1 for m in rows if m["status"] != "FINISHED")
        fin_rows = [m for m in rows if m["status"] == "FINISHED"]
        close_cov = sum(1 for m in fin_rows if m.get("odds_c_h") is not None)
        cur_season = current_season_label()
        fin_hist = [m for m in fin_rows if m["season"] < cur_season]
        close_hist = sum(1 for m in fin_hist if m.get("odds_c_h") is not None)
        if fin_hist and close_hist < len(fin_hist) * 0.99:
            errors.append(f"{lid} 历史赛季收盘赔率覆盖不足: {close_hist}/{len(fin_hist)}")
        if dup:
            errors.append(f"{lid} 有 {dup} 场重复对阵")
        for season, n in sorted(by_season.items()):
            exp = expected(lid, season)
            if exp is None:
                # 未完整排赛程的赛季（葡超 2026-27）：只要求不超过满季场次
                if n > 306:
                    errors.append(f"{lid} {season} 场次 {n}，超过满季 306")
            else:
                exp -= KNOWN_MISSING.get((lid, season), 0)
                if n != exp:
                    errors.append(f"{lid} {season} 场次 {n}，期望 {exp}")
            # 历史赛季必须全部完赛
            fin = sum(1 for m in rows if m["season"] == season and m["status"] == "FINISHED")
            if season <= "2025-26" and fin != n:
                errors.append(f"{lid} {season} 完赛 {fin}/{n}")
        print(f"  {lid}: {len(rows)} 场 | 赛季 {sorted(by_season)} | 重复 {dup} | 收盘赔率覆盖 {close_cov}/{len(fin_rows)}（历史赛季 {close_hist}/{len(fin_hist)}） | 未开赛实时赔率 {live_cov}/{upcoming}（Pinnacle {live_pin}）")

    teams = json.loads((DATA / "teams.json").read_text(encoding="utf-8"))
    team_ids = {t["id"] for t in teams}
    orphan = team_ids - used_teams
    missing = used_teams - team_ids
    if orphan:
        errors.append(f"teams.json 有 {len(orphan)} 支球队未出现在比赛里，如 {sorted(orphan)[:8]}")
    if missing:
        errors.append(f"比赛里有 {len(missing)} 支球队不在 teams.json，如 {sorted(missing)[:8]}")
    null_elo = [t for t in teams if t.get("elo") is None]
    if null_elo:
        errors.append(f"{len(null_elo)} 支球队没有 Elo")
    print(f"  teams.json: {len(teams)} 队（与比赛球队一致: {not orphan and not missing}）")

    # 实时赔率队名别名表（前端「抓取本联赛未开赛赔率」按钮与 fetch_upcoming_odds.py 共用）
    alias_file = DATA / "odds_aliases.json"
    if not alias_file.exists():
        errors.append("缺少 docs/data/odds_aliases.json")
    else:
        aliases = json.loads(alias_file.read_text(encoding="utf-8"))
        names = {t["n"] for t in teams}
        bad = [(code, api, canon) for code, m in aliases.items() for api, canon in m.items() if canon not in names]
        if bad:
            errors.append(f"odds_aliases.json 有 {len(bad)} 条指向未知球队，如 {bad[:5]}")
        print(f"  odds_aliases.json: {sum(len(v) for v in aliases.values())} 条别名（全部指向 teams.json 球队: {not bad}）")
    print(f"  总场次: {total}")

    if errors:
        print("\n❌ 校验失败:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("\n✅ 数据校验通过")


if __name__ == "__main__":
    main()
