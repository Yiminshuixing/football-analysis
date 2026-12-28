#!/usr/bin/env python3
"""抓取未开赛比赛的当前赔率（The Odds API 免费层），写入 SCHEDULED 比赛的 live_* 字段。

市场优先链（前端 docs/js/models.js 与后端 backend/models/poisson.py 同口径）：
  Pinnacle 收盘 → 市场平均收盘 → Pinnacle 开盘 → 市场平均开盘
  → 实时 Pinnacle → 实时市场平均 → 用户输入赔率 → 模型（射正泊松 + Elo）

写入字段（仅未开赛 SCHEDULED 比赛；缺失不写；已完赛的 live_* 会被清理）：
  live_pin_h/d/a      Pinnacle 当前 1x2 赔率
  live_avg_h/d/a      所有 bookmaker 当前 1x2 赔率的算术平均
  live_books          有 1x2 赔率的 bookmaker 数量
  live_updated        赔率最后更新时间（UTC ISO8601）
  live_ou_over/under  大小球 2.5 平均赔率（仅 --markets h2h,totals 时写入）

用法：
  python3 tools/fetch_upcoming_odds.py            # 在线抓取并写回（默认 markets=h2h）
  python3 tools/fetch_upcoming_odds.py --check    # 只看匹配情况，不写文件
  python3 tools/fetch_upcoming_odds.py --offline  # 用 data/raw_odds_api/*.json 缓存（不耗额度）
  python3 tools/fetch_upcoming_odds.py --save-raw # 保存原始响应到 data/raw_odds_api/

API key 读取顺序：--key > 环境变量 ODDS_API_KEY > docs/data/odds_config.json（随仓库提交，前端按钮共用）> 仓库根 .odds_api_key（已 gitignore）
免费层额度：500 credits/月；h2h × 1 region = 1 credit/联赛 → 五大联赛每轮 5 credits。
默认行为：抓取五大联赛未开赛赔率并写回 docs/data/matches_*.json 与 data/matches_*.json（写仓库 JSON）。
"""
import argparse
import json
import os
import re
import statistics
import sys
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs" / "data"
MIRROR = ROOT / "data"
RAW = ROOT / "data" / "raw_odds_api"
API_URL = "https://api.the-odds-api.com/v4/sports/{sport}/odds/"
MATCH_WINDOW_SECONDS = 36 * 3600   # 同一对阵开赛时间容差（处理改期）

# league_id -> (The Odds API sport key, football-data 代码/缓存名)；五大联赛 + 葡超
SPORTS = {
    2021: ("soccer_epl", "E0"),
    2002: ("soccer_germany_bundesliga", "D1"),
    2014: ("soccer_spain_la_liga", "SP1"),
    2019: ("soccer_italy_serie_a", "I1"),
    2015: ("soccer_france_ligue_one", "F1"),
    2017: ("soccer_portugal_primeira_liga", "P1"),
}

