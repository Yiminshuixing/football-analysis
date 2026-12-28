#!/usr/bin/env python3
"""把 football-data.co.uk 完整 CSV 的赔率列并入 matches_*.json（幂等，可重复运行）

来源: https://football-data.co.uk/mmz4281/{season}/{code}.csv
  E0=英超 2002->D1 德甲 2014->SP1 西甲 2019->I1 意甲 2015->F1 法甲
  赛季码: 2020, 2122, 2223, 2324, 2425, 2526, 2627

并入字段（全部可空；缺失不写）:
  开盘 1x2 : odds_h/d/a (Avg, 已有), b365_h/d/a (已有), pin_h/d/a (Pinnacle), max_h/d/a
  收盘 1x2 : odds_c_h/d/a (Avg), b365_c_h/d/a, pin_c_h/d/a, max_c_h/d/a
  开盘大小球 2.5: ou_over/ou_under (Avg), b365_ou_over/under, pin_ou_over/under
  收盘大小球 2.5: ou_c_over/ou_c_under, b365_ou_c_over/under, pin_ou_c_over/under
  开盘亚盘: ah_line, ah_h/ah_a (Avg), b365_ah_h/a, pin_ah_h/a
  收盘亚盘: ah_c_line, ah_c_h/ah_c_a, b365_ah_c_h/a, pin_ah_c_h/a
  裁判: referee (仅英超有)

用法:
  python3 tools/merge_odds_csv.py --fetch   # 下载 CSV 到 data/raw_football_data/ 并合并
  python3 tools/merge_odds_csv.py           # 用已有 CSV 重新合并
  python3 tools/merge_odds_csv.py --check   # 只报告覆盖率不写文件
"""
import argparse
import collections
import csv
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs" / "data"
MIRROR = ROOT / "data"
RAW = ROOT / "data" / "raw_football_data"
BASE_URL = "https://football-data.co.uk/mmz4281/{season}/{code}.csv"

SEASONS = {
    "2020": "2020-21", "2122": "2021-22", "2223": "2022-23", "2324": "2023-24",
    "2425": "2024-25", "2526": "2025-26", "2627": "2026-27",
}

