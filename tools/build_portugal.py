#!/usr/bin/env python3
"""构建葡超（Primeira Liga，league_id=2017）数据集：football-data.co.uk P1 CSV -> matches_2017.json

- 历史/已赛：data/raw_football_data/P1_{season}.csv（2020..2627 共 7 季，每季 18 队 306 场）
  CSV 时间视为英国本地时间（夏季 BST=UTC+1，冬季 GMT=UTC），转成 utc_date（UTC）
- 未赛赛程：data/raw_odds_api/P1.json（The Odds API，可选）→ SCHEDULED 记录
- 幂等：重跑结果一致；已有 SCHEDULED 记录保留，CSV 出现的对阵以 CSV（FINISHED）为准
- 同时写 docs/data/matches_2017.json 与 data/matches_2017.json

用法：
  python3 tools/build_portugal.py            # 构建并写文件
  python3 tools/build_portugal.py --check      # 只打印统计
  python3 tools/build_portugal.py --fetch      # 重新下载 CSV（强制刷新当季）+ 拉一次 P1 赔率/赛程（耗 1 credit）
  python3 tools/build_portugal.py --fetch-csv  # 只强制刷新当季 CSV（不耗 API 额度，CI 每周自动跑用这个）
"""
import argparse
import collections
import csv
import hashlib
import json
import math
import re
import unicodedata
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs" / "data"
MIRROR = ROOT / "data"
RAW_CSV = ROOT / "data" / "raw_football_data"
RAW_ODDS = ROOT / "data" / "raw_odds_api"
LEAGUE_ID = 2017

SEASONS = {
    "2020": "2020-21", "2122": "2021-22", "2223": "2022-23", "2324": "2023-24",
    "2425": "2024-25", "2526": "2025-26", "2627": "2026-27",
}

# football-data.co.uk 短名 -> (队 ID, 规范队名)；ID 段 8701-8799 专供葡超，与五大联赛不冲突
TEAMS = {
    "Academico Viseu": (8701, "Académico de Viseu FC"),
    "AVS": (8702, "AVS Futebol SAD"),
    "Belenenses": (8703, "Belenenses SAD"),
    "Boavista": (8704, "Boavista FC"),
    "Casa Pia": (8705, "Casa Pia AC"),
    "Nacional": (8706, "CD Nacional"),
    "Santa Clara": (8707, "CD Santa Clara"),
    "Tondela": (8708, "CD Tondela"),
    "Maritimo": (8709, "CS Marítimo"),
    "Estrela": (8710, "Estrela da Amadora"),
    "Alverca": (8711, "FC Alverca"),
    "Arouca": (8712, "FC Arouca"),
    "Famalicao": (8713, "FC Famalicão"),
    "Pacos Ferreira": (8714, "FC Paços de Ferreira"),
    "Porto": (8715, "FC Porto"),
    "Vizela": (8716, "FC Vizela"),
    "Chaves": (8717, "GD Chaves"),
    "Estoril": (8718, "GD Estoril Praia"),
    "Gil Vicente": (8719, "Gil Vicente FC"),
    "Moreirense": (8720, "Moreirense FC"),
    "Portimonense": (8721, "Portimonense SC"),
    "Rio Ave": (8722, "Rio Ave FC"),
    "Sp Braga": (8723, "SC Braga"),
    "Farense": (8724, "SC Farense"),
    "Benfica": (8725, "SL Benfica"),
    "Sp Lisbon": (8726, "Sporting CP"),
    "Guimaraes": (8727, "Vitória SC"),
}
NAME_TO_ID = {name: tid for tid, name in TEAMS.values()}