# The Odds API 队名 -> 本项目规范队名（与 docs/data/matches_*.json / teams.json 一致）
ALIASES = {
    "E0": {
        "Arsenal": "Arsenal FC", "Aston Villa": "Aston Villa FC", "Bournemouth": "AFC Bournemouth",
        "Brentford": "Brentford FC", "Brighton and Hove Albion": "Brighton & Hove Albion FC",
        "Chelsea": "Chelsea FC", "Coventry City": "Coventry City FC", "Crystal Palace": "Crystal Palace FC",
        "Everton": "Everton FC", "Fulham": "Fulham FC", "Hull City": "Hull City AFC",
        "Ipswich Town": "Ipswich Town FC", "Leeds United": "Leeds United FC", "Liverpool": "Liverpool FC",
        "Manchester City": "Manchester City FC", "Manchester United": "Manchester United FC",
        "Newcastle United": "Newcastle United FC", "Nottingham Forest": "Nottingham Forest FC",
        "Sunderland": "Sunderland AFC", "Tottenham Hotspur": "Tottenham Hotspur FC",
    },
    "D1": {
        "1. FC Köln": "1. FC Köln", "Augsburg": "FC Augsburg", "Bayer Leverkusen": "Bayer 04 Leverkusen",
        "Bayern Munich": "FC Bayern München", "Borussia Dortmund": "Borussia Dortmund",
        "Borussia Monchengladbach": "Borussia Mönchengladbach", "Eintracht Frankfurt": "Eintracht Frankfurt",
        "Elversberg": "SV 07 Elversberg", "FC Schalke 04": "FC Schalke 04", "FSV Mainz 05": "1. FSV Mainz 05",
        "Hamburger SV": "Hamburger SV", "RB Leipzig": "RB Leipzig", "SC Freiburg": "SC Freiburg",
        "SC Paderborn": "SC Paderborn 07", "TSG Hoffenheim": "TSG 1899 Hoffenheim",
        "Union Berlin": "1. FC Union Berlin", "VfB Stuttgart": "VfB Stuttgart",
        "Werder Bremen": "SV Werder Bremen",
    },
    "SP1": {
        "Alavés": "Deportivo Alavés", "Athletic Bilbao": "Athletic Club",
        "Atlético Madrid": "Club Atlético de Madrid", "Barcelona": "FC Barcelona",
        "CA Osasuna": "CA Osasuna", "Celta Vigo": "RC Celta de Vigo",
        "Deportivo La Coruña": "RC Deportivo La Coruña", "Elche CF": "Elche CF",
        "Espanyol": "RCD Espanyol de Barcelona", "Getafe": "Getafe CF", "Levante": "Levante UD",
        "Málaga": "Málaga CF", "Rayo Vallecano": "Rayo Vallecano de Madrid",
        "Real Betis": "Real Betis Balompié", "Real Madrid": "Real Madrid CF",
        "Real Racing Club de Santander": "Real Racing Club de Santander",
        "Real Sociedad": "Real Sociedad de Fútbol", "Sevilla": "Sevilla FC",
        "Valencia": "Valencia CF", "Villarreal": "Villarreal CF",
    },
    "I1": {
        "AC Milan": "AC Milan", "AS Roma": "AS Roma", "Atalanta BC": "Atalanta BC",
        "Bologna": "Bologna FC 1909", "Cagliari": "Cagliari Calcio", "Como": "Como 1907",
        "Fiorentina": "ACF Fiorentina", "Frosinone": "Frosinone Calcio", "Genoa": "Genoa CFC",
        "Inter Milan": "FC Internazionale Milano", "Juventus": "Juventus FC", "Lazio": "SS Lazio",
        "Lecce": "US Lecce", "Monza": "AC Monza", "Napoli": "SSC Napoli",
        "Parma": "Parma Calcio 1913", "Sassuolo": "US Sassuolo Calcio", "Torino": "Torino FC",
        "Udinese": "Udinese Calcio", "Venezia": "Venezia FC",
    },
    "F1": {
        "AS Monaco": "AS Monaco FC", "Angers": "Angers SCO", "Auxerre": "AJ Auxerre",
        "Brest": "Stade Brestois 29", "Le Havre": "Le Havre AC", "Le Mans FC": "Le Mans FC",
        "Lille": "Lille OSC", "Lorient": "FC Lorient", "Lyon": "Olympique Lyonnais",
        "Marseille": "Olympique de Marseille", "Nice": "OGC Nice", "Paris FC": "Paris FC",
        "Paris Saint Germain": "Paris Saint-Germain FC", "RC Lens": "Racing Club de Lens",
        "Rennes": "Stade Rennais FC 1901", "Strasbourg": "RC Strasbourg Alsace",
        "Toulouse": "Toulouse FC", "Troyes": "ES Troyes AC",
    },
    "P1": {
        "Benfica": "SL Benfica", "SL Benfica": "SL Benfica", "FC Porto": "FC Porto", "Porto": "FC Porto",
        "Sporting Lisbon": "Sporting CP", "Sporting CP": "Sporting CP", "Braga": "SC Braga", "SC Braga": "SC Braga",
        "Sporting Braga": "SC Braga", "Vitória SC": "Vitória SC", "Vitoria SC": "Vitória SC",
        "Vitória de Guimarães": "Vitória SC", "Famalicão": "FC Famalicão", "FC Famalicão": "FC Famalicão",
        "FC Arouca": "FC Arouca", "Arouca": "FC Arouca", "GD Estoril Praia": "GD Estoril Praia",
        "Estoril": "GD Estoril Praia", "Gil Vicente": "Gil Vicente FC", "Gil Vicente FC": "Gil Vicente FC",
        "Moreirense FC": "Moreirense FC", "Moreirense": "Moreirense FC", "Casa Pia": "Casa Pia AC",
        "Casa Pia AC": "Casa Pia AC", "Rio Ave FC": "Rio Ave FC", "Rio Ave": "Rio Ave FC",
        "CD Santa Clara": "CD Santa Clara", "Santa Clara": "CD Santa Clara", "CD Nacional": "CD Nacional",
        "Nacional": "CD Nacional", "Estrela Amadora": "Estrela da Amadora",
        "Estrela da Amadora": "Estrela da Amadora", "SC Farense": "SC Farense", "Farense": "SC Farense",
        "Boavista": "Boavista FC", "Boavista FC": "Boavista FC", "Portimonense": "Portimonense SC",
        "Portimonense SC": "Portimonense SC", "FC Vizela": "FC Vizela", "Vizela": "FC Vizela",
        "GD Chaves": "GD Chaves", "Chaves": "GD Chaves", "CD Tondela": "CD Tondela", "Tondela": "CD Tondela",
        "FC Paços de Ferreira": "FC Paços de Ferreira", "CS Maritimo": "CS Marítimo",
        "CS Marítimo": "CS Marítimo", "Marítimo": "CS Marítimo", "Académico de Viseu": "Académico de Viseu FC",
        "Academico Viseu": "Académico de Viseu FC", "AVS": "AVS Futebol SAD", "AVS Futebol SAD": "AVS Futebol SAD",
        "Alverca": "FC Alverca", "FC Alverca": "FC Alverca",
    },
}