LEAGUES = {
    2021: ("E0", {
        "Arsenal": "Arsenal FC", "Aston Villa": "Aston Villa FC", "Bournemouth": "AFC Bournemouth",
        "Brentford": "Brentford FC", "Brighton": "Brighton & Hove Albion FC", "Burnley": "Burnley FC",
        "Chelsea": "Chelsea FC", "Coventry": "Coventry City FC", "Crystal Palace": "Crystal Palace FC",
        "Everton": "Everton FC", "Fulham": "Fulham FC", "Hull": "Hull City AFC",
        "Ipswich": "Ipswich Town FC", "Leeds": "Leeds United FC", "Leicester": "Leicester City FC",
        "Liverpool": "Liverpool FC", "Luton": "Luton Town FC", "Man City": "Manchester City FC",
        "Man United": "Manchester United FC", "Newcastle": "Newcastle United FC",
        "Norwich": "Norwich City FC", "Nott'm Forest": "Nottingham Forest FC",
        "Sheffield United": "Sheffield United FC", "Southampton": "Southampton FC",
        "Sunderland": "Sunderland AFC", "Tottenham": "Tottenham Hotspur FC", "Watford": "Watford FC",
        "West Brom": "West Bromwich Albion FC", "West Ham": "West Ham United FC",
        "Wolves": "Wolverhampton Wanderers FC",
    }),
    2002: ("D1", {
        "Augsburg": "FC Augsburg", "Bayern Munich": "FC Bayern München", "Bielefeld": "Arminia Bielefeld",
        "Bochum": "Bochum", "Darmstadt": "SV Darmstadt 98", "Dortmund": "Borussia Dortmund",
        "Ein Frankfurt": "Eintracht Frankfurt", "Elversberg": "SV 07 Elversberg", "FC Koln": "1. FC Köln",
        "Freiburg": "SC Freiburg", "Greuther Furth": "SpVgg Greuther Fürth", "Hamburg": "Hamburger SV",
        "Heidenheim": "1. FC Heidenheim 1846", "Hertha": "Hertha BSC",
        "Hoffenheim": "TSG 1899 Hoffenheim", "Holstein Kiel": "Holstein Kiel",
        "Leverkusen": "Bayer 04 Leverkusen", "M'gladbach": "Borussia Mönchengladbach",
        "Mainz": "1. FSV Mainz 05", "Paderborn": "SC Paderborn 07", "RB Leipzig": "RB Leipzig",
        "Schalke 04": "FC Schalke 04", "St Pauli": "FC St. Pauli 1910", "Stuttgart": "VfB Stuttgart",
        "Union Berlin": "1. FC Union Berlin", "Werder Bremen": "SV Werder Bremen", "Wolfsburg": "VfL Wolfsburg",
    }),
    2014: ("SP1", {
        "Alaves": "Deportivo Alavés", "Almeria": "UD Almería", "Ath Bilbao": "Athletic Club",
        "Ath Madrid": "Club Atlético de Madrid", "Barcelona": "FC Barcelona", "Betis": "Real Betis Balompié",
        "Cadiz": "Cádiz CF", "Celta": "RC Celta de Vigo", "Eibar": "SD Eibar", "Elche": "Elche CF",
        "Espanol": "RCD Espanyol de Barcelona", "Getafe": "Getafe CF", "Girona": "Girona FC",
        "Granada": "Granada CF", "Huesca": "SD Huesca", "La Coruna": "RC Deportivo La Coruña",
        "Las Palmas": "UD Las Palmas", "Leganes": "CD Leganés", "Levante": "Levante UD",
        "Malaga": "Málaga CF", "Mallorca": "RCD Mallorca", "Osasuna": "CA Osasuna", "Oviedo": "Real Oviedo",
        "Real Madrid": "Real Madrid CF", "Santander": "Real Racing Club de Santander", "Sevilla": "Sevilla FC",
        "Sociedad": "Real Sociedad de Fútbol", "Valencia": "Valencia CF", "Valladolid": "Real Valladolid CF",
        "Vallecano": "Rayo Vallecano de Madrid", "Villarreal": "Villarreal CF",
    }),
    2019: ("I1", {
        "Atalanta": "Atalanta BC", "Benevento": "Benevento Calcio", "Bologna": "Bologna FC 1909",
        "Cagliari": "Cagliari Calcio", "Como": "Como 1907", "Cremonese": "US Cremonese",
        "Crotone": "FC Crotone", "Empoli": "Empoli FC", "Fiorentina": "ACF Fiorentina",
        "Frosinone": "Frosinone Calcio", "Genoa": "Genoa CFC", "Inter": "FC Internazionale Milano",
        "Juventus": "Juventus FC", "Lazio": "SS Lazio", "Lecce": "US Lecce", "Milan": "AC Milan",
        "Monza": "AC Monza", "Napoli": "SSC Napoli", "Parma": "Parma Calcio 1913",
        "Pisa": "AC Pisa 1909", "Roma": "AS Roma", "Salernitana": "US Salernitana 1919",
        "Sampdoria": "UC Sampdoria", "Sassuolo": "US Sassuolo Calcio", "Spezia": "Spezia Calcio",
        "Torino": "Torino FC", "Udinese": "Udinese Calcio", "Venezia": "Venezia FC",
        "Verona": "Hellas Verona FC",
    }),
    2015: ("F1", {
        "Ajaccio": "AC Ajaccio", "Angers": "Angers SCO", "Auxerre": "AJ Auxerre",
        "Bordeaux": "FC Girondins de Bordeaux", "Brest": "Stade Brestois 29",
        "Clermont": "Clermont Foot 63", "Dijon": "Dijon FCO", "Le Havre": "Le Havre AC",
        "Le Mans": "Le Mans FC", "Lens": "Racing Club de Lens", "Lille": "Lille OSC",
        "Lorient": "FC Lorient", "Lyon": "Olympique Lyonnais", "Marseille": "Olympique de Marseille",
        "Metz": "FC Metz", "Monaco": "AS Monaco FC", "Montpellier": "Montpellier HSC",
        "Nantes": "FC Nantes", "Nice": "OGC Nice", "Nimes": "Nîmes Olympique", "Paris FC": "Paris FC",
        "Paris SG": "Paris Saint-Germain FC", "Reims": "Stade de Reims",
        "Rennes": "Stade Rennais FC 1901", "St Etienne": "AS Saint-Étienne",
        "Strasbourg": "RC Strasbourg Alsace", "Toulouse": "Toulouse FC", "Troyes": "ES Troyes AC",
    }),
}