# The Odds API 队名 -> 规范队名（前端 odds_aliases.json["P1"] 与此一致）
API_ALIASES = {
    "Benfica": "SL Benfica", "SL Benfica": "SL Benfica",
    "FC Porto": "FC Porto", "Porto": "FC Porto",
    "Sporting Lisbon": "Sporting CP", "Sporting CP": "Sporting CP",
    "Braga": "SC Braga", "SC Braga": "SC Braga", "Sporting Braga": "SC Braga",
    "Vitória SC": "Vitória SC", "Vitoria SC": "Vitória SC", "Vitória de Guimarães": "Vitória SC",
    "Famalicão": "FC Famalicão", "FC Famalicão": "FC Famalicão",
    "FC Arouca": "FC Arouca", "Arouca": "FC Arouca",
    "GD Estoril Praia": "GD Estoril Praia", "Estoril": "GD Estoril Praia",
    "Gil Vicente": "Gil Vicente FC", "Gil Vicente FC": "Gil Vicente FC",
    "Moreirense FC": "Moreirense FC", "Moreirense": "Moreirense FC",
    "Casa Pia": "Casa Pia AC", "Casa Pia AC": "Casa Pia AC",
    "Rio Ave FC": "Rio Ave FC", "Rio Ave": "Rio Ave FC",
    "CD Santa Clara": "CD Santa Clara", "Santa Clara": "CD Santa Clara",
    "CD Nacional": "CD Nacional", "Nacional": "CD Nacional",
    "Estrela Amadora": "Estrela da Amadora", "Estrela da Amadora": "Estrela da Amadora",
    "SC Farense": "SC Farense", "Farense": "SC Farense",
    "Boavista": "Boavista FC", "Boavista FC": "Boavista FC",
    "Portimonense": "Portimonense SC", "Portimonense SC": "Portimonense SC",
    "FC Vizela": "FC Vizela", "Vizela": "FC Vizela",
    "GD Chaves": "GD Chaves", "Chaves": "GD Chaves",
    "CD Tondela": "CD Tondela", "Tondela": "CD Tondela",
    "FC Paços de Ferreira": "FC Paços de Ferreira",
    "CS Maritimo": "CS Marítimo", "CS Marítimo": "CS Marítimo", "Marítimo": "CS Marítimo",
    "Académico de Viseu": "Académico de Viseu FC", "Academico Viseu": "Académico de Viseu FC",
    "AVS": "AVS Futebol SAD", "AVS Futebol SAD": "AVS Futebol SAD",
    "Alverca": "FC Alverca", "FC Alverca": "FC Alverca",
}

# CSV 列 -> (JSON 字段, 类型)
FIELD_MAP = [
    ("AvgH", "odds_h", "odds"), ("AvgD", "odds_d", "odds"), ("AvgA", "odds_a", "odds"),
    ("B365H", "b365_h", "odds"), ("B365D", "b365_d", "odds"), ("B365A", "b365_a", "odds"),
    ("PSH", "pin_h", "odds"), ("PSD", "pin_d", "odds"), ("PSA", "pin_a", "odds"),
    ("PPH", "pin_h", "odds"), ("PPD", "pin_d", "odds"), ("PPA", "pin_a", "odds"),
    ("MaxH", "max_h", "odds"), ("MaxD", "max_d", "odds"), ("MaxA", "max_a", "odds"),
    ("AvgCH", "odds_c_h", "odds"), ("AvgCD", "odds_c_d", "odds"), ("AvgCA", "odds_c_a", "odds"),
    ("B365CH", "b365_c_h", "odds"), ("B365CD", "b365_c_d", "odds"), ("B365CA", "b365_c_a", "odds"),
    ("PSCH", "pin_c_h", "odds"), ("PSCD", "pin_c_d", "odds"), ("PSCA", "pin_c_a", "odds"),
    ("PPCH", "pin_c_h", "odds"), ("PPCD", "pin_c_d", "odds"), ("PPCA", "pin_c_a", "odds"),
    ("MaxCH", "max_c_h", "odds"), ("MaxCD", "max_c_d", "odds"), ("MaxCA", "max_c_a", "odds"),
    ("Avg>2.5", "ou_over", "odds"), ("Avg<2.5", "ou_under", "odds"),
    ("B365>2.5", "b365_ou_over", "odds"), ("B365<2.5", "b365_ou_under", "odds"),
    ("P>2.5", "pin_ou_over", "odds"), ("P<2.5", "pin_ou_under", "odds"),
    ("AvgC>2.5", "ou_c_over", "odds"), ("AvgC<2.5", "ou_c_under", "odds"),
    ("B365C>2.5", "b365_ou_c_over", "odds"), ("B365C<2.5", "b365_ou_c_under", "odds"),
    ("PC>2.5", "pin_ou_c_over", "odds"), ("PC<2.5", "pin_ou_c_under", "odds"),
    ("AHh", "ah_line", "line"),
    ("AvgAHH", "ah_h", "odds"), ("AvgAHA", "ah_a", "odds"),
    ("B365AHH", "b365_ah_h", "odds"), ("B365AHA", "b365_ah_a", "odds"),
    ("PAHH", "pin_ah_h", "odds"), ("PAHA", "pin_ah_a", "odds"),
    ("AHCh", "ah_c_line", "line"),
    ("AvgCAHH", "ah_c_h", "odds"), ("AvgCAHA", "ah_c_a", "odds"),
    ("B365CAHH", "b365_ah_c_h", "odds"), ("B365CAHA", "b365_ah_c_a", "odds"),
    ("PCAHH", "pin_ah_c_h", "odds"), ("PCAHA", "pin_ah_c_a", "odds"),
]

