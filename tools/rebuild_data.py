#!/usr/bin/env python3
"""重建 docs/data 数据集（一次性清洗脚本，可重复运行）

做五件事：
1. 去掉中超（league_id=2022）：删除 matches/data 文件，leagues.json 不含 2022；
2. 统一球队 ID：把 2025-26 及之前使用 7000+ 旧 ID 的球队映射到足球数据 API 的规范 ID，
   并把 2025-26 重复的比赛（两套 id 各一份）去重；
3. 把 data/matches_*.json 里 extra_data 的射门/射正/角球/牌/半场/赔率抽成扁平字段合并进 docs；
4. 重建 teams.json：只保留六联赛出现过的球队，删掉国家队与孤儿队；
5. 从 2020-21 全量重算 Elo（幂等，不跨季回归，升班马 1450 起步）；
6. 补回源 API 缺失的一场（2025-26 法甲 Nantes vs Toulouse，取自 football-data.co.uk CSV）。

用法：
    python3 tools/rebuild_data.py          # 写回 docs/data 与 data/
    python3 tools/rebuild_data.py --check  # 只检查并打印统计，不写文件
"""
import argparse
import collections
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs" / "data"
OLDDATA = ROOT / "data"

LEAGUES = [2021, 2002, 2014, 2019, 2015, 2017]

# 旧数据（football-data.co.uk 导入）给这些球队发了 7000+ 的 ID；
# 2026-27 起 football-data.org 用回了自己的 ID。统一映射到规范 ID。
ID_CANON = {
    7422: 402,    # Brentford
    7438: 349,    # Ipswich Town
    7398: 6,      # FC Schalke 04
    7429: 454,    # Venezia
    7431: 5911,   # AC Monza
    7435: 470,    # Frosinone
    7440: 529,    # Rennes (2025-26 新数据里是 7440 "Rennes")
    7425: 531,    # ESTAC Troyes -> ES Troyes AC (2026-27 用回 531)
}

# extra_data(Football-Data.co.uk CSV 列) -> docs 里的扁平字段
EXTRA_MAP = {
    "HTHG": ("ht_h", int),
    "HTAG": ("ht_a", int),
    "HS": ("hs", int),
    "AS": ("as", int),
    "HST": ("hst", int),
    "AST": ("ast", int),
    "HC": ("hc", int),
    "AC": ("ac", int),
    "HF": ("hf", int),
    "AF": ("af", int),
    "HY": ("hy", int),
    "AY": ("ay", int),
    "HR": ("hr", int),
    "AR": ("ar", int),
    "AvgH": ("odds_h", float),
    "AvgD": ("odds_d", float),
    "AvgA": ("odds_a", float),
    "B365H": ("b365_h", float),
    "B365D": ("b365_d", float),
    "B365A": ("b365_a", float),
}

def expected_matches(lid, season):
    """每个联赛每个赛季的应赛场次（法甲 2023-24 起缩为 18 队 306 场；葡超 18 队 306 场）"""
    if lid == 2015:
        return 306 if season >= "2023-24" else 380
    if lid in (2002, 2017):
        return 306
    return 380

# 源 API 缺失的比赛，用 football-data.co.uk 的 CSV 记录补回（比分/半场/统计齐全；赔率字段由 merge_odds_csv.py 并入）
MANUAL_ADD = {
    2015: [{
        "id": 90000000001,   # 合成 ID（仅此一条），表示非 football-data.org 来源
        "league_id": 2015, "season": "2025-26", "utc_date": "2026-05-17 20:00:00.000000",
        "status": "FINISHED", "home_team_id": 543, "away_team_id": 511,
        "home_team_name": "FC Nantes", "away_team_name": "Toulouse FC",
        "score_home": 0, "score_away": 0, "winner": "DRAW",
        "ht_h": 0, "ht_a": 0, "hs": 2, "as": 2, "hst": 1, "ast": 1,
        "hf": 3, "af": 5, "hc": 2, "ac": 2, "hy": 0, "ay": 0, "hr": 0, "ar": 0,
    }],
}

# 2025-26 法甲缺的 Nantes(主) vs Toulouse 已由 MANUAL_ADD 从 CSV 补回，不再有缺口
KNOWN_MISSING = {}


def canon_id(tid):
    return ID_CANON.get(tid, tid)


def fixture_key(m):
    return (m["season"], canon_id(m["home_team_id"]), canon_id(m["away_team_id"]))


def pick_rank(m):
    """重复比赛保留哪条：已完赛 > 新 id(>=2600...) > 有 extra > 日期更晚"""
    return (
        1 if m.get("status") == "FINISHED" and m.get("score_home") is not None else 0,
        1 if m["id"] >= 26000000000 else 0,
        1 if m.get("extra_data") else 0,
        m.get("utc_date") or "",
    )


def load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, obj, indent=1):
    if indent is None:
        txt = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    else:
        txt = json.dumps(obj, ensure_ascii=False, indent=indent)
    Path(path).write_text(txt, encoding="utf-8")