# CSV 列 -> JSON 字段（值为 "odds" 表示必须 >1 的赔率，"line" 表示可正可负的盘口线，"text" 文本）
FIELD_MAP = [
    # 开盘 1x2
    ("AvgH", "odds_h", "odds"), ("AvgD", "odds_d", "odds"), ("AvgA", "odds_a", "odds"),
    ("B365H", "b365_h", "odds"), ("B365D", "b365_d", "odds"), ("B365A", "b365_a", "odds"),
    ("PSH", "pin_h", "odds"), ("PSD", "pin_d", "odds"), ("PSA", "pin_a", "odds"),
    ("MaxH", "max_h", "odds"), ("MaxD", "max_d", "odds"), ("MaxA", "max_a", "odds"),
    # 收盘 1x2
    ("AvgCH", "odds_c_h", "odds"), ("AvgCD", "odds_c_d", "odds"), ("AvgCA", "odds_c_a", "odds"),
    ("B365CH", "b365_c_h", "odds"), ("B365CD", "b365_c_d", "odds"), ("B365CA", "b365_c_a", "odds"),
    ("PSCH", "pin_c_h", "odds"), ("PSCD", "pin_c_d", "odds"), ("PSCA", "pin_c_a", "odds"),
    ("MaxCH", "max_c_h", "odds"), ("MaxCD", "max_c_d", "odds"), ("MaxCA", "max_c_a", "odds"),
    # 开盘大小球 2.5
    ("Avg>2.5", "ou_over", "odds"), ("Avg<2.5", "ou_under", "odds"),
    ("B365>2.5", "b365_ou_over", "odds"), ("B365<2.5", "b365_ou_under", "odds"),
    ("P>2.5", "pin_ou_over", "odds"), ("P<2.5", "pin_ou_under", "odds"),
    # 收盘大小球 2.5
    ("AvgC>2.5", "ou_c_over", "odds"), ("AvgC<2.5", "ou_c_under", "odds"),
    ("B365C>2.5", "b365_ou_c_over", "odds"), ("B365C<2.5", "b365_ou_c_under", "odds"),
    ("PC>2.5", "pin_ou_c_over", "odds"), ("PC<2.5", "pin_ou_c_under", "odds"),
    # 开盘亚盘
    ("AHh", "ah_line", "line"),
    ("AvgAHH", "ah_h", "odds"), ("AvgAHA", "ah_a", "odds"),
    ("B365AHH", "b365_ah_h", "odds"), ("B365AHA", "b365_ah_a", "odds"),
    ("PAHH", "pin_ah_h", "odds"), ("PAHA", "pin_ah_a", "odds"),
    # 收盘亚盘
    ("AHCh", "ah_c_line", "line"),
    ("AvgCAHH", "ah_c_h", "odds"), ("AvgCAHA", "ah_c_a", "odds"),
    ("B365CAHH", "b365_ah_c_h", "odds"), ("B365CAHA", "b365_ah_c_a", "odds"),
    ("PCAHH", "pin_ah_c_h", "odds"), ("PCAHA", "pin_ah_c_a", "odds"),
    # 裁判
    ("Referee", "referee", "text"),
]

MANAGED = {f for _, f, _ in FIELD_MAP}
FIELDS = [f for _, f, _ in FIELD_MAP]


def num(v):
    if v is None:
        return None
    v = str(v).strip()
    if not v:
        return None
    try:
        x = float(v)
    except ValueError:
        return None
    return x


def fetch(force=False):
    RAW.mkdir(parents=True, exist_ok=True)
    ok = 0
    for lid, (code, _) in LEAGUES.items():
        for sy in SEASONS:
            p = RAW / f"{code}_{sy}.csv"
            if p.exists() and not force and p.stat().st_size > 500:
                ok += 1
                continue
            url = BASE_URL.format(season=sy, code=code)
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            try:
                with urllib.request.urlopen(req, timeout=40) as resp:
                    data = resp.read()
                p.write_bytes(data)
                ok += 1
                print(f"  ⬇ {p.name} ({len(data)//1024} KB)")
            except Exception as e:  # noqa
                print(f"  ❌ 下载失败 {url}: {e}")
    print(f"CSV 就绪 {ok}/{len(LEAGUES)*len(SEASONS)} -> {RAW.relative_to(ROOT)}")
    return ok