STAT_MAP = [
    ("HTHG", "ht_h", int), ("HTAG", "ht_a", int),
    ("HS", "hs", int), ("AS", "as", int), ("HST", "hst", int), ("AST", "ast", int),
    ("HC", "hc", int), ("AC", "ac", int), ("HF", "hf", int), ("AF", "af", int),
    ("HY", "hy", int), ("AY", "ay", int), ("HR", "hr", int), ("AR", "ar", int),
]


def num(v):
    if v is None:
        return None
    s = str(v).strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _last_sunday(year: int, month: int) -> datetime:
    d = datetime(year, month + 1, 1) - timedelta(days=1)
    while d.weekday() != 6:
        d -= timedelta(days=1)
    return d


def uk_local_to_utc(y, mo, d, h, mi):
    """英国本地时间 -> UTC（BST：3 月最后一个周日 ~ 10 月最后一个周日）"""
    dt = datetime(y, mo, d, h, mi)
    bst_start = _last_sunday(y, 3).replace(hour=1)
    bst_end = _last_sunday(y, 10).replace(hour=1)
    if bst_start <= dt < bst_end:
        dt -= timedelta(hours=1)
    return dt


def parse_csv_dt(date_s: str, time_s: str) -> str:
    d, mo, y = (int(x) for x in date_s.strip().split("/"))
    hh, mm = (int(x) for x in (time_s or "00:00").strip().split(":")[:2])
    utc = uk_local_to_utc(y, mo, d, hh, mm)
    return utc.strftime("%Y-%m-%d %H:%M:%S.000000")


def synth_id(tag: str) -> int:
    n = int(hashlib.md5(tag.encode("utf-8")).hexdigest()[:10], 16) % 10 ** 10
    return 907000000000 + n


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-z0-9 ]", " ", s.lower())
    return " ".join(s.split())


_STOP = {"fc", "sc", "cd", "gd", "cs", "sl", "ac", "sad", "futebol", "de", "da", "do"}
_CANON_BY_NORM = {_norm(k): k for k in API_ALIASES}


def resolve_api_team(name: str):
    hit = API_ALIASES.get(name)
    if hit:
        return hit
    n = _norm(name)
    if n in _CANON_BY_NORM:
        return _CANON_BY_NORM[n]
    toks = set(n.split()) - _STOP
    if toks:
        cands = [c for c in NAME_TO_ID if toks <= (set(_norm(c).split()) - _STOP)]
        if len(cands) == 1:
            return cands[0]
    return None


def _current_csv_code() -> str:
    """当前赛季对应的 CSV 赛季码（如 2026-27 -> 2627），与 SEASONS 键一致"""
    now = datetime.now(timezone.utc)
    y = now.year if now.month >= 8 else now.year - 1
    return f"{y % 100:02d}{(y + 1) % 100:02d}"


def fetch_csv(force_current=True):
    """下载 CSV 到 data/raw_football_data/；force_current=True 时强制重下当季文件（其他赛季已缓存则跳过）"""
    RAW_CSV.mkdir(parents=True, exist_ok=True)
    cur = _current_csv_code()
    for sy in SEASONS:
        p = RAW_CSV / f"P1_{sy}.csv"
        force = force_current and sy == cur
        if p.exists() and not force and p.stat().st_size > 500:
            continue
        url = f"https://football-data.co.uk/mmz4281/{sy}/P1.csv"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                data = r.read()
            if len(data) <= 500:
                print(f"  ⚠️ {p.name} 返回内容异常（{len(data)} 字节），沿用缓存")
                continue
            p.write_bytes(data)
            print(f"  ⬇ {p.name}（{len(data)//1024} KB）")
        except Exception as e:  # 网络失败不中断，用已有缓存继续
            print(f"  ⚠️ 下载 {p.name} 失败，沿用缓存: {e}")