def parse_extra_fields(ed):
    if not ed:
        return {}
    try:
        e = json.loads(ed) if isinstance(ed, str) else ed
    except Exception:
        return {}
    out = {}
    for src, (dst, cast) in EXTRA_MAP.items():
        v = e.get(src)
        if v in (None, ""):
            continue
        try:
            out[dst] = cast(float(v))
        except Exception:
            continue
    return out


def merge_extra(target, src):
    for k, v in src.items():
        if k not in target:
            target[k] = v


def main(check_only=False):
    # ---------- 1) 读取 docs + data 的 extra ----------
    docs = {}
    extras = collections.defaultdict(dict)   # league -> fixture_key -> fields
    for lid in LEAGUES:
        docs[lid] = load_json(DOCS / f"matches_{lid}.json")
        old = load_json(OLDDATA / f"matches_{lid}.json")
        for m in old:
            fields = parse_extra_fields(m.get("extra_data"))
            if not fields:
                continue
            k = fixture_key(m)
            cur = extras[lid]
            # 同一对阵可能有两套记录：逐字段取并集（字段越全越好）
            merge_extra(cur.setdefault(k, {}), fields)

    # ---------- 2) 规范 ID + 队名 + 去重 ----------
    # 手工补回源 API 缺失的比赛（幂等：已存在同对阵则不再追加）
    for lid, extra_rows in MANUAL_ADD.items():
        have = {(m["season"], m["home_team_id"], m["away_team_id"]) for m in docs[lid]}
        for r in extra_rows:
            if (r["season"], r["home_team_id"], r["away_team_id"]) not in have:
                docs[lid].append(dict(r))
                print(f"  ➕ 补回 {lid} {r['season']} {r['home_team_name']} vs {r['away_team_name']}")
    # 规范队名：优先用 2026-27 的名称，其次用出现最多的名字
    name_counts = collections.defaultdict(collections.Counter)
    name_2627 = {}
    for lid, rows in docs.items():
        for m in rows:
            for side in ("home", "away"):
                tid = canon_id(m[f"{side}_team_id"])
                name_counts[tid][m[f"{side}_team_name"]] += 1
                if m.get("season") == "2026-27":
                    name_2627.setdefault(tid, m[f"{side}_team_name"])
    canon_name = {tid: (name_2627.get(tid) or c.most_common(1)[0][0]) for tid, c in name_counts.items()}

    cleaned = {}
    report = {}
    for lid, rows in docs.items():
        by_fixture = {}
        dropped = 0
        remapped = 0
        for m in rows:
            mm = dict(m)
            old_h, old_a = mm["home_team_id"], mm["away_team_id"]
            mm["home_team_id"] = canon_id(old_h)
            mm["away_team_id"] = canon_id(old_a)
            if mm["home_team_id"] != old_h or mm["away_team_id"] != old_a:
                remapped += 1
            mm["home_team_name"] = canon_name[mm["home_team_id"]]
            mm["away_team_name"] = canon_name[mm["away_team_id"]]
            mm.pop("extra_data", None)
            k = (mm["season"], mm["home_team_id"], mm["away_team_id"])
            old = by_fixture.get(k)
            if old is None:
                by_fixture[k] = mm
            else:
                dropped += 1
                if pick_rank(mm) > pick_rank(old):
                    by_fixture[k] = mm
        out = sorted(by_fixture.values(), key=lambda x: (x["utc_date"], x["id"]))
        cleaned[lid] = out
        report[lid] = {"raw": len(rows), "unique": len(out), "dropped": dropped, "remapped": remapped}

    # ---------- 3) 合并 extra ----------
    extra_added = 0
    for lid, rows in cleaned.items():
        for m in rows:
            k = (m["season"], m["home_team_id"], m["away_team_id"])
            fields = extras[lid].get(k)
            if not fields:
                continue
            had = any(f in m for f in fields)
            if not had:
                extra_added += 1
            # 这些是除了已有字段之外的扁平字段，直接写入（不覆盖已有）
            for fk, fv in fields.items():
                if fk not in m:
                    m[fk] = fv

    # ---------- 4) 校验每赛季场次 ----------
    print("== 清洗结果 ==")
    problems = []
    seasons_all = []
    for lid in LEAGUES:
        rows = cleaned[lid]
        by_s = collections.Counter(m["season"] for m in rows)
        fin = collections.Counter(m["season"] for m in rows if m["status"] == "FINISHED")
        print(f"  {lid}: raw={report[lid]['raw']} -> unique={report[lid]['unique']} (dropped {report[lid]['dropped']}, remapped {report[lid]['remapped']})")
        for s in sorted(by_s):
            n = by_s[s]
            exp = expected_matches(lid, s) - KNOWN_MISSING.get((lid, s), 0)
            extra = ""
            if s != "2026-27" and n != exp:
                extra = f"  <-- 期望 {exp}"
                problems.append((lid, s, n, exp))
            if s not in ("2026-27",) and fin[s] != n:
                extra += f" (未完赛 {n - fin[s]})"
            print(f"      {s}: {n:4d} 场（完赛 {fin[s]:4d}）{extra}")
            seasons_all.append((lid, s, n))
    if problems:
        print("  ⚠️ 场次异常:", problems)

    # ---------- 5) 全量重算 Elo ----------
    leagues_meta = {l["id"]: l for l in load_json(DOCS / "leagues.json")}
    hfa = {lid: leagues_meta[lid].get("elo_home_advantage", 100) for lid in LEAGUES}
    K = 32.0
    NEW_TEAM_ELO = 1450.0   # 升班马先验（略低于联盟均值 1500）

    elo = {}
    elo_by_season = {}
    for lid in LEAGUES:
        rows = [m for m in cleaned[lid] if m["status"] == "FINISHED" and m["score_home"] is not None and m["score_away"] is not None]
        by_season = collections.defaultdict(list)
        for m in rows:
            by_season[m["season"]].append(m)
        for si, season in enumerate(sorted(by_season)):
            # 不跨季回归：连续跟踪全部赛季（实测回归会把 Elo 压回 1500、削弱信号）
            for m in sorted(by_season[season], key=lambda x: x["utc_date"]):
                hid, aid = m["home_team_id"], m["away_team_id"]
                if hid not in elo:
                    elo[hid] = NEW_TEAM_ELO if si > 0 else 1500.0
                if aid not in elo:
                    elo[aid] = NEW_TEAM_ELO if si > 0 else 1500.0
                hr, ar = elo[hid], elo[aid]
                sh, sa = m["score_home"], m["score_away"]
                eh = 1.0 / (1.0 + 10 ** ((ar - (hr + hfa[lid])) / 400.0))
                if sh > sa:
                    ah = 1.0
                elif sh < sa:
                    ah = 0.0
                else:
                    ah = 0.5
                gd = abs(sh - sa)
                gf = 1.0 + (0.25 if gd == 2 else 0.5 if gd >= 3 else 0.0)
                elo[hid] = hr + K * gf * (ah - eh)
                elo[aid] = ar + K * gf * ((1.0 - ah) - (1.0 - eh))
        elo_by_season[lid] = {tid: round(v, 1) for tid, v in elo.items()}

    # 球队清单：只保留五大联赛出现过的球队；每队只属于一个联赛
    team_league = {}
    for lid in LEAGUES:
        for m in cleaned[lid]:
            team_league[m["home_team_id"]] = lid
            team_league[m["away_team_id"]] = lid

    teams = [
        {"id": tid, "n": canon_name[tid], "elo": round(elo.get(tid, 1500.0), 1)}
        for tid in sorted(team_league)
    ]
    teams.sort(key=lambda t: (team_league[t["id"]], -t["elo"]))

    print(f"\n== Elo（全量重算，共 {len(teams)} 队）==")
    for lid in LEAGUES:
        top = [t for t in teams if team_league[t["id"]] == lid][:5]
        print(f"  {leagues_meta[lid]['name']:16s} top5: " + ", ".join(f"{t['n']} {t['elo']:.0f}" for t in top))
    print("  Elo 均值/标准差:", round(sum(t["elo"] for t in teams) / len(teams), 1),
          round((sum((t["elo"] - sum(x["elo"] for x in teams) / len(teams)) ** 2 for t in teams) / len(teams)) ** 0.5, 1))
    print("  含 extra 的比赛数:", sum(1 for lid in LEAGUES for m in cleaned[lid] if any(k in m for k in ("hst", "odds_h"))),
          "| 有赔率:", sum(1 for lid in LEAGUES for m in cleaned[lid] if "odds_h" in m))

    if check_only:
        return

    # ---------- 6) 写文件 ----------
    for lid in LEAGUES:
        write_json(DOCS / f"matches_{lid}.json", cleaned[lid], indent=None)
    write_json(DOCS / "teams.json", teams, indent=1)
    write_json(OLDDATA / "teams.json", teams, indent=1)

    # leagues.json：去掉中超 2022
    new_leagues = [l for l in load_json(DOCS / "leagues.json") if l["id"] != 2022]
    write_json(DOCS / "leagues.json", new_leagues, indent=1)
    old_leagues_path = OLDDATA / "leagues.json"
    if old_leagues_path.exists():
        old_leagues = [l for l in load_json(old_leagues_path) if l["id"] != 2022]
        write_json(old_leagues_path, old_leagues, indent=1)

    # data/ 下的旧快照也同步一份去重后的数据（去掉中超文件）
    for lid in LEAGUES:
        write_json(OLDDATA / f"matches_{lid}.json", cleaned[lid], indent=None)

    for lid in (2023, 2024, 2025, 2026, 2027, 2022):
        for base in (DOCS, OLDDATA):
            p = base / f"matches_{lid}.json"
            if p.exists() and lid == 2022:
                p.unlink()
                print("  🗑️  删除", p.relative_to(ROOT))
    print("\n✅ 写回完成")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只检查不写文件")
    args = ap.parse_args()
    main(check_only=args.check)