# 前端「抓取本联赛赔率」按钮也用同一份别名表：docs/data/odds_aliases.json 为准，文件缺失时用上面的内置表
_ALIAS_FILE = DOCS / "odds_aliases.json"
if _ALIAS_FILE.exists():
    try:
        ALIASES = json.loads(_ALIAS_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass

_STOP = {
    "fc", "afc", "cf", "sc", "ac", "as", "ud", "cd", "ca", "rc", "sv", "vfb", "vfl", "tsg", "fsv",
    "ssc", "ss", "acf", "ogc", "aj", "es", "us", "bc", "rcd", "club", "de", "futbol", "balompie",
    "calcio", "1909", "1907", "1913", "04", "05", "07", "29", "1901", "1",
}

LIVE_KEYS = ("live_pin_h", "live_pin_d", "live_pin_a", "live_avg_h", "live_avg_d", "live_avg_a",
             "live_books", "live_updated", "live_ou_over", "live_ou_under")


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-z0-9 ]", " ", s.lower())
    return " ".join(s.split())


def resolve_team(code: str, api_name: str, our_names: set):
    """把 The Odds API 队名解析为规范队名；解析不了返回 None"""
    alias = ALIASES.get(code, {})
    hit = alias.get(api_name)
    if hit and hit in our_names:
        return hit
    n = _norm(api_name)
    exact = [o for o in our_names if _norm(o) == n]
    if len(exact) == 1:
        return exact[0]
    toks = set(n.split()) - _STOP
    if toks:
        cands = [o for o in our_names if toks <= (set(_norm(o).split()) - _STOP)]
        if len(cands) == 1:
            return cands[0]
    return None