def fetch_odds_events():
    """拉一次 The Odds API 葡超赔率（1 credit/次），保存 raw 供排赛程/填 live_* 用"""
    cfg = DOCS / "odds_config.json"
    key = json.loads(cfg.read_text(encoding="utf-8")).get("api_key", "").strip()
    if not key:
        print("  ⚠️ 无 API key，跳过拉取赛程")
        return
    url = (f"https://api.the-odds-api.com/v4/sports/soccer_portugal_primeira_liga/odds/"
           f"?apiKey={key}&regions=eu&markets=h2h&oddsFormat=decimal")
    req = urllib.request.Request(url, headers={"User-Agent": "football-analysis/1.0"})
    with urllib.request.urlopen(req, timeout=40) as r:
        data = json.loads(r.read().decode("utf-8"))
        hdr = {k.lower(): v for k, v in r.headers.items()}
    RAW_ODDS.mkdir(parents=True, exist_ok=True)
    (RAW_ODDS / "P1.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    print(f"  ⬇ 拉取 P1 events {len(data)} 场，剩余额度 {hdr.get('x-requests-remaining', '?')}")


def csv_records():
    recs = {}
    for sy, season in SEASONS.items():
        p = RAW_CSV / f"P1_{sy}.csv"
        if not p.exists():
            print(f"  ⚠️ 缺 {p.name}")
            continue
        with open(p, encoding="utf-8-sig", newline="") as fh:
            rd = csv.DictReader(fh)
            cols = set(rd.fieldnames or [])
            for r in rd:
                hshort, ashort = (r.get("HomeTeam") or "").strip(), (r.get("AwayTeam") or "").strip()
                if not hshort or not ashort:
                    continue
                if hshort not in TEAMS or ashort not in TEAMS:
                    print(f"  ⚠️ 未映射队名: {hshort!r} / {ashort!r}")
                    continue
                ht_id, ht_name = TEAMS[hshort]
                at_id, at_name = TEAMS[ashort]
                sh, sa = num(r.get("FTHG")), num(r.get("FTAG"))
                finished = sh is not None and sa is not None
                rec = {
                    "id": None,
                    "league_id": LEAGUE_ID,
                    "season": season,
                    "utc_date": parse_csv_dt(r.get("Date", ""), r.get("Time", "")),
                    "status": "FINISHED" if finished else "SCHEDULED",
                    "home_team_id": ht_id,
                    "away_team_id": at_id,
                    "home_team_name": ht_name,
                    "away_team_name": at_name,
                    "score_home": int(sh) if finished else None,
                    "score_away": int(sa) if finished else None,
                    "winner": (None if not finished else "HOME_TEAM" if sh > sa else "AWAY_TEAM" if sh < sa else "DRAW"),
                }
                for col, field, cast in STAT_MAP:
                    v = num(r.get(col))
                    if v is not None:
                        rec[field] = cast(v)
                for col, field, kind in FIELD_MAP:
                    if col not in cols:
                        continue
                    v = num(r.get(col))
                    if v is None:
                        continue
                    if kind == "line":
                        rec[field] = v
                    elif v > 1.0:
                        rec[field] = round(v, 3)
                rec["id"] = synth_id(f"por|{season}|{ht_id}|{at_id}")
                key = (season, ht_id, at_id)
                recs[key] = rec
    # ID 冲突兜底
    seen = {}
    for key, rec in recs.items():
        while rec["id"] in seen:
            rec["id"] += 1
        seen[rec["id"]] = key
    return recs


def schedule_records(existing: dict):
    """从 data/raw_odds_api/P1.json 的 events 生成 / 刷新 SCHEDULED 记录"""
    p = RAW_ODDS / "P1.json"
    if not p.exists():
        return {}
    events = json.loads(p.read_text(encoding="utf-8"))
    out = {}
    for ev in events:
        hc = resolve_api_team(ev.get("home_team", ""))
        ac = resolve_api_team(ev.get("away_team", ""))
        if not hc or not ac:
            print(f"  ⚠️ 未映射 The Odds API 队名: {ev.get('home_team')} vs {ev.get('away_team')}")
            continue
        ct = ev.get("commence_time", "")
        try:
            dt = datetime.strptime(ct[:19], "%Y-%m-%dT%H:%M:%S")
        except ValueError:
            continue
        utc_date = dt.strftime("%Y-%m-%d %H:%M:%S.000000")
        season = f"{dt.year}-{str(dt.year + 1)[-2:]}" if dt.month >= 8 else f"{dt.year - 1}-{str(dt.year)[-2:]}"
        hid, aid = NAME_TO_ID[hc], NAME_TO_ID[ac]
        key = (season, hid, aid)
        old = existing.get(key)
        rec = {
            "id": old["id"] if old and old.get("id") else synth_id(f"por|{season}|{hid}|{aid}"),
            "league_id": LEAGUE_ID,
            "season": season,
            "utc_date": utc_date,
            "status": "SCHEDULED",
            "home_team_id": hid,
            "away_team_id": aid,
            "home_team_name": hc,
            "away_team_name": ac,
            "score_home": None,
            "score_away": None,
            "winner": None,
        }
        # 继承旧记录上的实时赔率字段（fetch_upcoming_odds.py 写入，重跑构建不丢）
        if old:
            for k, v in old.items():
                if k.startswith("live_") and k not in rec:
                    rec[k] = v
        out[key] = rec
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只打印统计不写文件")
    ap.add_argument("--fetch", action="store_true", help="重新下载 CSV 并拉一次 P1 赔率/赛程")
    ap.add_argument("--fetch-csv", action="store_true", help="只强制刷新当季 CSV（不拉赔率，不耗 API 额度）")
    args = ap.parse_args()

    if args.fetch:
        fetch_csv(force_current=True)
        fetch_odds_events()
    elif args.fetch_csv:
        fetch_csv(force_current=True)

    existing_rows = []
    p_docs = DOCS / f"matches_{LEAGUE_ID}.json"
    if p_docs.exists():
        existing_rows = json.loads(p_docs.read_text(encoding="utf-8"))
    existing = {(m["season"], m["home_team_id"], m["away_team_id"]): m for m in existing_rows}

    recs = csv_records()

    # 保留旧记录里 CSV/events 都没有的（例如已排赛程但未出现在本次 raw 的 SCHEDULED）
    sched = schedule_records(existing)
    for key, rec in existing.items():
        if key not in recs and key not in sched:
            rec = dict(rec)
            if rec.get("status") == "FINISHED":
                for k in [k for k in rec if k.startswith("live_")]:
                    del rec[k]
            sched[key] = rec

    merged = {}
    merged.update(sched)
    merged.update(recs)     # CSV 记录（FINISHED）覆盖同对阵 SCHEDULED

    rows = sorted(merged.values(), key=lambda x: (x.get("utc_date", ""), x.get("id", 0)))
    by_season = collections.Counter(m["season"] for m in rows)
    fin = collections.Counter(m["season"] for m in rows if m["status"] == "FINISHED")
    print("== 葡超 2017 ==")
    for s in sorted(by_season):
        print(f"  {s}: {by_season[s]:4d} 场（完赛 {fin[s]:4d}）")
    cov = {
        "odds_c_h": sum(1 for m in rows if m.get("odds_c_h") is not None),
        "pin_c_h": sum(1 for m in rows if m.get("pin_c_h") is not None),
        "ou_c_over": sum(1 for m in rows if m.get("ou_c_over") is not None),
        "ah_c_line": sum(1 for m in rows if m.get("ah_c_line") is not None),
    }
    print(f"  合计 {len(rows)} 场；收盘赔率覆盖 {cov}")

    if args.check:
        return
    txt = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
    (DOCS / f"matches_{LEAGUE_ID}.json").write_text(txt, encoding="utf-8")
    (MIRROR / f"matches_{LEAGUE_ID}.json").write_text(txt, encoding="utf-8")
    print("✅ 写入 docs/data/matches_2017.json 与 data/matches_2017.json")


if __name__ == "__main__":
    main()
