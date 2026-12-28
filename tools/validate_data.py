#!/usr/bin/env python3
"""数据一致性校验（CI / 本地都可跑，失败时退出码 1）

检查 docs/data：
- leagues.json 只有五大联赛（2021/2002/2014/2019/2015），不含中超 2022
- 每个联赛每个赛季场次符合预期（法甲 2023-24 起 306 场；2025-26 法甲 305 场为源数据已知缺 1 场）
- 无重复对阵（season, home_team_id, away_team_id）
- FINISHED 的比赛必须有比分、非 FINISHED 的不应有比分
- teams.json 与比赛里出现的球队一一对应（无孤儿、无缺失）
"""
import collections
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "docs" / "data"
LEAGUES = [2021, 2002, 2014, 2019, 2015]
KNOWN_MISSING = {(2015, "2025-26"): 1}   # 源数据缺：Nantes(主) vs Toulouse


def expected(lid, season):
    if lid == 2015:
        return 306 if season >= "2023-24" else 380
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
        if dup:
            errors.append(f"{lid} 有 {dup} 场重复对阵")
        for season, n in sorted(by_season.items()):
            exp = expected(lid, season) - KNOWN_MISSING.get((lid, season), 0)
            if n != exp:
                errors.append(f"{lid} {season} 场次 {n}，期望 {exp}")
            # 历史赛季必须全部完赛
            fin = sum(1 for m in rows if m["season"] == season and m["status"] == "FINISHED")
            if season <= "2025-26" and fin != n:
                errors.append(f"{lid} {season} 完赛 {fin}/{n}")
        print(f"  {lid}: {len(rows)} 场 | 赛季 {sorted(by_season)} | 重复 {dup}")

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
    print(f"  总场次: {total}")

    if errors:
        print("\n❌ 校验失败:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("\n✅ 数据校验通过")


if __name__ == "__main__":
    main()