def parse_api_dt(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def parse_utc(s: str):
    if not s:
        return None
    try:
        return datetime.strptime(s[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def fetch_events(sport: str, key: str, markets: str, regions: str, timeout: int = 30):
    url = (API_URL.format(sport=sport)
           + f"?apiKey={key}&regions={regions}&markets={markets}&oddsFormat=decimal")
    req = urllib.request.Request(url, headers={"User-Agent": "football-analysis/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode("utf-8"))
        headers = {k.lower(): v for k, v in r.headers.items()}
    return data, headers


def extract_market(event: dict, markets: str) -> dict:
    """从 The Odds API event 提取 live_pin / live_avg / live_books / live_updated（可选 live_ou_*）"""
    home, away = event["home_team"], event["away_team"]
    h2h = []
    pin = None
    ou = []
    last_upd = None
    for b in event.get("bookmakers", []):
        for mk in b.get("markets", []):
            if mk.get("key") == "h2h":
                prices = {o.get("name"): o.get("price") for o in mk.get("outcomes", [])}
                h, d, a = prices.get(home), prices.get("Draw"), prices.get(away)
                if all(isinstance(x, (int, float)) and x > 1 for x in (h, d, a)):
                    h2h.append((float(h), float(d), float(a)))
                    if b.get("key") == "pinnacle":
                        pin = (float(h), float(d), float(a))
                    lu = mk.get("last_update") or b.get("last_update")
                    if lu and (last_upd is None or lu > last_upd):
                        last_upd = lu
            elif mk.get("key") == "totals" and "totals" in markets:
                over = [o.get("price") for o in mk.get("outcomes", [])
                        if o.get("name") == "Over" and abs(float(o.get("point", 2.5)) - 2.5) < 0.01]
                under = [o.get("price") for o in mk.get("outcomes", [])
                         if o.get("name") == "Under" and abs(float(o.get("point", 2.5)) - 2.5) < 0.01]
                if over and under and over[0] and under[0] and over[0] > 1 and under[0] > 1:
                    ou.append((float(over[0]), float(under[0])))
    if not h2h:
        return {}
    rec = {}
    if pin:
        rec["live_pin_h"], rec["live_pin_d"], rec["live_pin_a"] = (round(x, 3) for x in pin)
    rec["live_avg_h"] = round(statistics.fmean(x[0] for x in h2h), 3)
    rec["live_avg_d"] = round(statistics.fmean(x[1] for x in h2h), 3)
    rec["live_avg_a"] = round(statistics.fmean(x[2] for x in h2h), 3)
    rec["live_books"] = len(h2h)
    rec["live_updated"] = last_upd or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if ou:
        rec["live_ou_over"] = round(statistics.fmean(x[0] for x in ou), 3)
        rec["live_ou_under"] = round(statistics.fmean(x[1] for x in ou), 3)
    return rec


def strip_finished(matches: list) -> int:
    """已完赛比赛不应再有 live_* 字段（赛前赔率已由收盘赔率接管）"""
    removed = 0
    for m in matches:
        if m.get("status") == "FINISHED":
            for k in [k for k in m if k.startswith("live_")]:
                del m[k]
                removed += 1
    return removed


def apply_events(matches: list, events: list, code: str, markets: str, check: bool = False):
    our_names = {m.get("home_team_name") for m in matches} | {m.get("away_team_name") for m in matches}
    upcoming = [m for m in matches if m.get("status") != "FINISHED"]
    matched = 0
    unmatched_events = []
    unmatched_teams = set()
    for ev in events:
        hc = resolve_team(code, ev.get("home_team", ""), our_names)
        ac = resolve_team(code, ev.get("away_team", ""), our_names)
        if not hc or not ac:
            unmatched_teams.add(f"{ev.get('home_team')} vs {ev.get('away_team')}")
            continue
        et = parse_api_dt(ev["commence_time"])
        cands = []
        for m in upcoming:
            if m.get("home_team_name") == hc and m.get("away_team_name") == ac:
                mt = parse_utc(m.get("utc_date"))
                diff = abs((et - mt).total_seconds()) if mt else 10 ** 9
                cands.append((diff, m))
        cands.sort(key=lambda x: x[0])
        if not cands or cands[0][0] > MATCH_WINDOW_SECONDS:
            unmatched_events.append(f"{ev['commence_time']} {hc} vs {ac}")
            continue
        rec = extract_market(ev, markets)
        if not rec:
            continue
        if not check:
            cands[0][1].update(rec)
        matched += 1
    return matched, unmatched_events, unmatched_teams


def write_json(path: Path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description="抓取未开赛比赛实时赔率（The Odds API）")
    ap.add_argument("--key", help="API key（默认读 ODDS_API_KEY 或 .odds_api_key）")
    ap.add_argument("--offline", action="store_true", help="用 data/raw_odds_api/ 缓存，不请求网络")
    ap.add_argument("--check", action="store_true", help="只报告匹配情况，不写文件")
    ap.add_argument("--save-raw", action="store_true", help="保存原始响应到 data/raw_odds_api/")
    ap.add_argument("--markets", default="h2h", help="h2h 或 h2h,totals（每多一个市场多 1 credit/联赛）")
    ap.add_argument("--regions", default="eu", help="bookmaker 区域，默认 eu（含 pinnacle）")
    ap.add_argument("--days", type=int, default=0, help="只处理未来 N 天内的比赛（0=不限）")
    ap.add_argument("--leagues", default="", help="只抓指定联赛 ID（逗号分隔，如 2021,2014；留空=全部五大联赛）")
    args = ap.parse_args()

    only = {int(x) for x in args.leagues.replace(" ", "").split(",") if x} if args.leagues else set()

    key = (args.key or os.environ.get("ODDS_API_KEY", "")).strip()
    if not key and not args.offline:
        # 与前端按钮共用同一份配置：docs/data/odds_config.json（随仓库提交）
        cfg = DOCS / "odds_config.json"
        if cfg.exists():
            try:
                key = (json.loads(cfg.read_text(encoding="utf-8")).get("api_key") or "").strip()
            except Exception:
                key = ""
    if not key and not args.offline:
        kf = ROOT / ".odds_api_key"
        if kf.exists():
            key = kf.read_text(encoding="utf-8").strip()
    if not key and not args.offline:
        print("⚠️ 未配置 The Odds API key（docs/data/odds_config.json / ODDS_API_KEY / .odds_api_key），跳过实时赔率抓取。")
        return 0

    now = datetime.now(timezone.utc)
    quota = None
    total_matched = total_events = 0
    for lid, (sport, code) in SPORTS.items():
        if only and lid not in only:
            continue
        path = DOCS / f"matches_{lid}.json"
        matches = json.loads(path.read_text(encoding="utf-8"))
        removed = strip_finished(matches)

        raw_path = RAW / f"{code}.json"
        if args.offline:
            events = json.loads(raw_path.read_text(encoding="utf-8")) if raw_path.exists() else []
        else:
            try:
                events, hdr = fetch_events(sport, key, args.markets, args.regions)
            except urllib.error.HTTPError as e:
                print(f"⚠️ {sport} 请求失败 HTTP {e.code}: {e.read()[:160]!r}")
                continue
            except Exception as e:  # 网络异常不阻塞数据更新
                print(f"⚠️ {sport} 请求失败: {e}")
                continue
            quota = hdr.get("x-requests-remaining", quota)
            if args.save_raw:
                RAW.mkdir(parents=True, exist_ok=True)
                write_json(raw_path, events)

        if args.days:
            cutoff = now + timedelta(days=args.days)
            events = [e for e in events if parse_api_dt(e["commence_time"]) <= cutoff]

        matched, un_events, un_teams = apply_events(matches, events, code, args.markets, args.check)
        total_matched += matched
        total_events += len(events)
        print(f"  {lid} {code}: events={len(events)} 匹配={matched} 未匹配对阵={len(un_events)} 清理已完赛live={removed}")
        if un_teams:
            print(f"    ⚠️ 未映射队名: {sorted(un_teams)}")
        if un_events:
            print(f"    ⚠️ 未匹配对阵: {un_events[:5]}")
        if not args.check:
            write_json(path, matches)
            write_json(MIRROR / f"matches_{lid}.json", matches)

    print(f"合计: 匹配 {total_matched}/{total_events} 场未开赛比赛；API 剩余额度: {quota if quota is not None else 'n/a'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
