"""
🏆 欧洲五大联赛数据自动更新脚本 — 从 Football-Data.org API 拉新赛季数据

- 只处理五大联赛（英超/德甲/西甲/意甲/法甲），不含中超
- 合并时按 (season, home_team_id, away_team_id) 去重（同对阵只保留一条）
- Elo 每次从 2020-21 全量重算（幂等，重复运行结果一致；不再在旧值上叠加）
  规则：K=32，净胜球系数 1.0/1.25/1.5，首季 1500，之后新队 1450，不跨季回归
- 同时写入 docs/data/（前端静态站点）与 data/（后端快照），保持一份数据

用法:
    FOOTBALL_API_KEY=xxx python3 backend/data/league_data_updater.py
    python3 backend/data/league_data_updater.py --dry-run
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
DATA_DIR = BASE_DIR / "docs" / "data"
MIRROR_DIR = BASE_DIR / "data"
ENV_FILE = BASE_DIR / ".env"

BASE = "https://api.football-data.org/v4"

# 内部 league_id -> Football-Data.org 竞赛 code
LEAGUES = {
    2021: "PL",    # 英超 Premier League
    2002: "BL1",   # 德甲 Bundesliga
    2014: "PD",    # 西甲 Primera División
    2019: "SA",    # 意甲 Serie A
    2015: "FL1",   # 法甲 Ligue 1
}

ELO_K = 32.0
NEW_TEAM_ELO = 1450.0      # 升班马先验（略低于联盟均值 1500）
INITIAL_ELO = 1500.0


def current_season():
    """返回 (FD API season 参数, 内部 season 标签)"""
    now = datetime.now(timezone.utc)
    y = now.year
    if now.month >= 8:
        return str(y), f"{y}-{str(y + 1)[-2:]}"
    return str(y - 1), f"{y - 1}-{str(y)[-2:]}"


def get_api_key() -> str:
    env_key = os.environ.get("FOOTBALL_API_KEY")
    if env_key:
        return env_key
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            if line.startswith("FOOTBALL_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    sys.exit("❌ 设 FOOTBALL_API_KEY 环境变量，或创建 .env 文件")


def fetch(path: str, key: str) -> dict:
    url = f"{BASE}{path}"
    req = urllib.request.Request(url, headers={"X-Auth-Token": key})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def load_json(path: Path):
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return None


def _finished(m):
    return m.get("status") == "FINISHED" and m.get("score_home") is not None and m.get("score_away") is not None


def recompute_elo(matches_by_league: dict, hfa_map: dict) -> dict:
    """从全量历史重算 Elo（幂等）。

    matches_by_league: {league_id: [matches...]}（含未赛，自动跳过）
    返回 {team_id: elo}
    """
    elo = {}
    for lid in sorted(matches_by_league):
        rows = [m for m in matches_by_league[lid] if _finished(m)]
        if not rows:
            continue
        rows.sort(key=lambda m: (m.get("utc_date", ""), m.get("id", 0)))
        first_season = min(m["season"] for m in rows)
        hfa = hfa_map.get(lid, 100.0)
        for m in rows:
            h_id, a_id = m["home_team_id"], m["away_team_id"]
            base = INITIAL_ELO if m["season"] == first_season else NEW_TEAM_ELO
            h_r = elo.get(h_id, base)
            a_r = elo.get(a_id, base)
            e_h = 1.0 / (1.0 + 10 ** ((a_r - (h_r + hfa)) / 400.0))
            sh, sa = m["score_home"], m["score_away"]
            if sh > sa:
                a_h = 1.0
            elif sh < sa:
                a_h = 0.0
            else:
                a_h = 0.5
            gd = abs(sh - sa)
            gf = 1.0 + (0.25 if gd == 2 else 0.5 if gd >= 3 else 0.0)
            elo[h_id] = h_r + ELO_K * gf * (a_h - e_h)
            elo[a_id] = a_r + ELO_K * gf * ((1.0 - a_h) - (1.0 - e_h))
    return elo


def _carry_live(old: dict, new: dict):
    """新数据（football-data.org）不含实时赔率：未开赛比赛继承旧记录的 live_*；已完赛则清掉"""
    if new.get("status") == "FINISHED":
        for k in [k for k in new if k.startswith("live_")]:
            del new[k]
        return
    for k, v in old.items():
        if k.startswith("live_") and k not in new:
            new[k] = v


def merge_matches(old_matches: list, new_matches: list):
    """按 id / (season, home, away) 双键合并，去重；返回 (merged, added, updated)"""
    merged = []
    by_fixture = {}
    for om in old_matches:
        k = (om.get("season"), om.get("home_team_id"), om.get("away_team_id"))
        if k in by_fixture:
            continue    # 历史文件里的重复对阵直接丢掉
        by_fixture[k] = len(merged)
        merged.append(om)
    by_id = {m["id"]: i for i, m in enumerate(merged)}

    added = updated = 0
    for nm in new_matches:
        k = (nm.get("season"), nm.get("home_team_id"), nm.get("away_team_id"))
        idx = by_id.get(nm["id"])
        if idx is not None:
            om = merged[idx]
            if (om.get("score_home") != nm.get("score_home")
                    or om.get("score_away") != nm.get("score_away")
                    or om.get("status") != nm.get("status")
                    or om.get("utc_date") != nm.get("utc_date")):
                updated += 1
            _carry_live(om, nm)
            merged[idx] = nm
            by_fixture[k] = idx
            continue
        fidx = by_fixture.get(k)
        if fidx is not None:
            # 同一对阵已有记录（可能是另一个来源的 id）：原位替换，不再追加
            _carry_live(merged[fidx], nm)
            merged[fidx] = nm
            by_id[nm["id"]] = fidx
            updated += 1
            continue
        by_id[nm["id"]] = len(merged)
        by_fixture[k] = len(merged)
        merged.append(nm)
        added += 1
    merged.sort(key=lambda x: (x.get("utc_date", ""), x.get("id", 0)))
    return merged, added, updated


def write_all(matches_by_league: dict, teams: list):
    """同时写入 docs/data 与 data/ 镜像（docs 为主，保持一份数据）"""
    for target in (DATA_DIR, MIRROR_DIR):
        target.mkdir(parents=True, exist_ok=True)
        for lid, matches in matches_by_league.items():
            with open(target / f"matches_{lid}.json", "w", encoding="utf-8") as f:
                json.dump(matches, f, ensure_ascii=False, indent=None, separators=(",", ":"))
        with open(target / "teams.json", "w", encoding="utf-8") as f:
            json.dump(teams, f, ensure_ascii=False, indent=1)


def main(dry_run: bool = False):
    key = get_api_key()
    fd_season, season_label = current_season()
    print(f"🌍 当前赛季: {season_label}（FD season={fd_season}）")

    leagues = load_json(DATA_DIR / "leagues.json") or []
    hfa_map = {l["id"]: l.get("elo_home_advantage", 100.0) for l in leagues}
    print(f"  主场优势: { {c: hfa_map.get(lid) for lid, c in LEAGUES.items()} }")

    all_teams = load_json(DATA_DIR / "teams.json") or []
    old_names = {t["id"]: t["n"] for t in all_teams}

    matches_by_league = {}
    total_added = total_updated = 0

    for league_id, code in LEAGUES.items():
        matches_path = DATA_DIR / f"matches_{league_id}.json"
        old_matches = load_json(matches_path) or []

        print(f"\n⚽ {code}（league_id={league_id}）...")
        time.sleep(1.0)  # 防 API 限流（免费档 10 次/分钟）
        try:
            data = fetch(f"/competitions/{code}/matches?season={fd_season}", key)
        except Exception as e:
            print(f"  ❌ API 请求失败: {e}")
            matches_by_league[league_id] = old_matches
            continue

        matches_raw = data.get("matches", [])
        valid = [m for m in matches_raw
                 if m.get("homeTeam", {}).get("id") and m.get("awayTeam", {}).get("id")]
        print(f"  原始 {len(matches_raw)} 场，有效 {len(valid)} 场")

        new_matches = []
        fd_finished = 0
        for m in valid:
            try:
                dt = datetime.fromisoformat(m["utcDate"].replace("Z", "+00:00"))
                utc = dt.strftime("%Y-%m-%d %H:%M:%S.000000")
            except Exception:
                utc = m["utcDate"].replace("T", " ") + ".000000"
            score = (m.get("score") or {}).get("fullTime") or {}
            score_h = score.get("home")
            score_a = score.get("away")
            winner = None
            if score_h is not None and score_a is not None:
                winner = "HOME_TEAM" if score_h > score_a else "AWAY_TEAM" if score_h < score_a else "DRAW"
            fd_status = m.get("status", "")
            status = "FINISHED" if fd_status == "FINISHED" else "SCHEDULED"
            if status == "FINISHED" and score_h is not None:
                fd_finished += 1
            rec = {
                "id": m["id"],
                "league_id": league_id,
                "season": season_label,
                "utc_date": utc,
                "status": status,
                "home_team_id": m["homeTeam"]["id"],
                "away_team_id": m["awayTeam"]["id"],
                "home_team_name": m["homeTeam"]["name"],
                "away_team_name": m["awayTeam"]["name"],
                "score_home": score_h,
                "score_away": score_a,
                "winner": winner,
            }
            new_matches.append(rec)

        merged, added, updated = merge_matches(old_matches, new_matches)
        print(f"  新赛季 {len(new_matches)} 场（{fd_finished} 已完）| 新增 {added} | 更新 {updated} | 合并后 {len(merged)} 场")
        total_added += added
        total_updated += updated
        matches_by_league[league_id] = merged

    # ===== Elo 全量重算（幂等）=====
    print("\n📈 全量重算 Elo（从 2020-21 起，重复运行结果一致）...")
    elo = recompute_elo(matches_by_league, hfa_map)

    # 球队清单：只保留在比赛中出现过的球队；队名取最新赛季（2026-27）或最近一次出现的名字
    latest_name = {}
    latest_date = {}
    for lid, matches in matches_by_league.items():
        for m in matches:
            for side in ("home", "away"):
                tid = m[f"{side}_team_id"]
                d = m.get("utc_date", "")
                if tid not in latest_date or d >= latest_date[tid]:
                    latest_date[tid] = d
                    latest_name[tid] = m[f"{side}_team_name"]
    teams = [{"id": tid, "n": latest_name[tid], "elo": round(elo.get(tid, INITIAL_ELO), 1)}
             for tid in sorted(latest_name, key=lambda t: (latest_name[t], t))]
    teams.sort(key=lambda t: -t["elo"])

    print(f"  {len(teams)} 支球队；Elo 最高: " +
          ", ".join(f"{t['n']} {t['elo']:.0f}" for t in teams[:5]))
    print(f"  ✅ 总览: 新增 {total_added} 场，更新 {total_updated} 场，球队 {len(teams)} 支")

    if dry_run:
        print("\n🔍 DRY RUN — 不写任何文件")
        return

    write_all(matches_by_league, teams)
    for target in (DATA_DIR, MIRROR_DIR):
        print(f"  ✏️  {target.relative_to(BASE_DIR)}/（matches × {len(LEAGUES)} + teams.json）")

    print("\n📌 提交建议:")
    print("  git add docs/data/ data/matches_*.json data/teams.json")
    print('  git commit -m "auto: 🏆 欧洲联赛数据更新"')
    print("  git push")


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="只打印不写")
    args = ap.parse_args()
    main(dry_run=args.dry_run)