def read_csv_rows():
    """返回 {(lid, season, home_cn, away_cn): {field: value}} 与未映射队名集合"""
    table = {}
    unknown = collections.defaultdict(set)
    for lid, (code, alias) in LEAGUES.items():
        for sy, season in SEASONS.items():
            p = RAW / f"{code}_{sy}.csv"
            if not p.exists():
                print(f"  ⚠️ 缺少 {p.name}，跳过")
                continue
            with open(p, encoding="utf-8-sig", newline="") as fh:
                rd = csv.DictReader(fh)
                cols = set(rd.fieldnames or [])
                for r in rd:
                    h, a = (r.get("HomeTeam") or "").strip(), (r.get("AwayTeam") or "").strip()
                    if not h or not a or not (r.get("FTHG") or "").strip() or not (r.get("FTAG") or "").strip():
                        continue
                    hc, ac = alias.get(h), alias.get(a)
                    if not hc or not ac:
                        if not hc:
                            unknown[lid].add(h)
                        if not ac:
                            unknown[lid].add(a)
                        continue
                    rec = {}
                    for col, field, kind in FIELD_MAP:
                        if col not in cols:
                            continue
                        raw = r.get(col)
                        if kind == "text":
                            t = (raw or "").strip()
                            if t:
                                rec[field] = t
                        elif kind == "line":
                            x = num(raw)
                            if x is not None:
                                rec[field] = x
                        else:
                            x = num(raw)
                            if x is not None and x > 1.0:
                                rec[field] = round(x, 3)
                    table[(lid, season, hc, ac)] = rec
    if unknown:
        for lid, names in unknown.items():
            print(f"  ⚠️ 联赛 {lid} 有未映射队名: {sorted(names)}")
    return table, unknown


def write_json(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fetch", action="store_true", help="重新下载 CSV（覆盖缓存）")
    ap.add_argument("--check", action="store_true", help="只报告不写文件")
    args = ap.parse_args()

    if args.fetch:
        fetch(force=True)

    table, unknown = read_csv_rows()
    if unknown:
        sys.exit("存在未映射队名，请补充 alias 后重跑")

    # 覆盖率统计
    cov = collections.defaultdict(lambda: collections.Counter())
    total = 0
    for lid in LEAGUES:
        rows = json.loads((DOCS / f"matches_{lid}.json").read_text(encoding="utf-8"))
        matched = 0
        for m in rows:
            k = (lid, m["season"], m["home_team_name"], m["away_team_name"])
            rec = table.get(k)
            if rec is None:
                continue
            matched += 1
            for f in ("odds_h", "odds_c_h", "pin_h", "pin_c_h", "b365_c_h", "ou_over", "ou_c_over",
                      "pin_ou_over", "pin_ou_c_over", "ah_line", "ah_c_line", "referee"):
                if f in rec:
                    cov[m["season"]][f] += 1
        total += len(rows)
        print(f"  {lid}: 匹配 {matched}/{len(rows)}")
        if not args.check:
            for m in rows:
                k = (lid, m["season"], m["home_team_name"], m["away_team_name"])
                rec = table.get(k)
                # 先清掉旧的托管字段，再写入新值，保证幂等
                for f in MANAGED:
                    m.pop(f, None)
                if rec:
                    for f, v in rec.items():
                        m[f] = v
            write_json(DOCS / f"matches_{lid}.json", rows)
            write_json(MIRROR / f"matches_{lid}.json", rows)

    print("\n== 各赛季字段覆盖（场次数）==")
    print("  赛季      odds  pin开  pin收  b365收  OU开  pinOU  OU收  pinOU收  亚盘  亚盘收  裁判")
    for s in sorted(cov):
        c = cov[s]
        print(f"  {s}  {c['odds_h']:5d} {c['pin_h']:5d} {c['pin_c_h']:5d} {c['b365_c_h']:5d} "
              f"{c['ou_over']:5d} {c['pin_ou_over']:5d} {c['ou_c_over']:5d} {c['pin_ou_c_over']:5d} "
              f"{c['ah_line']:5d} {c['ah_c_line']:5d} {c['referee']:5d}")
    if args.check:
        print("\n(--check 模式：未写文件)")
    else:
        print(f"\n✅ 已并入 {total} 场比赛（docs/data 与 data/ 双写）")


if __name__ == "__main__":
    main()
