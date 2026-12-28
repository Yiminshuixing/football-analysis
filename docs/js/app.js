/**
 * ⚽ 足彩泊松分析 — 预测页
 */
const CONFIG = {
    DATA_PATH: 'data',
    CACHE_TTL: 6 * 60 * 60 * 1000,
    CACHE_VERSION: 'v7-portugal',
};

// The Odds API（免费层，按需点击「抓取本联赛未开赛赔率」才消耗额度：每联赛 1 credit）
const ODDS_API = {
    BASE: 'https://api.the-odds-api.com/v4/sports',
    LEAGUES: {
        2021: { sport: 'soccer_epl', code: 'E0' },
        2002: { sport: 'soccer_germany_bundesliga', code: 'D1' },
        2014: { sport: 'soccer_spain_la_liga', code: 'SP1' },
        2019: { sport: 'soccer_italy_serie_a', code: 'I1' },
        2015: { sport: 'soccer_france_ligue_one', code: 'F1' },
        2017: { sport: 'soccer_portugal_primeira_liga', code: 'P1' },
    },
    KEY_STORAGE: 'odds_api_key',        // 已废弃：key 改读 docs/data/odds_config.json，浏览器不再保存
    CONFIG_FILE: 'odds_config.json',
    DETAIL_MARKETS: 'totals,spreads,correct_score',  // 单场接口：大小球 / 亚盘 / 正确比分（每市场 1 credit）
    DETAIL_TTL: 5 * 60 * 1000,          // 同一场 5 分钟内不重复拉取
    MATCH_WINDOW: 36 * 3600 * 1000,     // 同一对阵开赛时间容差（处理改期）
    STOP_WORDS: new Set(['fc', 'afc', 'cf', 'sc', 'ac', 'as', 'ud', 'cd', 'ca', 'rc', 'sv', 'vfb', 'vfl', 'tsg', 'fsv',
        'ssc', 'ss', 'acf', 'ogc', 'aj', 'es', 'us', 'bc', 'rcd', 'club', 'de', 'futbol', 'balompie',
        'calcio', '1909', '1907', '1913', '04', '05', '07', '29', '1901', '1']),
};

// 中文展示名（仅展示用；模型参数统一来自 docs/data/leagues.json）
const LEAGUE_META = {
    2021: { code: 'PL', name: '英格兰超级联赛', abbr: '英超' },
    2002: { code: 'BL1', name: '德国超级联赛', abbr: '德甲' },
    2014: { code: 'PD', name: '西班牙超级联赛', abbr: '西甲' },
    2019: { code: 'SA', name: '意大利超级联赛', abbr: '意甲' },
    2015: { code: 'FL1', name: '法国超级联赛', abbr: '法甲' },
    2017: { code: 'P1', name: '葡萄牙超级联赛', abbr: '葡超' },
};

// ====== 状态 ======
const state = {
    leagues: [],
    leagueParams: {},
    teams: [],
    teamsById: {},
    teamNames: { cn_to_en: {}, en_to_cn: {} },
    currentLeagueId: null,
    currentMatches: [],
    currentTeamList: [],
    homeTeam: null,
    awayTeam: null,
    oddsAliases: null,
    oddsConfig: null,
};

// ====== 缓存 ======
function cacheGet(key) {
    try {
        const raw = localStorage.getItem('fc_' + CONFIG.CACHE_VERSION + '_' + key);
        if (!raw) return null;
        const item = JSON.parse(raw);
        if (Date.now() - item.ts > CONFIG.CACHE_TTL) return null;
        return item.data;
    } catch { return null; }
}
function cacheSet(key, data) {
    try { localStorage.setItem('fc_' + CONFIG.CACHE_VERSION + '_' + key, JSON.stringify({ ts: Date.now(), data })); } catch {}
}

// ====== 数据加载 ======
async function fetchJSON(url, forceFresh) {
    if (!forceFresh) {
        const cached = cacheGet(url);
        if (cached) return cached;
    }
    const resp = await fetch(url + '?_=' + Date.now());
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!forceFresh && JSON.stringify(data).length > 1024) cacheSet(url, data);
    return data;
}

async function loadLeagues() {
    const data = await fetchJSON(`${CONFIG.DATA_PATH}/leagues.json`);
    state.leagues = data;
    state.leagueParams = {};
    for (const l of data) {
        const m = LEAGUE_META[l.id];
        if (m) { l.abbr = m.abbr; l.code = m.code; }
        // 模型参数（elo_home_advantage / dixon_coles_rho / poisson_weight /
        // poisson_fallback_weight / temperature / recent_matches / half_life）统一由 leagues.json 提供
        state.leagueParams[l.id] = l;
    }
    return data;
}

async function loadTeams() {
    // 球队表体积很小，且新增联赛会追加球队：始终拉最新，避免旧缓存里没有新球队导致显示成 Team <id>
    const data = await fetchJSON(`${CONFIG.DATA_PATH}/teams.json`, true);
    state.teams = data;
    state.teamsById = {};
    for (const t of data) state.teamsById[t.id] = t;
    return data;
}

async function loadTeamNames() {
    try { state.teamNames = await fetchJSON(`${CONFIG.DATA_PATH}/team_names.json`, true); }
    catch { state.teamNames = { cn_to_en: {}, en_to_cn: {} }; }
}

async function loadMatches(leagueId) {
    return fetchJSON(`${CONFIG.DATA_PATH}/matches_${leagueId}.json`);
}

// ====== 按需抓取未开赛赔率（The Odds API 免费层） ======
function normTeamName(s) {
    return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().replace(/\s+/g, ' ');
}
function parseUtcMs(s) {
    if (!s) return NaN;
    return Date.parse(String(s).slice(0, 19).replace(' ', 'T') + 'Z');
}
/** 把 The Odds API 队名解析为我们的规范队名（与 tools/fetch_upcoming_odds.py 同算法） */
function resolveOddsTeam(aliasMap, apiName, ourNames) {
    const hit = aliasMap[apiName];
    if (hit && ourNames.has(hit)) return hit;
    const n = normTeamName(apiName);
    if (!n) return null;
    const exact = [];
    for (const o of ourNames) if (normTeamName(o) === n) exact.push(o);
    if (exact.length === 1) return exact[0];
    const toks = n.split(' ').filter(t => t && !ODDS_API.STOP_WORDS.has(t));
    if (toks.length) {
        const cands = [];
        for (const o of ourNames) {
            const ot = new Set(normTeamName(o).split(' ').filter(t => t && !ODDS_API.STOP_WORDS.has(t)));
            if (toks.every(t => ot.has(t))) cands.push(o);
        }
        if (cands.length === 1) return cands[0];
    }
    return null;
}
/** 从 event 提取 live_pin_* / live_avg_* / live_books / live_updated（与 Python extract_market 同口径） */
function extractLiveOdds(ev) {
    const h2h = [];
    let pin = null, lastUpd = null;
    for (const b of ev.bookmakers || []) {
        for (const mk of b.markets || []) {
            if (mk.key !== 'h2h') continue;
            const price = {};
            for (const o of mk.outcomes || []) price[o.name] = o.price;
            const h = price[ev.home_team], d = price.Draw, a = price[ev.away_team];
            if ([h, d, a].every(x => typeof x === 'number' && x > 1)) {
                h2h.push([h, d, a]);
                if (b.key === 'pinnacle') pin = [h, d, a];
                const lu = mk.last_update || b.last_update;
                if (lu && (!lastUpd || lu > lastUpd)) lastUpd = lu;
            }
        }
    }
    if (!h2h.length) return null;
    const avg = i => Math.round(h2h.reduce((s, x) => s + x[i], 0) / h2h.length * 1000) / 1000;
    const rec = {
        live_avg_h: avg(0), live_avg_d: avg(1), live_avg_a: avg(2),
        live_books: h2h.length,
        live_updated: lastUpd || new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        live_event_id: ev.id || null,   // 仅内存：点选该场时用单场接口拉大小球/亚盘/比分
    };
    if (pin) {
        rec.live_pin_h = Math.round(pin[0] * 1000) / 1000;
        rec.live_pin_d = Math.round(pin[1] * 1000) / 1000;
        rec.live_pin_a = Math.round(pin[2] * 1000) / 1000;
    }
    return rec;
}
/** API key 从仓库配置 docs/data/odds_config.json 读取（随仓库提交，浏览器不保存 key） */
async function getOddsApiKey() {
    if (!state.oddsConfig) {
        try { state.oddsConfig = await fetchJSON(`${CONFIG.DATA_PATH}/${ODDS_API.CONFIG_FILE}`); }
        catch { state.oddsConfig = {}; }
    }
    const k = state.oddsConfig && state.oddsConfig.api_key;
    return (typeof k === 'string' && k.trim()) ? k.trim() : null;
}
function setOddsStatus(text, cls) {
    const el = document.getElementById('oddsStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'odds-status' + (cls ? ' ' + cls : '');
}
function fmtShortTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const p = x => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
async function ensureOddsAliases() {
    if (!state.oddsAliases) {
        try { state.oddsAliases = await fetchJSON(`${CONFIG.DATA_PATH}/odds_aliases.json`); }
        catch { state.oddsAliases = {}; }
    }
    return state.oddsAliases;
}

function clearFetchedOdds() {
    const box = document.getElementById('oddsFetched');
    if (!box) return;
    box.innerHTML = '';
    box.style.display = 'none';
}
/** 把本次按钮抓到的比赛逐场列出来：对阵 / 开赛时间 / 主平客赔率 / 来源与庄家数 */
function renderFetchedOdds(items, skipped) {
    const box = document.getElementById('oddsFetched');
    if (!box) return;
    box.innerHTML = '';
    if (!items || !items.length) { box.style.display = 'none'; return; }
    items.sort((a, b) => (parseUtcMs(a.match.utc_date) || 0) - (parseUtcMs(b.match.utc_date) || 0));
    const title = document.createElement('div');
    title.className = 'odds-fetched-title';
    title.textContent = `本次抓到的比赛（${items.length} 场${skipped ? `，另有 ${skipped} 场未匹配` : ''}）· 点击任意一场自动填入主客队，并拉取该场大小球/亚盘/比分`;
    box.appendChild(title);
    for (const { match: m, rec } of items) {
        const usePin = rec.live_pin_h != null;
        const h = usePin ? rec.live_pin_h : rec.live_avg_h;
        const d = usePin ? rec.live_pin_d : rec.live_avg_d;
        const a = usePin ? rec.live_pin_a : rec.live_avg_a;
        if (![h, d, a].every(x => typeof x === 'number' && isFinite(x))) continue;
        const row = document.createElement('div');
        row.className = 'odds-fetched-item';
        const extra = document.createElement('span');
        extra.className = 'of-extra';
        row.__extra = extra;
        row.onclick = () => pickTeamsFromList(m, rec, row);
        const teams = document.createElement('span');
        teams.className = 'of-teams';
        teams.textContent = `${teamShort(m.home_team_id)} vs ${teamShort(m.away_team_id)}`;
        const time = document.createElement('span');
        time.className = 'of-time';
        time.textContent = fmtShortTime(m.utc_date);
        const odds = document.createElement('span');
        odds.className = 'of-odds';
        odds.textContent = `${h.toFixed(2)} / ${d.toFixed(2)} / ${a.toFixed(2)}`;
        const src = document.createElement('span');
        src.className = 'of-src';
        const books = rec.live_books ? ` · ${rec.live_books}家` : '';
        src.textContent = usePin ? `Pinnacle${books}` : `平均${books}`;
        row.append(teams, time, odds, src, extra);
        box.appendChild(row);
    }
    box.style.display = 'block';
}
// ====== 单场明细：大小球 / 亚盘 / 正确比分（单场接口，3 credits/场） ======
function round3(x) { return Math.round(x * 1000) / 1000; }
function round4(x) { return Math.round(x * 10000) / 10000; }
function meanOf(arr) { return arr.reduce((s, x) => s + x, 0) / arr.length; }
/** 从单场接口返回提取：大小球（庄家数最多的盘口线）、亚盘（主队让球线）、正确比分（跨庄去水平均） */
function extractMatchDetails(ev) {
    const totalsByLine = {};   // line -> { over:[], under:[], pin:[o,u] }
    const ahByLine = {};       // 主队让球线 -> { home:[], away:[], pin:[h,a] }
    const csBooks = [];        // 每个庄家内部先归一化（去水）后的比分概率表
    let csBooksRaw = [];       // 对应赔率，用于算平均赔率
    let lastUpd = null;
    const homeApi = ev.home_team, awayApi = ev.away_team;
    for (const b of ev.bookmakers || []) {
        for (const mk of b.markets || []) {
            const lu = mk.last_update || b.last_update;
            if (lu && (!lastUpd || lu > lastUpd)) lastUpd = lu;
            if (mk.key === 'totals') {
                const over = (mk.outcomes || []).find(o => o.name === 'Over');
                const under = (mk.outcomes || []).find(o => o.name === 'Under');
                if (over && under && over.price > 1 && under.price > 1 && over.point != null && over.point === under.point) {
                    const rec = totalsByLine[over.point] || (totalsByLine[over.point] = { over: [], under: [], pin: null });
                    rec.over.push(over.price); rec.under.push(under.price);
                    if (b.key === 'pinnacle') rec.pin = [over.price, under.price];
                }
            } else if (mk.key === 'spreads') {
                const h = (mk.outcomes || []).find(o => o.name === homeApi);
                const a = (mk.outcomes || []).find(o => o.name === awayApi);
                if (h && a && h.price > 1 && a.price > 1 && h.point != null) {
                    const rec = ahByLine[h.point] || (ahByLine[h.point] = { home: [], away: [], pin: null });
                    rec.home.push(h.price); rec.away.push(a.price);
                    if (b.key === 'pinnacle') rec.pin = [h.price, a.price];
                }
            } else if (mk.key === 'correct_score') {
                const raw = {}; let sum = 0;
                for (const o of mk.outcomes || []) {
                    const m = /^(.*):(\d+)\|(.*):(\d+)$/.exec(o.name || '');
                    if (!m || !(o.price > 1)) continue;
                    const firstIsHome = m[1] === homeApi;
                    const hs = parseInt(m[2], 10), as = parseInt(m[4], 10);
                    const hh = firstIsHome ? hs : as, aa = firstIsHome ? as : hs;
                    if (hh > 10 || aa > 10) continue;
                    raw[`${hh}:${aa}`] = o.price;
                    sum += 1 / o.price;
                }
                if (sum > 0) {
                    const probs = {};
                    for (const k of Object.keys(raw)) probs[k] = (1 / raw[k]) / sum;
                    csBooks.push(probs); csBooksRaw.push(raw);
                }
            }
        }
    }
    const out = {};
    // 大小球：主流盘口线（庄家数最多，平手时取较小线）；同线有 Pinnacle 优先 Pinnacle，否则跨庄平均
    const tLines = Object.keys(totalsByLine).map(Number).filter(Number.isFinite);
    if (tLines.length) {
        const line = tLines.sort((x, y) => (totalsByLine[y].over.length - totalsByLine[x].over.length) || (x - y))[0];
        const rec = totalsByLine[line];
        const usePin = rec.pin != null;
        out.live_ou_line = line;
        out.live_ou_over = round3(usePin ? rec.pin[0] : meanOf(rec.over));
        out.live_ou_under = round3(usePin ? rec.pin[1] : meanOf(rec.under));
        out.live_ou_books = rec.over.length;
        out.live_ou_src = usePin ? 'pinnacle' : 'avg';
    }
    // 亚盘：主流主队让球线（如 0 / -0.5 / +0.5）
    const aLines = Object.keys(ahByLine).map(Number).filter(Number.isFinite);
    if (aLines.length) {
        const line = aLines.sort((x, y) => (ahByLine[y].home.length - ahByLine[x].home.length) || (x - y))[0];
        const rec = ahByLine[line];
        const usePin = rec.pin != null;
        out.live_ah_line = line;
        out.live_ah_home = round3(usePin ? rec.pin[0] : meanOf(rec.home));
        out.live_ah_away = round3(usePin ? rec.pin[1] : meanOf(rec.away));
        out.live_ah_books = rec.home.length;
        out.live_ah_src = usePin ? 'pinnacle' : 'avg';
    }
    // 正确比分：每庄家去水后跨庄平均概率，保留前 12 个比分，并给出平均赔率
    if (csBooks.length) {
        const keys = new Set();
        for (const p of csBooks) for (const k of Object.keys(p)) keys.add(k);
        const list = [];
        for (const k of keys) {
            let s = 0, n = 0, so = 0, no = 0;
            for (let i = 0; i < csBooks.length; i++) {
                if (csBooks[i][k] != null) {
                    s += csBooks[i][k]; n++;
                    if (csBooksRaw[i][k] > 1) { so += csBooksRaw[i][k]; no++; }
                }
            }
            const [h, a] = k.split(':').map(Number);
            list.push({ h, a, p: round4(s / csBooks.length), books: n, odds: no ? round3(so / no) : null });
        }
        list.sort((x, y) => y.p - x.p);
        out.live_cs = list.slice(0, 12);
        out.live_cs_books = csBooks.length;
    }
    out.live_detail_updated = lastUpd || new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    return out;
}
function fmtHandicap(line) {
    if (line == null) return '';
    return line > 0 ? `+${line}` : String(line);
}
/** 是否是整数让球线（只有整数盘才有「让球平」，半/四分之一盘没有） */
function isIntegerLine(line) {
    return typeof line === 'number' && isFinite(line) && Math.abs(line - Math.round(line)) < 1e-9;
}
/** 让球平对应的事件：主队视角 line 下，让球后打平 = 主队正好净胜/净负若干球 */
function ahDrawEventText(line) {
    const margin = -line;   // 主队净胜球
    if (Math.abs(margin) < 1e-9) return '即平局';
    return margin > 0 ? `主队正好净胜 ${margin} 球` : `主队正好净负 ${-margin} 球`;
}
/** 体彩让球盘某一项赢盘的条件（line 为主队让球数，负=主队让球；side: 'home' 主让球胜 | 'away' 客让球胜 | 'draw' 让球平） */
function ahBetCondition(line, side) {
    if (side === 'draw') return ahDrawEventText(line);
    if (side === 'home') {
        const m = -line + 1;   // 主队至少净胜 m 球才赢「主让球胜」
        if (m > 0) return `主队净胜 ${m} 球及以上`;
        if (m === 0) return '主队赢或平（不败）';
        return `主队最多输 ${-m} 球`;
    }
    const n = line + 1;        // 客队至少净胜 n 球才赢「客让球胜」
    if (n > 0) return `客队净胜 ${n} 球及以上`;
    if (n === 0) return '客队赢或平（不败）';
    return `客队最多输 ${-n} 球`;
}
/** 让球盘某项 vs 「胜/平/负」本身的门槛比较（历史倾向对到让球盘时解释用） */
function ahBetCompareText(line, side) {
    if (side === 'draw') return `让球平要求「${ahDrawEventText(line)}」，和「平局」不是一回事`;
    if (side === 'home') {
        const m = -line + 1;
        if (m === 1) return '平手盘的主队让球胜就是「主胜」本身';
        if (m <= 0) return `比「主胜」宽松（${ahBetCondition(line, 'home')}也算赢盘）`;
        return `比「主胜」门槛更高（要求${ahBetCondition(line, 'home')}，比主胜多净胜 ${m - 1} 球）`;
    }
    const n = line + 1;
    if (n === 1) return '平手盘的客队让球胜就是「客胜」本身';
    if (n <= 0) return `比「客胜」宽松（${ahBetCondition(line, 'away')}也算赢盘）`;
    return `比「客胜」门槛更高（要求${ahBetCondition(line, 'away')}，比客胜多净胜 ${n - 1} 球）`;
}
/** 市场隐含比分的 λ 反解口径说明 */
function xgFitLabel(fit) {
    if (!fit || !fit.method || fit.method === '1x2') return '仅由 1x2 去水概率反解';
    const parts = (fit.constraints || []).map(c => c.kind === 'ou' ? `大小球 ${c.line}` : `亚盘 主${fmtHandicap(c.line)}`);
    return `由 1x2${parts.length ? ' + ' + parts.join(' + ') : ''} 联合反解`;
}
/** 列表行/结果卡共用的明细文字 */
function formatDetailLine(m) {
    const parts = [];
    if (m.live_ou_line != null) {
        parts.push(`大小球 ${m.live_ou_line}：大 ${m.live_ou_over.toFixed(2)} / 小 ${m.live_ou_under.toFixed(2)}（${m.live_ou_books}家${m.live_ou_src === 'pinnacle' ? '·Pinnacle' : '·平均'}）`);
    }
    if (m.live_ah_line != null) {
        parts.push(`亚盘 主${fmtHandicap(m.live_ah_line)}：${m.live_ah_home.toFixed(2)} / ${m.live_ah_away.toFixed(2)}（${m.live_ah_books}家${m.live_ah_src === 'pinnacle' ? '·Pinnacle' : '·平均'}）`);
    }
    if (m.live_cs && m.live_cs.length) {
        const top = m.live_cs.slice(0, 4).map(s => `${s.h}:${s.a} ${(s.p * 100).toFixed(1)}%`).join(' · ');
        parts.push(`比分 ${top}（${m.live_cs_books}家）`);
    }
    return parts.join(' ｜ ') || '该场暂无大小球/亚盘/比分盘口';
}
/** 点选列表某场后：用单场接口拉该场的大小球 / 亚盘 / 正确比分（3 credits） */
async function fetchMatchDetails(m, rec, row) {
    const extra = row && (row.__extra || (row.querySelector ? row.querySelector('.of-extra') : null));
    const meta = ODDS_API.LEAGUES[state.currentLeagueId];
    const eventId = rec && rec.live_event_id;
    if (!meta || !eventId) {
        if (extra) extra.textContent = '⚠️ 缺少赛事 ID（请重新点上方按钮抓取本联赛赔率）';
        return;
    }
    const key = await getOddsApiKey();
    if (!key) { if (extra) extra.textContent = '⚠️ 未配置 API key'; return; }
    // 5 分钟内同一场已拉过：直接复用，不重复消耗额度
    if (m.live_cs && m.live_detail_ts && Date.now() - m.live_detail_ts < ODDS_API.DETAIL_TTL) {
        if (extra) extra.textContent = formatDetailLine(m);
        if (state.homeTeam && state.awayTeam && m.home_team_id === state.homeTeam.id && m.away_team_id === state.awayTeam.id) syncMyOddsInputs(m);
        return;
    }
    if (extra) extra.textContent = '⏳ 正在拉取大小球 / 亚盘 / 比分（3 credits）...';
    try {
        const url = `${ODDS_API.BASE}/${meta.sport}/events/${encodeURIComponent(eventId)}/odds?apiKey=${encodeURIComponent(key)}&regions=eu&markets=${ODDS_API.DETAIL_MARKETS}&oddsFormat=decimal`;
        const resp = await fetch(url);
        if (resp.status === 401 || resp.status === 403) throw new Error(`API key 无效或已失效（HTTP ${resp.status}）`);
        if (resp.status === 429) throw new Error('本月免费额度已用完（HTTP 429）');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const ev = await resp.json();
        const remaining = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('x-requests-remaining') : null;
        const det = extractMatchDetails(ev || {});
        det.live_detail_ts = Date.now();
        Object.assign(m, det);
        if (rec) Object.assign(rec, det);
        // 若当前选中的正是这场，刷新「我所在机构赔率」里大小球 / 亚盘输入框的显示与盘口线文案
        if (state.homeTeam && state.awayTeam && m.home_team_id === state.homeTeam.id && m.away_team_id === state.awayTeam.id) syncMyOddsInputs(m);
        if (extra) extra.textContent = formatDetailLine(m);
        if (row && row.classList) row.classList.add('has-detail');
        const rest = (remaining != null && remaining !== '') ? ` · 本月剩余额度 ${remaining}` : '';
        setOddsStatus(`✅ 已拉取 ${teamShort(m.home_team_id)} vs ${teamShort(m.away_team_id)} 的大小球/亚盘/比分${rest}`, 'ok');
    } catch (e) {
        console.error(e);
        if (extra) extra.textContent = '❌ 拉取失败: ' + (e && e.message ? e.message : e);
    }
}
/** 点击抓赔率列表里的一场：自动填入下方主队/客队与主平客赔率并启用预测按钮 */
function pickTeamsFromList(m, rec, row) {
    const mk = (tid) => {
        const t = state.teamsById[tid];
        if (!t) return null;
        const c = cnName(t.n);
        return { id: tid, name: t.n, cnName: c || '', display: c ? `${c}（${t.n}）` : t.n };
    };
    const ht = mk(m.home_team_id), at = mk(m.away_team_id);
    if (!ht || !at) return;
    state.homeTeam = ht;
    state.awayTeam = at;
    const hi = document.getElementById('homeInput');
    const ai = document.getElementById('awayInput');
    if (hi) hi.value = ht.display || ht.name;
    if (ai) ai.value = at.display || at.name;
    // 同步填入该场的赔率（优先 Pinnacle，否则平均），与列表展示一致
    if (rec) {
        const usePin = rec.live_pin_h != null;
        const oh = usePin ? rec.live_pin_h : rec.live_avg_h;
        const od = usePin ? rec.live_pin_d : rec.live_avg_d;
        const oa = usePin ? rec.live_pin_a : rec.live_avg_a;
        if ([oh, od, oa].every(x => typeof x === 'number' && isFinite(x))) {
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v.toFixed(2); };
            setVal('oddsHome', oh); setVal('oddsDraw', od); setVal('oddsAway', oa);
        }
    }
    // 换比赛：清空上一场「我所在机构赔率」，并按本场已拉到的明细显示/隐藏大小球、亚盘输入框
    clearMyOdds();
    syncMyOddsInputs(m);
    const hs = document.getElementById('homeSuggestions');
    const as = document.getElementById('awaySuggestions');
    if (hs && hs.classList) hs.classList.remove('show');
    if (as && as.classList) as.classList.remove('show');
    updateBtn();
    const box = document.getElementById('oddsFetched');
    if (box && box.querySelectorAll) {
        for (const el of box.querySelectorAll('.odds-fetched-item')) {
            if (el.classList) el.classList.toggle('selected', el === row);
        }
    }
    const ia = document.getElementById('inputArea');
    if (ia && ia.scrollIntoView) ia.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    // 点选后立刻拉取该场的大小球 / 亚盘 / 正确比分（单场接口，3 credits）
    if (rec) fetchMatchDetails(m, rec, row);
}
/** 按钮：抓取当前联赛未开赛比赛的实时赔率（1 credit/次），写入当前页面内存（不存浏览器） */
async function fetchLiveOdds() {
    const leagueId = state.currentLeagueId;
    if (!leagueId) { setOddsStatus('请先选择联赛', 'err'); return; }
    const meta = ODDS_API.LEAGUES[leagueId];
    if (!meta) { setOddsStatus('该联赛不支持实时赔率抓取', 'err'); return; }
    if (!state.currentMatches || !state.currentMatches.length) { setOddsStatus('赛程尚未加载完成', 'err'); return; }

    const key = await getOddsApiKey();
    if (!key) { setOddsStatus('未配置 API key：请在 docs/data/odds_config.json 填写 api_key', 'err'); return; }

    const btn = document.getElementById('fetchOddsBtn');
    if (btn) btn.disabled = true;
    clearFetchedOdds();
    setOddsStatus('⏳ 正在抓取未开赛赔率...');
    try {
        const url = `${ODDS_API.BASE}/${meta.sport}/odds/?apiKey=${encodeURIComponent(key)}&regions=eu&markets=h2h&oddsFormat=decimal`;
        const resp = await fetch(url);
        if (resp.status === 401 || resp.status === 403) {
            throw new Error(`API key 无效或已失效（HTTP ${resp.status}），请检查 docs/data/odds_config.json`);
        }
        if (resp.status === 429) throw new Error('本月免费额度已用完（HTTP 429）');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const events = await resp.json();
        const remaining = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('x-requests-remaining') : null;

        const aliases = await ensureOddsAliases();
        const aliasMap = (aliases && aliases[meta.code]) || {};
        const ourNames = new Set();
        for (const m of state.currentMatches) { ourNames.add(m.home_team_name); ourNames.add(m.away_team_name); }
        const upcoming = state.currentMatches.filter(m => m.status !== 'FINISHED');

        const oddsById = {};
        const fetched = [];
        let matched = 0, skipped = 0;
        for (const ev of events || []) {
            const hc = resolveOddsTeam(aliasMap, ev.home_team || '', ourNames);
            const ac = resolveOddsTeam(aliasMap, ev.away_team || '', ourNames);
            if (!hc || !ac) { skipped++; continue; }
            const et = Date.parse(ev.commence_time);
            let best = null, bestDiff = Infinity;
            for (const m of upcoming) {
                if (m.home_team_name !== hc || m.away_team_name !== ac) continue;
                const mt = parseUtcMs(m.utc_date);
                const diff = (isFinite(et) && isFinite(mt)) ? Math.abs(et - mt) : 0;
                if (diff < bestDiff) { bestDiff = diff; best = m; }
            }
            if (!best || bestDiff > ODDS_API.MATCH_WINDOW) { skipped++; continue; }
            const rec = extractLiveOdds(ev);
            if (!rec) { skipped++; continue; }
            oddsById[best.id] = rec;
            fetched.push({ match: best, rec });
            matched++;
        }

        for (const m of upcoming) if (oddsById[m.id]) Object.assign(m, oddsById[m.id]);
        renderFetchedOdds(fetched, skipped);

        const parts = [`✅ 已更新 ${matched} 场未开赛赔率（${fmtShortTime(new Date().toISOString())}，仅当前页面）`];
        if (skipped) parts.push(`${skipped} 场未匹配`);
        if (remaining != null && remaining !== '') parts.push(`本月剩余额度 ${remaining}`);
        if (!matched) parts.push('没有可匹配的未开赛比赛（赛程可能已过期，请先更新数据）');
        setOddsStatus(parts.join(' · '), matched ? 'ok' : 'err');
    } catch (e) {
        console.error(e);
        setOddsStatus('❌ 抓取失败: ' + (e && e.message ? e.message : e), 'err');
    } finally {
        if (btn) btn.disabled = false;
    }
}

// ====== 工具 ======
function cnName(eng) { return (state.teamNames.en_to_cn || {})[eng] || null; }
function teamDisplay(id) {
    const t = state.teamsById[id];
    if (!t) return `Team ${id}`;
    const c = cnName(t.n);
    return c ? `${c}（${t.n}）` : t.n;
}
function teamShort(id) {
    const t = state.teamsById[id];
    if (!t) return `Team ${id}`;
    return cnName(t.n) || t.n;
}

function searchTeams(query, teamList) {
    if (!query || query.length < 1) return [];
    const q = query.toLowerCase().trim();
    const results = [];
    for (const t of teamList) {
        const en = t.name.toLowerCase();
        const cn = (t.cnName || '').toLowerCase();
        if (en === q || cn === q) { results.unshift(t); continue; }
        if (en.includes(q) || cn.includes(q)) { results.push(t); continue; }
        if (q.length >= 2) {
            if (en.replace(/[^a-z]/g, '').includes(q) || cn.replace(/\s/g, '').includes(q)) results.push(t);
        }
    }
    return results.slice(0, 8);
}

// ====== 联赛选择 ======
function fillLeagueSelect() {
    const sel = document.getElementById('leagueSelect');
    sel.innerHTML = '<option value="">-- 请选择联赛 --</option>';
    for (const l of state.leagues) {
        const opt = document.createElement('option');
        opt.value = l.id;
        opt.textContent = `${l.abbr || ''} - ${l.name}`;
        sel.appendChild(opt);
    }
}

async function onLeagueChange() {
    const leagueId = parseInt(document.getElementById('leagueSelect').value);
    document.getElementById('inputArea').style.display = 'none';
    document.getElementById('result').style.display = 'none';
    const toolbar = document.getElementById('oddsToolbar');
    if (toolbar) toolbar.style.display = 'none';
    clearFetchedOdds();
    state.homeTeam = state.awayTeam = null;
    document.getElementById('predictBtn').disabled = true;

    if (!leagueId) return;

    const league = state.leagues.find(l => l.id === leagueId);
    const info = document.getElementById('leagueInfo');
    info.style.display = 'block';
    info.textContent = `⏳ 加载数据...`;

    try {
        state.currentLeagueId = leagueId;
        state.currentMatches = await loadMatches(leagueId);

        const teamIds = new Set();
        for (const m of state.currentMatches) {
            teamIds.add(m.home_team_id);
            teamIds.add(m.away_team_id);
        }
        state.currentTeamList = [];
        for (const tid of teamIds) {
            const t = state.teamsById[tid];
            if (t) {
                const c = cnName(t.n);
                state.currentTeamList.push({ id: tid, name: t.n, cnName: c || '', display: c ? `${c}（${t.n}）` : t.n });
            }
        }
        state.currentTeamList.sort((a, b) => (a.cnName || a.name).localeCompare(b.cnName || b.name, 'zh'));

        info.textContent = `✅ ${league ? league.name : ''} — ${state.currentTeamList.length} 支球队，${state.currentMatches.length} 场比赛`;
        if (toolbar) toolbar.style.display = 'flex';
        const liveInJson = state.currentMatches.filter(m => m.status !== 'FINISHED' && m.live_avg_h != null);
        if (liveInJson.length) {
            const upd = liveInJson.map(m => m.live_updated).filter(Boolean).sort().pop();
            setOddsStatus(`赛程已含 ${liveInJson.length} 场实时赔率${upd ? '（更新于 ' + fmtShortTime(upd) + '）' : ''}；点按钮可按需刷新（仅当前页面）`);
        } else {
            setOddsStatus('未开赛赔率：点按钮按需抓取（仅当前页面；写入仓库 JSON 请运行 python tools/fetch_upcoming_odds.py）');
        }
        document.getElementById('inputArea').style.display = 'block';
        document.getElementById('homeInput').value = '';
        document.getElementById('awayInput').value = '';
        document.getElementById('homeSuggestions').classList.remove('show');
        document.getElementById('awaySuggestions').classList.remove('show');
    } catch (e) {
        info.textContent = '❌ 加载失败: ' + e.message;
    }
}

// ====== 球队搜索 ======
function setupTeamInput(inputId, sugId, onSelect) {
    const input = document.getElementById(inputId);
    const sug = document.getElementById(sugId);
    let idx = -1;

    input.addEventListener('input', () => {
        const q = input.value;
        if (q.length < 1) { sug.classList.remove('show'); onSelect(null); return; }
        const results = searchTeams(q, state.currentTeamList);
        sug.innerHTML = '';
        if (!results.length) { sug.classList.remove('show'); return; }
        idx = -1;
        for (const r of results) {
            const d = document.createElement('div');
            d.className = 'suggestion-item';
            d.innerHTML = `<span class="cn-name">${r.cnName || r.name}</span><span class="en-name">${r.cnName ? r.name : ''}</span>`;
            d.onclick = () => { input.value = r.display || r.name; sug.classList.remove('show'); onSelect(r); };
            sug.appendChild(d);
        }
        sug.classList.add('show');
    });

    input.addEventListener('keydown', (e) => {
        const items = sug.querySelectorAll('.suggestion-item');
        if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(idx + 1, items.length - 1); items.forEach((el, i) => el.classList.toggle('active', i === idx)); }
        if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(idx - 1, 0); items.forEach((el, i) => el.classList.toggle('active', i === idx)); }
        if (e.key === 'Enter' && idx >= 0 && items[idx]) { e.preventDefault(); items[idx].click(); }
    });
    input.addEventListener('blur', () => setTimeout(() => sug.classList.remove('show'), 200));
    input.addEventListener('focus', () => { if (sug.querySelector('.suggestion-item')) sug.classList.add('show'); });
}

function clearOddsInputs() {
    for (const id of ['oddsHome', 'oddsDraw', 'oddsAway']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
}
/** 我机构让球盘可选的让球数（主队视角，负=主队让球，正=主队受让） */
const MY_AH_LINES = [-3, -2, -1, 0, 1, 2, 3];
/** 清空「我所在机构赔率」输入框（换比赛 / 手动改队时避免残留上一场价格） */
function clearMyOdds() {
    for (const id of ['myOddsHome', 'myOddsDraw', 'myOddsAway', 'myAhHome', 'myAhAway', 'myAhDraw']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
}
function ahLineText(line) {
    if (Math.abs(line) < 1e-9) return '0（平手盘）';
    return line > 0 ? `+${line}（主队受让 ${line} 球）` : `${line}（主队让 ${-line} 球）`;
}
/** 当前「我机构让球数」下拉选中的值 */
function currentMyAhLine() {
    const sel = document.getElementById('myAhLine');
    const v = sel && typeof sel.value === 'string' ? parseFloat(sel.value) : NaN;
    return isFinite(v) ? v : 0;
}
/** 按当前选中的让球数刷新让球盘三个输入框的标签；体彩/竞彩让球胜平负是整数让球 + 三项互斥（没有走水），让球平始终显示 */
function updateMyAhLabels() {
    const line = currentMyAhLine();
    const a = document.getElementById('myAhHomeLabel');
    const b = document.getElementById('myAhAwayLabel');
    if (a) a.textContent = `我机构 · 让球盘 主${fmtHandicap(line)}`;
    if (b) b.textContent = `我机构 · 让球盘 客${fmtHandicap(-line)}`;
    const dl = document.getElementById('myAhDrawLabel');
    if (dl) dl.textContent = `我机构 · 让球平（${ahDrawEventText(line)}）`;
    const dg = document.getElementById('myAhDrawGroup');
    if (dg) dg.style.display = '';
    const g = document.getElementById('myAhGroup');
    if (g) g.style.gridTemplateColumns = '1fr 1fr 1fr';
}
/** 切换让球数：清空让球盘两个赔率（避免拿上一条线的赔率来算），并刷新标签 */
function onMyAhLineChange() {
    for (const id of ['myAhHome', 'myAhAway', 'myAhDraw']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
    updateMyAhLabels();
}
/** 按已拉取的明细重建「我机构让球数」选项：体彩/竞彩让球胜平负只有整数让球（+3~-3），默认选离拉取盘口线最近的整数；我机构无大小球盘 */
function syncMyOddsInputs(m) {
    const sel = document.getElementById('myAhLine');
    const pulled = m && m.live_ah_line != null ? m.live_ah_line : null;
    const lines = MY_AH_LINES.slice().sort((a, b) => b - a);   // +3、+2、+1、0、-1、-2、-3
    if (sel) {
        sel.innerHTML = '';
        for (const l of lines) {
            const opt = document.createElement('option');
            opt.value = String(l);
            opt.textContent = ahLineText(l);
            sel.appendChild(opt);
        }
        let def = 0;
        if (pulled != null) {
            def = Math.round(pulled);
            if (def > 3) def = 3;
            if (def < -3) def = -3;
        }
        sel.value = String(def);
    }
    updateMyAhLabels();
}
/** 读取「我所在机构赔率」：每组要么全填（>1），要么全空 */
function readMyOdds() {
    const num = (id) => {
        const el = document.getElementById(id);
        const v = el && typeof el.value === 'string' ? el.value.trim() : '';
        return v === '' ? null : parseFloat(v);
    };
    const group = (ids, name) => {
        const vals = ids.map(num);
        const filled = vals.filter(v => v != null).length;
        if (filled === 0) return { vals: null };
        if (filled < vals.length || vals.some(x => !(x > 1))) return { error: `${name}赔率要么都填（>1），要么都留空` };
        return { vals };
    };
    const g12 = group(['myOddsHome', 'myOddsDraw', 'myOddsAway'], '我机构胜平负');
    if (g12.error) return { error: g12.error };
    // 让球盘（体彩/竞彩让球胜平负：整数让球 + 让球胜/平/负三项互斥，没有走水退款）：主/客两项要么都填要么都留空；让球平为选填
    const ahLine = currentMyAhLine();
    const ahHome = num('myAhHome'), ahAway = num('myAhAway');
    const ahDrawVal = num('myAhDraw');
    const ahFilled = [ahHome, ahAway].filter(v => v != null).length;
    let ah = null;
    if (ahFilled > 0 || ahDrawVal != null) {
        if (ahFilled < 2 || !(ahHome > 1) || !(ahAway > 1)) return { error: '我机构让球盘赔率要么都填（>1），要么都留空' };
        if (ahDrawVal != null && !(ahDrawVal > 1)) return { error: '我机构让球平赔率要大于 1（不填可留空）' };
        ah = { line: ahLine, home: ahHome, away: ahAway, draw: ahDrawVal };
    }
    return {
        home: g12.vals ? g12.vals[0] : null,
        draw: g12.vals ? g12.vals[1] : null,
        away: g12.vals ? g12.vals[2] : null,
        ahLine: ah ? ah.line : null,
        ahHome: ah ? ah.home : null,
        ahAway: ah ? ah.away : null,
        ahDraw: ah ? ah.draw : null,
    };
}
function initInputs() {
    // 手动改球队时清掉旧赔率（市场赔率 + 我机构赔率），避免残留上一场点击带进来的赔率
    setupTeamInput('homeInput', 'homeSuggestions', (t) => {
        if (t !== state.homeTeam) { clearOddsInputs(); clearMyOdds(); syncMyOddsInputs(null); }
        state.homeTeam = t; updateBtn();
    });
    setupTeamInput('awayInput', 'awaySuggestions', (t) => {
        if (t !== state.awayTeam) { clearOddsInputs(); clearMyOdds(); syncMyOddsInputs(null); }
        state.awayTeam = t; updateBtn();
    });
}
function updateBtn() {
    document.getElementById('predictBtn').disabled = !(state.homeTeam && state.awayTeam && state.homeTeam.id !== state.awayTeam.id);
}

// ====== 预测 ======
async function doPredict() {
    if (!state.homeTeam || !state.awayTeam) return;
    if (state.homeTeam.id === state.awayTeam.id) { showError('主队和客队不能相同'); return; }

    // 赔率改为可选：三项都填 → 作为市场概率（若赛程记录里没有更优赔率）；都留空 → 模型兜底
    const rawOdds = ['oddsHome', 'oddsDraw', 'oddsAway'].map(id => {
        const el = document.getElementById(id);
        return el && typeof el.value === 'string' ? el.value.trim() : '';
    });
    const filled = rawOdds.filter(v => v !== '').length;
    let userOdds = null;
    if (filled > 0) {
        const o = rawOdds.map(v => parseFloat(v));
        if (filled < 3 || o.some(x => !(x > 1))) { showError('赔率三项要么都填（>1），要么都留空'); return; }
        userOdds = { home: o[0], draw: o[1], away: o[2] };
    }

    // 我所在机构的赔率（可选）：不填则默认用拉取的赔率；填了用来算期望回报 / 下注建议
    const myOdds = readMyOdds();
    if (myOdds.error) { showError(myOdds.error); return; }
    // 没抓到市场赔率也没填上面三格、只填了我机构胜平负 → 用我机构赔率作为市场概率来源
    if (!userOdds && myOdds.home != null) userOdds = { home: myOdds.home, draw: myOdds.draw, away: myOdds.away };

    showLoading('🔮 计算预测中...');
    await new Promise(r => setTimeout(r, 50));

    try {
        const ht = state.teamsById[state.homeTeam.id];
        const at = state.teamsById[state.awayTeam.id];
        // 赛程中未开赛的同对阵（若记录里已带赔率：Pinnacle 收盘 → 平均收盘 → 开盘 依次优先）
        const fixture = findFixture(state.currentMatches, state.homeTeam.id, state.awayTeam.id);

        const ps = new PredictionService({
            leagueParams: state.leagueParams,
            defaultEloHomeAdv: 100, defaultRho: -0.2, defaultPoissonWeight: 0.5,
            defaultFallbackWeight: 0.25, defaultTemperature: 1.0,
        });
        const r = ps.predict({
            homeTeamId: state.homeTeam.id, awayTeamId: state.awayTeam.id,
            homeElo: ht && ht.elo != null ? ht.elo : 1500,
            awayElo: at && at.elo != null ? at.elo : 1500,
            leagueId: state.currentLeagueId, matches: state.currentMatches,
            match: fixture, userOdds,
        });

        const homeRecent = getRecent(state.currentMatches, state.homeTeam.id, 5);
        const awayRecent = getRecent(state.currentMatches, state.awayTeam.id, 5);
        const h2h = getH2H(state.currentMatches, state.homeTeam.id, state.awayTeam.id, 5);

        hideLoading();
        const hasLiveDetail = fixture && (fixture.live_cs || fixture.live_ou_line != null || fixture.live_ah_line != null);
        // 旧「赔率分析」卡里的「你的赔率」：优先用我机构赔率，否则用上面市场/手动赔率
        const my12 = myOdds.home != null ? { home: myOdds.home, draw: myOdds.draw, away: myOdds.away } : null;
        renderResult({
            ...r,
            hName: teamDisplay(state.homeTeam.id), aName: teamDisplay(state.awayTeam.id),
            hShort: teamShort(state.homeTeam.id), aShort: teamShort(state.awayTeam.id),
            homeRecent, awayRecent, h2h, odds: my12 || userOdds,
            myOdds,
            avg: Math.round((r.baseline.homeGoals + r.baseline.awayGoals) * 100) / 100,
            liveDetail: hasLiveDetail ? fixture : null,
        });
    } catch (e) { hideLoading(); showError('预测失败: ' + e.message); console.error(e); }
}

/** 找到两队在赛程中尚未开赛的同对阵（最早一场）；没有则返回 null */
function findFixture(matches, homeId, awayId) {
    const list = matches
        .filter(m => m.home_team_id === homeId && m.away_team_id === awayId && m.status !== 'FINISHED')
        .sort((a, b) => (a.utc_date < b.utc_date ? -1 : a.utc_date > b.utc_date ? 1 : (a.id || 0) - (b.id || 0)));
    return list[0] || null;
}

function getRecent(matches, teamId, limit) {
    const tm = matches.filter(m => (m.home_team_id === teamId || m.away_team_id === teamId) && m.status === 'FINISHED' && m.score_home != null);
    tm.sort((a, b) => a.utc_date < b.utc_date ? 1 : -1);
    return tm.slice(0, limit).map(m => {
        const h = m.home_team_id === teamId;
        const gf = h ? m.score_home : m.score_away;
        const ga = h ? m.score_away : m.score_home;
        return { date: m.utc_date ? m.utc_date.slice(5, 10) : '', opponent: h ? teamShort(m.away_team_id) : teamShort(m.home_team_id), isHome: h, gf, ga, score: `${gf}-${ga}`, result: gf > ga ? 'W' : gf < ga ? 'L' : 'D' };
    });
}
function getH2H(matches, a, b, limit) {
    const h2h = matches.filter(m => ((m.home_team_id === a && m.away_team_id === b) || (m.home_team_id === b && m.away_team_id === a)) && m.status === 'FINISHED' && m.score_home != null);
    h2h.sort((x, y) => x.utc_date < y.utc_date ? 1 : -1);
    return h2h.slice(0, limit).map(m => ({ homeName: teamShort(m.home_team_id), awayName: teamShort(m.away_team_id), homeScore: m.score_home, awayScore: m.score_away }));
}

// ====== 结果渲染 ======
function poissonPmfLocal(k, lambda) {
    let p = Math.exp(-lambda);
    for (let i = 1; i <= k; i++) p = p * lambda / i;
    return p;
}
/** 结果卡里的「实时盘口补充」：大小球 / 亚盘 / 正确比分（来自点选比赛后的单场接口拉取） */
function renderLiveDetailCard(r) {
    const d = r.liveDetail;
    const fit = r.poissonResult && r.poissonResult.xgFit;
    const fitOf = (kind) => (fit && fit.constraints ? fit.constraints.find(c => c.kind === kind) : null);
    const usedTxt = fit && fit.method && fit.method !== '1x2'
        ? `<span class="ld-src">${xgFitLabel(fit)} · 已计入预测</span>` : '';
    const upd = d.live_detail_updated ? String(d.live_detail_updated).slice(5, 16).replace('T', ' ') + ' UTC' : '';
    let html = `<div class="card live-detail-card"><div class="card-title">📡 实时盘口补充（大小球 / 亚盘 / 正确比分）${usedTxt}</div>`;
    if (upd) html += `<div class="ld-upd">单场接口拉取 · 更新于 ${upd}</div>`;

    // 大小球
    if (d.live_ou_line != null) {
        const o = d.live_ou_over, u = d.live_ou_under, line = d.live_ou_line;
        const io = 1 / o, iu = 1 / u;
        const pOver = io / (io + iu), pUnder = iu / (io + iu);
        const lam = (r.poissonResult && r.poissonResult.homeXg != null && r.poissonResult.awayXg != null)
            ? r.poissonResult.homeXg + r.poissonResult.awayXg : null;
        // 只有 x.5 整数半线才没有走盘，才和模型概率直接对比
        const isHalfLine = Math.abs((Math.abs(line) % 1) - 0.5) < 1e-9;
        const fou = fitOf('ou');
        let cmp = '';
        if (fou) {
            cmp = `<div class="ld-note used">✅ 已参与 λ 联合反解：拟合后大 ${line} ${(fou.fitted * 100).toFixed(1)}% vs 市场 ${(fou.target * 100).toFixed(1)}%</div>`;
        } else if (lam != null && isHalfLine && line > 0) {
            const k = Math.floor(line);   // 大 line = 总进球 >= k+1 = 1 - P(<= k)
            let pLe = 0;
            for (let i = 0; i <= k; i++) pLe += poissonPmfLocal(i, lam);
            const modelOver = 1 - pLe;
            cmp = `<div class="ld-note">按最终 λ总=${lam.toFixed(2)} 推算：模型大 ${line} ${(modelOver * 100).toFixed(1)}% vs 市场 ${(pOver * 100).toFixed(1)}%</div>`;
        }
        html += `<div class="ld-block">
            <div class="ld-title">⚽ 大小球 ${line} <span class="ld-src">${d.live_ou_books}家${d.live_ou_src === 'pinnacle' ? ' · Pinnacle' : ' · 平均'}</span></div>
            <div class="ld-grid">
                <div class="ld-cell"><div class="ld-label">大 ${line}</div><div class="ld-odds">${o.toFixed(2)}</div><div class="ld-prob">去水隐含 ${(pOver * 100).toFixed(1)}%</div></div>
                <div class="ld-cell"><div class="ld-label">小 ${line}</div><div class="ld-odds">${u.toFixed(2)}</div><div class="ld-prob">去水隐含 ${(pUnder * 100).toFixed(1)}%</div></div>
            </div>${cmp}
        </div>`;
    }

    // 亚盘（让球）
    if (d.live_ah_line != null) {
        const h = d.live_ah_home, a = d.live_ah_away;
        const ih = 1 / h, ia = 1 / a;
        const pH = ih / (ih + ia), pA = ia / (ih + ia);
        const lineTxt = fmtHandicap(d.live_ah_line);
        const quarter = Math.abs((Math.abs(d.live_ah_line) % 0.5) - 0.25) < 1e-9;
        const fah = fitOf('ah');
        html += `<div class="ld-block">
            <div class="ld-title">📐 亚盘 主 ${lineTxt} <span class="ld-src">${d.live_ah_books}家${d.live_ah_src === 'pinnacle' ? ' · Pinnacle' : ' · 平均'}</span></div>
            <div class="ld-grid">
                <div class="ld-cell"><div class="ld-label">主 ${lineTxt}</div><div class="ld-odds">${h.toFixed(2)}</div><div class="ld-prob">去水隐含 ${(pH * 100).toFixed(1)}%</div></div>
                <div class="ld-cell"><div class="ld-label">客 ${fmtHandicap(-d.live_ah_line)}</div><div class="ld-odds">${a.toFixed(2)}</div><div class="ld-prob">去水隐含 ${(pA * 100).toFixed(1)}%</div></div>
            </div>
            ${fah ? `<div class="ld-note used">✅ 已参与 λ 联合反解：拟合后主 ${lineTxt} 赢盘 ${(fah.fitted * 100).toFixed(1)}% vs 市场 ${(fah.target * 100).toFixed(1)}%</div>` : ''}
            ${quarter ? '<div class="ld-note">四分之一盘（可能赢半/输半），隐含概率为近似值</div>' : ''}
            ${d.live_ah_line === 0 ? '<div class="ld-note">平手盘（0）：打平退款</div>' : ''}
        </div>`;
    }

    // 正确比分
    if (d.live_cs && d.live_cs.length) {
        const modelMap = {};
        for (const s of (r.poissonResult && r.poissonResult.scoreProbabilities) || []) modelMap[`${s.home}:${s.away}`] = s.probability;
        html += `<div class="ld-block">
            <div class="ld-title">🎯 正确比分 <span class="ld-src">${d.live_cs_books}家去水平均 · 前 ${Math.min(8, d.live_cs.length)} 个 · 仅对比，不参与 λ 反解</span></div>
            <div class="cs-grid">`;
        for (const s of d.live_cs.slice(0, 8)) {
            const key = `${s.h}:${s.a}`;
            const mp = modelMap[key];
            html += `<div class="cs-cell">
                <div class="cs-score">${s.h}:${s.a}</div>
                <div class="cs-market">市场 ${(s.p * 100).toFixed(1)}%${s.odds ? ` <span class="cs-odds">@${s.odds.toFixed(2)}</span>` : ''}</div>
                ${mp != null ? `<div class="cs-model">模型 ${(mp * 100).toFixed(1)}%</div>` : ''}
            </div>`;
        }
        html += `</div>`;
        if (r.poissonResult && r.poissonResult.predictedHomeScore != null) {
            const topScore = `${r.poissonResult.predictedHomeScore}:${r.poissonResult.predictedAwayScore}`;
            const hit = d.live_cs.find(s => `${s.h}:${s.a}` === topScore);
            if (hit) html += `<div class="ld-note">模型首选比分 ${topScore}：市场概率 ${(hit.p * 100).toFixed(1)}%（约 1/${(1 / hit.p).toFixed(1)}）</div>`;
            else html += `<div class="ld-note">模型首选比分 ${topScore} 不在市场前 ${d.live_cs.length} 个比分中</div>`;
        }
        html += `</div>`;
    }
    html += `</div>`;
    return html;
}
/** 不看赔率、按历史数据综合评（两队近期成绩 + 过往交锋 + 独立模型概率）
 *  —— 没有赔率时这是主判断；有赔率但全部低于门槛时，作为「最终建议」的第二层结论。
 *  综合概率 = 独立模型（Elo + 泊松，基于赛季全部比赛）为基准，用近 5 场场均积分 + 交锋胜负率做小幅修正（最多约 ±7 个百分点）。 */
function assessHistory(r) {
    const hName = r.hShort || '主队', aName = r.aShort || '客队';
    const mr = (r.modelResult && r.modelResult.homeWinProb != null)
        ? r.modelResult
        : { homeWinProb: r.homeWinProb, drawProb: r.drawProb, awayWinProb: r.awayWinProb };
    const mt = (mr.homeWinProb + mr.drawProb + mr.awayWinProb) || 1;
    const mH = mr.homeWinProb / mt, mD = mr.drawProb / mt, mA = mr.awayWinProb / mt;

    const formOf = (list) => {
        let w = 0, d = 0, l = 0, gf = 0, ga = 0;
        for (const m of list || []) {
            if (m.gf == null || m.ga == null) continue;
            gf += m.gf; ga += m.ga;
            if (m.result === 'W') w++; else if (m.result === 'L') l++; else d++;
        }
        const n = w + d + l;
        return { n, w, d, l, gf, ga, pts: 3 * w + d, ppg: n ? (3 * w + d) / n : 0 };
    };
    const hf = formOf(r.homeRecent), af = formOf(r.awayRecent);
    const hasForm = hf.n > 0 && af.n > 0;

    const h2h = { n: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, last: '' };
    for (const m of r.h2h || []) {
        if (m.homeScore == null || m.awayScore == null) continue;
        let isHome;
        if (m.homeName === hName) isHome = true;
        else if (m.awayName === hName) isHome = false;
        else if (m.awayName === aName) isHome = true;
        else if (m.homeName === aName) isHome = false;
        else continue;
        const gf = isHome ? m.homeScore : m.awayScore;
        const ga = isHome ? m.awayScore : m.homeScore;
        h2h.n++; h2h.gf += gf; h2h.ga += ga;
        if (gf > ga) h2h.w++; else if (gf < ga) h2h.l++; else h2h.d++;
        if (!h2h.last) h2h.last = `${m.homeName} ${m.homeScore}-${m.awayScore} ${m.awayName}`;
    }
    const hasH2h = h2h.n > 0;

    const formDiff = hasForm ? hf.ppg - af.ppg : 0;           // -3 ~ +3
    const h2hRate = hasH2h ? (h2h.w - h2h.l) / h2h.n : 0;     // -1 ~ +1
    const shift = 0.012 * formDiff + 0.03 * h2hRate;
    let pH = Math.max(0.02, mH + shift);
    let pA = Math.max(0.02, mA - shift);
    let pD = Math.max(0.02, 1 - pH - pA);
    const pt = pH + pD + pA; pH /= pt; pD /= pt; pA /= pt;

    const nameOf = (o) => o === 'HOME' ? `${hName}（主队）取胜` : o === 'AWAY' ? `${aName}（客队）取胜` : '双方打平';
    const betOf = (o) => o === 'HOME' ? '主胜' : o === 'AWAY' ? '客胜' : '平局';
    const modelLean = (mH >= mD && mH >= mA) ? 'HOME' : (mA >= mD && mA >= mH) ? 'AWAY' : 'DRAW';
    const lean = (pH >= pD && pH >= pA) ? 'HOME' : (pA >= pD && pA >= pH) ? 'AWAY' : 'DRAW';
    const probOfLean = lean === 'HOME' ? pH : lean === 'AWAY' ? pA : pD;
    const mScore = (mr.predictedHomeScore != null ? mr.predictedHomeScore : r.predictedHomeScore);
    const mScoreA = (mr.predictedAwayScore != null ? mr.predictedAwayScore : r.predictedAwayScore);

    const pc = (x) => `${(x * 100).toFixed(1)}%`;
    const lines = [];
    if (hasForm) {
        lines.push(`<strong>近期成绩</strong>：${hName} 近 ${hf.n} 场 ${hf.w}胜${hf.d}平${hf.l}负（进 ${hf.gf} 失 ${hf.ga}，场均 ${hf.ppg.toFixed(1)} 分）；${aName} 近 ${af.n} 场 ${af.w}胜${af.d}平${af.l}负（进 ${af.gf} 失 ${af.ga}，场均 ${af.ppg.toFixed(1)} 分）`);
    }
    if (hasH2h) {
        lines.push(`<strong>过往交锋</strong>：近 ${h2h.n} 次 ${hName} ${h2h.w}胜${h2h.d}平${h2h.l}负（进 ${h2h.gf} 失 ${h2h.ga}）${h2h.last ? `，最近一次 ${h2h.last}` : ''}`);
    }
    lines.push(`<strong>历史模型</strong>（不看赔率，用赛季全部比赛算）：主胜 ${pc(mH)} / 平局 ${pc(mD)} / 客胜 ${pc(mA)}，最可能比分 ${mScore}:${mScoreA}`);

    // 一句话说明综合倾向的来由
    const notes = [];
    notes.push(`模型本身偏 ${nameOf(modelLean)}（${pc(Math.max(mH, mD, mA))}）`);
    if (hasForm) {
        if (Math.abs(formDiff) < 0.25) notes.push('两队近期状态接近');
        else notes.push(`${formDiff > 0 ? hName : aName} 近期状态更好（场均 ${Math.max(hf.ppg, af.ppg).toFixed(1)} 分 vs ${Math.min(hf.ppg, af.ppg).toFixed(1)} 分）`);
    }
    if (hasH2h) {
        if (h2h.w > h2h.l) notes.push(`${hName} 交锋占优（${h2h.w}胜${h2h.d}平${h2h.l}负）`);
        else if (h2h.l > h2h.w) notes.push(`${aName} 交锋占优（${hName} ${h2h.w}胜${h2h.d}平${h2h.l}负）`);
        else notes.push('交锋记录基本打平');
    }
    if (!hasForm && !hasH2h) notes.length = 0;  // 没有近况/交锋数据时只说模型
    const note = notes.length
        ? (hasForm || hasH2h
            ? `${notes.join('；')}${lean !== modelLean ? `；近况/交锋修正后综合转向 ${nameOf(lean)}` : ''}`
            : '没有近期成绩和交锋数据，直接用历史模型概率')
        : '';

    const briefParts = [];
    if (hasForm) briefParts.push(`近 ${hf.n} 场 ${hName} ${hf.w}胜${hf.d}平${hf.l}负、${aName} ${af.w}胜${af.d}平${af.l}负`);
    if (hasH2h) briefParts.push(`近 ${h2h.n} 次交锋 ${hName} ${h2h.w}胜${h2h.d}平${h2h.l}负`);

    return {
        hf, af, h2h, hasForm, hasH2h, model: { pH: mH, pD: mD, pA: mA, score: `${mScore}:${mScoreA}`, lean: modelLean },
        pH, pD, pA, lean, leanName: betOf(lean), teamTxt: nameOf(lean), probOfLean,
        lines, note, brief: briefParts.join('；'),
    };
}
/** 「不看赔率 · 历史数据综合评」区块；rec 传入时会顺带对上①按赔率算的候选 */
function renderHistoryVerdict(r, rec, compact) {
    const h = assessHistory(r);
    if (!h) return '';
    const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
    const pc = (x) => `${(x * 100).toFixed(1)}%`;
    if (compact) {
        return `<div class="mb-history mini">📊 不看赔率、按历史数据综合评：更看好 <strong>${h.teamTxt}</strong>（综合概率 ${pc(h.probOfLean)}：主胜 ${pc(h.pH)} / 平局 ${pc(h.pD)} / 客胜 ${pc(h.pA)}）。</div>`;
    }
    let html = `<div class="mb-history">`;
    html += `<div class="mb-h-title">📊 ② 不看赔率 · 按历史数据综合评（两队近期成绩 + 过往交锋 + 模型）</div>`;
    html += `<div class="mb-h-lean">综合倾向：更看好 <strong>${h.teamTxt}</strong>　综合概率 ${pc(h.probOfLean)}（主胜 ${pc(h.pH)} / 平局 ${pc(h.pD)} / 客胜 ${pc(h.pA)}）${h.note ? `<div class="mb-h-note">依据：${h.note}。</div>` : ''}</div>`;
    html += `<div class="mb-h-why">${h.lines.map(t => `<div>· ${t}</div>`).join('')}<div>· 综合概率 = 历史模型概率为基础，用近 5 场场均积分和交锋胜负率做小幅修正（最多约 ±7 个百分点）。</div></div>`;
    if (rec) {
        const best = rec.finalPick;
        const tailOf = (c) => {
            if (!best) return '';
            if (c === best) return '，就是①里相对最不亏的一注';
            return `，比①里相对最不亏的「${best.market} · ${best.bet} @ ${best.odds.toFixed(2)}」（期望 ${pct(best.ev)}）期望更低`;
        };
        const c12 = rec.cands.find(x => x.market === '胜平负' && x.bet === h.leanName);
        if (c12) {
            const who = c12.source === 'my' ? '你机构' : '拉取';
            html += `<div class="mb-h-link">对到${who}的 <strong>${c12.bet} @ ${c12.odds.toFixed(2)}</strong>：期望回报 ${pct(c12.ev)}${tailOf(c12)}。历史综合评只说明「哪边更可能赢」，不改变赔率贵不贵——按历史评下注同样是小注、别加注。</div>`;
        } else {
            // 胜平负没填/未开售 → 把历史倾向对到让球盘：主队方向 → 主让球胜；客队方向 → 客让球胜；平 → 让球平
            const ahs = rec.cands.filter(x => x.market === '让球盘' && x.line != null);
            const side = h.lean === 'HOME' ? 'home' : h.lean === 'AWAY' ? 'away' : 'draw';
            const alt = side === 'home' ? ahs.find(x => x.bet.startsWith('主 '))
                : side === 'away' ? ahs.find(x => x.bet.startsWith('客 '))
                : ahs.find(x => x.bet.startsWith('让球平'));
            const why12 = rec.my12Missing ? '这场胜平负没填你机构赔率（按未开售/不下注处理）' : '这场没有可下注的胜平负';
            if (alt) {
                html += `<div class="mb-h-link">${why12} → 历史倾向对到你机构可下注的让球盘：<strong>${alt.bet} @ ${alt.odds.toFixed(2)}</strong>（${ahBetCondition(alt.line, side)}；模型概率 ${pc(alt.prob)}，期望回报 ${pct(alt.ev)}）${tailOf(alt)}。注意：${ahBetCompareText(alt.line, side)}——历史评只看好方向，不代表这个让球数划算。</div>`;
            } else {
                const dirTxt = side === 'draw' ? '让球平' : side === 'home' ? '主队方向（主让球胜）' : '客队方向（客让球胜）';
                html += `<div class="mb-h-link">${why12}，${dirTxt}也没填你机构赔率，历史倾向暂时对不到你机构可下注的选项。</div>`;
            }
        }
    }
    html += `</div>`;
    return html;
}
/** 结合「拉取的市场概率 + 我所在机构的赔率」：逐项算期望回报，给出下注建议 */
function computeMyBookReco(r) {
    const my = r.myOdds || {};
    const src = r.predictionSource || { type: 'model' };
    const total = (r.homeWinProb + r.drawProb + r.awayWinProb) || 1;
    const hp = r.homeWinProb / total, dp = r.drawProb / total, ap = r.awayWinProb / total;
    const cands = [];
    const add = (market, bet, prob, odds, source) => {
        if (!(odds > 1) || !(prob > 0)) return;
        cands.push({ market, bet, prob, odds, fair: 1 / prob, ev: prob * odds - 1, source });
    };

    // 我机构填了哪些玩法：填了哪个就只算哪个
    const hasMy12 = my.home != null;
    const hasMyAh = my.ahHome != null && my.ahAway != null;
    const anyMy = hasMy12 || hasMyAh;
    // 胜平负：填了我机构赔率就用它；一个机构赔率都没填时才拿拉取赔率做「参照」（自己跟自己比）；
    // 填了别的玩法却没填胜平负 → 视为这场胜平负未开售/不下注，不列入候选（不拿拉取赔率顶替你机构可下注的选项）
    if (hasMy12) {
        const names = ['主胜', '平局', '客胜'];
        const ps = [hp, dp, ap];
        const odds12 = [my.home, my.draw, my.away];
        for (let i = 0; i < 3; i++) add('胜平负', names[i], ps[i], odds12[i], 'my');
    } else if (!anyMy && src.type === 'market' && src.odds) {
        const names12 = ['主胜', '平局', '客胜'];
        const ps12 = [hp, dp, ap];
        for (let i = 0; i < 3; i++) add('胜平负', names12[i], ps12[i], src.odds[i], 'market');
    }

    // 注：我所在机构只有胜平负和让球盘，没有大小球盘 → 下注建议只列这两类（拉取的大小球仍参与 λ 反解）
    // 让球盘：可选让球数（+3~-3）。选的就是拉取盘口线 → 用市场去水概率；换了线 → 用拟合好的 λ 比分分布推算该线赢盘概率
    // 有走盘（整数盘）时：EV = pH*(odds-1) - pA，公平赔率 = 1 + pA/pH；走盘概率单列
    const d = r.liveDetail;
    const pulledLine = d && d.live_ah_line != null ? d.live_ah_line : null;
    const ahLine = my.ahLine != null ? my.ahLine : pulledLine;
    const lineTxt = ahLine != null ? fmtHandicap(ahLine) : '';
    let ahDrawHint = null;   // 体彩让球平没填赔率时，给一句概率/门槛提示
    // 填了让球盘就只算你填的让球盘（体彩三项互斥）；只填了胜平负没填让球盘 → 让球盘视为未开售不列入；
    // 一个机构赔率都没填 → 让球盘显示拉取市场亚盘（两项、走盘退款）作参照
    if (ahLine != null && (hasMyAh || (!anyMy && pulledLine != null))) {
        const sameLine = pulledLine != null && Math.abs(ahLine - pulledLine) < 1e-9;
        if (hasMyAh) {
            // 你所在机构（体彩/竞彩）让球胜平负 = 整数让球 + 让球胜 / 让球平 / 让球负 三项互斥，没有走水退款：
            // 例如主队 +1 时，让球胜 = 主队赢或平，让球平 = 主队正好输 1 球，让球负 = 主队输 2 球及以上。
            // 让球平（主队净胜球正好等于让球数）概率取自拟合的比分分布；选中拉取的那条整数线时，主/客按市场两项去水比例分摊剩余概率
            let pW, pD, pL;
            if (Math.abs(ahLine) < 1e-9) {
                pW = hp; pD = dp; pL = ap;   // 平手盘：让球平就是平局
            } else {
                const pr = r.poissonResult || {};
                const rho = (r.leagueParams && r.leagueParams.dixonColesRho != null) ? r.leagueParams.dixonColesRho : -0.2;
                const res = ahProbsFromXg(pr.homeXg, pr.awayXg, rho, ahLine);   // pH + pA + pPush = 1（整数线）
                if (sameLine) {
                    const ih = 1 / d.live_ah_home, ia = 1 / d.live_ah_away;
                    const condH = ih / (ih + ia), condA = ia / (ih + ia);
                    pD = res.pPush;
                    pW = condH * (1 - pD);
                    pL = condA * (1 - pD);
                } else {
                    pW = res.pH; pD = res.pPush; pL = res.pA;
                }
            }
            const oW = my.ahHome, oL = my.ahAway;
            if (oW > 1 && pW > 0) cands.push({ market: '让球盘', bet: `主 ${lineTxt}`, prob: pW, push: 0, odds: oW, fair: 1 / pW, ev: pW * oW - 1, source: 'my', line: ahLine, modelProbs: true, threeWay: true });
            if (my.ahDraw != null && pD > 0) cands.push({ market: '让球盘', bet: `让球平（${ahDrawEventText(ahLine)}）`, prob: pD, push: 0, odds: my.ahDraw, fair: 1 / pD, ev: pD * my.ahDraw - 1, source: 'my', line: ahLine, modelProbs: true, threeWay: true });
            if (oL > 1 && pL > 0) cands.push({ market: '让球盘', bet: `客 ${fmtHandicap(-ahLine)}`, prob: pL, push: 0, odds: oL, fair: 1 / pL, ev: pL * oL - 1, source: 'my', line: ahLine, modelProbs: true, threeWay: true });
            if (my.ahDraw == null && pD > 0) ahDrawHint = { text: ahDrawEventText(ahLine), prob: pD, fair: 1 / pD, line: ahLine };
        } else {
            // 没填你机构的让球盘赔率 → 这里只作参照：拉取市场的亚盘（两项、走盘退款）
            let pH, pA, pPush = 0;
            if (sameLine) {
                const ih = 1 / d.live_ah_home, ia = 1 / d.live_ah_away;
                pH = ih / (ih + ia); pA = ia / (ih + ia);
            } else {
                const pr = r.poissonResult || {};
                const rho = (r.leagueParams && r.leagueParams.dixonColesRho != null) ? r.leagueParams.dixonColesRho : -0.2;
                const res = ahProbsFromXg(pr.homeXg, pr.awayXg, rho, ahLine);
                pH = res.pH; pA = res.pA; pPush = res.pPush;
            }
            const oH = sameLine ? d.live_ah_home : null;
            const oA = sameLine ? d.live_ah_away : null;
            if (oH > 1 && pH > 0) cands.push({ market: '让球盘', bet: `主 ${lineTxt}`, prob: pH, push: pPush, odds: oH, fair: 1 + pA / pH, ev: pH * (oH - 1) - pA, source: 'market', line: ahLine, modelProbs: !sameLine });
            if (oA > 1 && pA > 0) cands.push({ market: '让球盘', bet: `客 ${fmtHandicap(-ahLine)}`, prob: pA, push: pPush, odds: oA, fair: 1 + pH / pA, ev: pA * (oA - 1) - pH, source: 'market', line: ahLine, modelProbs: !sameLine });
        }
    }


    if (!cands.length) return null;
    const sorted = cands.slice().sort((x, y) => y.ev - x.ev);
    const positives = sorted.filter(c => c.ev > 0);
    const hasMyOdds = anyMy;
    // 最终下注建议：有正期望就选期望最高的；全负时也给一注——所有选项里相对最不亏的（优先用你填的机构赔率那一项）
    const mine = sorted.filter(c => c.source === 'my');
    const finalPick = positives.length ? positives[0] : (mine.length ? mine[0] : sorted[0]);
    return {
        cands: sorted, positives, best: sorted[0], hasMyOdds, finalPick, ahDrawHint,
        my12Missing: hasMyAh && !hasMy12,   // 只填了让球盘 → 胜平负按未开售/不下注处理
        ahMissing: hasMy12 && !hasMyAh,     // 只填了胜平负 → 让球盘按未开售/不下注处理
    };
}
/** 大白话总结里的下注建议一句话 */
function myBookSummaryText(r) {
    const rec = computeMyBookReco(r);
    const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
    const pc = (x) => `${(x * 100).toFixed(1)}%`;
    const betTxt = (c) => `<strong>${c.market} · ${c.bet} @ ${c.odds.toFixed(2)}</strong>（期望回报 ${pct(c.ev)}）`;
    const pickTxt = (c) => `<strong>${c.market} · ${c.bet} @ ${c.odds.toFixed(2)}</strong>`;
    const h = assessHistory(r);
    const histLine = h
        ? `更看好 <strong>${h.teamTxt}</strong>（综合概率 ${pc(h.probOfLean)}：主胜 ${pc(h.pH)} / 平局 ${pc(h.pD)} / 客胜 ${pc(h.pA)}${h.brief ? `；${h.brief}` : ''}）`
        : '';
    // 没抓到赔率也没填赔率：算不了期望回报 → 直接按历史数据综合评
    if (!rec) {
        if (!h) return null;
        return `这场没抓到机构赔率、你也没填赔率，算不了期望回报；按历史数据综合评（两队近期成绩 + 过往交锋 + 模型），${histLine}。`;
    }
    // 没填机构赔率：拿拉取赔率自己跟自己比，必然差一个抽水，不能说成"这场不划算"
    if (!rec.hasMyOdds) {
        const away = rec.cands.find(c => c.bet === '客胜') || rec.best;
        const p0 = rec.finalPick;
        return `你没填所在机构的赔率，现在只是拿拉取赔率自己跟自己比（必然比公平赔率低一个抽水，期望 ${pct(rec.best.ev)}），看不出划不划算。填上你机构的实际赔率：某项赔率<strong>高于公平赔率</strong>才划算（比如这场客胜要高于 <strong>${away.fair.toFixed(2)}</strong>）。只按拉取赔率挑一注的话，期望最高的是 ${pickTxt(p0)}——那只是抽水，不代表划算。${h ? `不看赔率、按历史数据综合评：${histLine}。` : ''}`;
    }
    const prefix = '结合你所在机构的赔率算';
    if (rec.positives.length) {
        const top = rec.positives.slice(0, 3).map(betTxt).join('、');
        return `${prefix}，在你所在机构值得下注的是：${top}。${h ? `（不看赔率、按历史数据综合评：${histLine}）` : ''}`;
    }
    // 全负也给出明确的两层最终建议：① 按赔率算相对最不亏的一注；② 不看赔率、按历史数据综合评
    const b = rec.finalPick;
    const missNote = rec.my12Missing ? '（这场胜平负没填你机构赔率，按未开售 / 不下注处理，只比让球盘）'
        : rec.ahMissing ? '（这场让球盘没填你机构赔率，按未开售 / 不下注处理，只比胜平负）' : '';
    return `${prefix}，没有正期望的注${missNote}。① <strong>按赔率算</strong>（你机构赔率 vs 公平赔率）：如果这场一定要下一注，<strong>最终建议</strong>：${pickTxt(b)}（公平概率 ${(b.prob * 100).toFixed(1)}%，门槛 ${b.fair.toFixed(2)}，还差 ${(b.fair - b.odds).toFixed(2)}）——期望回报 ${pct(b.ev)}，所有选项里相对最不亏的一注，建议<strong>小注</strong>。② <strong>没有合适推荐，按历史数据综合评</strong>（两队近期成绩 + 过往交锋 + 模型）：${histLine}。`;
}
/** 体彩口径的统一叫法：胜平负 → 主队胜 / 平局 / 主队负；让球盘 → 让球胜 / 让球平 / 让球负（共 6 项） */
function ticaiName(c) {
    if (c.market === '胜平负') return c.bet === '主胜' ? '主队胜' : c.bet === '平局' ? '平局' : '主队负';
    if (c.bet.startsWith('主 ')) return '让球胜';
    if (c.bet.startsWith('让球平')) return '让球平';
    if (c.bet.startsWith('客 ')) return '让球负';
    return c.bet;
}
function ticaiWithLine(c) {
    const n = ticaiName(c);
    if (c.market === '让球盘' && c.line != null) return `${n}（主 ${fmtHandicap(c.line)}）`;
    return n;
}
/** 顶部「推荐结果」需要的数据：① 平均赔率推荐（主队胜/平/主队负）② 体彩赔率从 6 项里选 1 ③ 按赔率没有合适推荐项时按成绩数据推荐 */
function computeTopVerdict(r) {
    const rec = computeMyBookReco(r);
    const src = r.predictionSource || { type: 'model' };
    const h = assessHistory(r);
    const total = (r.homeWinProb + r.drawProb + r.awayWinProb) || 1;
    const ps = [r.homeWinProb / total, r.drawProb / total, r.awayWinProb / total];

    // ① 平均赔率：取市场概率最高的一项（去水后的概率 = 公平赔率最低）
    let avg = null;
    if (src.type === 'market') {
        let idx = 0;
        if (ps[1] > ps[idx]) idx = 1;
        if (ps[2] > ps[idx]) idx = 2;
        avg = { label: ['主队胜', '平局', '主队负'][idx], prob: ps[idx], fair: 1 / ps[idx] };
    }

    // ② 体彩赔率：从填了的玩法里选期望最高且 > 0 的一项；没有正期望 → 没有合适推荐项
    let tc = { status: 'noodds' };
    if (rec && rec.hasMyOdds) {
        const mine = rec.cands.filter(c => c.source === 'my');   // 已按期望从高到低排
        const pos = mine.filter(c => c.ev > 0);
        if (pos.length) tc = { status: 'positive', pick: pos[0], others: pos.slice(1) };
        else tc = {
            status: 'none', fallback: mine[0], n: mine.length,
            missing: rec.my12Missing ? '胜平负' : rec.ahMissing ? '让球盘' : null,
        };
    }

    // ③ 成绩数据推荐：历史综合评给出的倾向（主队胜 / 平局 / 主队负）
    let hist = null;
    if (h) {
        const label = h.lean === 'HOME' ? `主队胜（${r.hShort || '主队'}）`
            : h.lean === 'AWAY' ? `主队负（${r.aShort || '客队'}）` : '平局';
        hist = { label, prob: h.probOfLean, brief: h.brief, lean: h.lean };
    }
    const needHist = !!hist && (!rec || !rec.hasMyOdds || tc.status === 'none');
    return { avg, tc, hist: needHist ? hist : null };
}
/** 页面最醒目位置：📌 推荐结果 横幅（放在结果最顶部、比分卡之前） */
function renderTopVerdict(r) {
    const v = computeTopVerdict(r);
    const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
    const pc = (x) => `${(x * 100).toFixed(1)}%`;
    let html = `<div class="verdict-banner"><div class="vb-title">📌 推荐结果</div>`;

    // ① 平均赔率
    if (v.avg) {
        html += `<div class="vb-line"><span class="vb-k">根据平均赔率</span>推荐 <strong class="vb-pick">${v.avg.label}</strong><span class="vb-sub">（市场概率最高 ${pc(v.avg.prob)}，公平赔率 ${v.avg.fair.toFixed(2)}）</span></div>`;
    } else {
        html += `<div class="vb-line"><span class="vb-k">根据平均赔率</span><span class="vb-none">没抓到平均赔率，无法按平均赔率推荐</span></div>`;
    }

    // ② 体彩赔率（6 选 1）
    if (v.tc.status === 'positive') {
        const c = v.tc.pick;
        html += `<div class="vb-line vb-go"><span class="vb-k">根据体彩赔率</span>推荐 <strong class="vb-pick">${ticaiWithLine(c)}</strong> @ ${c.odds.toFixed(2)}<span class="vb-sub">（期望回报 ${pct(c.ev)}，公平概率 ${pc(c.prob)}，门槛 ${c.fair.toFixed(2)}）</span>`;
        if (v.tc.others.length) {
            html += `<div class="vb-sub vb-ifbet">另外还有：${v.tc.others.slice(0, 3).map(x => `${ticaiWithLine(x)} @ ${x.odds.toFixed(2)}（${pct(x.ev)}）`).join('、')}</div>`;
        }
        html += `</div>`;
    } else if (v.tc.status === 'none') {
        const fb = v.tc.fallback;
        const scopeTxt = v.tc.missing ? `只开了${v.tc.missing === '胜平负' ? '让球盘' : '胜平负'}，` : '';
        const cntTxt = v.tc.n >= 6 ? '6 项' : `可下注的 ${v.tc.n} 项`;
        html += `<div class="vb-line vb-no"><span class="vb-k">根据体彩赔率</span><span class="vb-none">没有合适推荐项</span><span class="vb-sub">（${scopeTxt}${cntTxt}全部低于门槛，期望都是负的）</span>`;
        html += `<div class="vb-sub vb-ifbet">如果一定要按赔率下一注：相对最不亏的是 <strong>${ticaiWithLine(fb)} @ ${fb.odds.toFixed(2)}</strong>（期望 ${pct(fb.ev)}），建议小注。</div></div>`;
    } else {
        html += `<div class="vb-line"><span class="vb-k">根据体彩赔率</span><span class="vb-none">还没填体彩赔率，无法按体彩赔率推荐</span><span class="vb-sub">（填上体彩胜平负 / 让球盘赔率后，会从主队胜、平局、主队负、让球胜、让球平、让球负 6 项里选出期望最高的一项）</span></div>`;
    }

    // ③ 成绩数据兜底
    if (v.hist) {
        const intro = v.tc.status === 'none'
            ? '由于根据赔率计算没有合适推荐项，根据成绩数据计算，推荐 '
            : '没有可用的体彩赔率，根据成绩数据计算，推荐 ';
        html += `<div class="vb-line vb-hist"><span class="vb-k">根据成绩数据</span>${intro}<strong class="vb-pick">${v.hist.label}</strong><span class="vb-sub">（综合概率 ${pc(v.hist.prob)}${v.hist.brief ? `；${v.hist.brief}` : ''}）</span></div>`;
    }
    html += `</div>`;
    return html;
}
/** 独立卡片：在你所在机构怎么下注（逐项公平概率 / 公平赔率 / 机构赔率 / 期望回报） */
function renderMyBookCard(r) {
    const rec = computeMyBookReco(r);
    const my = r.myOdds || {};
    const src = r.predictionSource || { type: 'model' };
    const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
    // 没抓到赔率、也没填机构赔率 → 算不了期望回报：只给「按历史数据综合评」的最终推荐
    if (!rec) {
        return `<div class="card my-book-card"><div class="card-title">🎯 最终推荐（没有赔率 → 按历史数据综合评）</div>
            <div class="mb-reco info">ℹ️ 这场既没抓到机构赔率、你也没填赔率，<b>算不了期望回报</b>（划不划算判断不了）。下面按过往比赛来评：<strong>两队的近期成绩、历史交锋记录、以及用赛季全部比赛算出来的模型概率</strong>。想看划不划算，填上你所在机构的赔率即可。</div>
            ${renderHistoryVerdict(r, null)}
            <div class="mb-foot">口径：没有赔率时不做 EV 比较，也不拿庄家赔率反推；近期成绩取两队最近 5 场联赛（胜 3 分 / 平 1 分），交锋取最近 5 次同联赛对阵（从主队视角）；综合概率以独立模型（Elo + 泊松）为基础，近况和交锋只做小幅修正。足球单场随机性大，仅供参考。</div></div>`;
    }
    let html = `<div class="card my-book-card"><div class="card-title">🏦 在你所在机构怎么下注${rec.hasMyOdds ? '' : '（未填机构赔率：现在是拉取赔率自己跟自己比）'}</div>`;
    if (!rec.hasMyOdds) {
        const away = rec.cands.find(c => c.bet === '客胜');
        const home = rec.cands.find(c => c.bet === '主胜');
        const eg = away ? `比如这场：客胜要高于 <strong>${away.fair.toFixed(2)}</strong>${home ? `、主胜要高于 <strong>${home.fair.toFixed(2)}</strong>` : ''}。` : '';
        html += `<div class="mb-reco info">ℹ️ 你还没填所在机构的赔率。下面这些"不划算"是<b>拉取赔率自己跟自己比</b>的结果——必然比公平赔率低一个抽水（约 3~4%），跟哪场比赛无关。<strong>填上你机构的实际赔率</strong>后才会出现"值得下注"：判断标准是<strong>你机构赔率 &gt; 公平赔率</strong>（公平赔率 = 1 ÷ 公平概率）。${eg}</div>`;
        const p0 = rec.finalPick;
        html += `<div class="mb-more">🎯 只按拉取赔率挑一注的话，期望最高的是 <strong>${p0.market} · ${p0.bet} @ ${p0.odds.toFixed(2)}</strong>（期望 ${pct(p0.ev)}，就是抽水，不代表划算）；填上你机构赔率后这里会按你机构的赔率给最终建议。</div>`;
        html += renderHistoryVerdict(r, null);
    } else if (rec.positives.length) {
        const top = rec.positives[0];
        html += `<div class="mb-reco go">✅ 推荐下注：<strong>${top.market} · ${top.bet} @ ${top.odds.toFixed(2)}</strong>　期望回报 <strong>${pct(top.ev)}</strong>（公平概率 ${(top.prob * 100).toFixed(1)}%，公平赔率 ${top.fair.toFixed(2)}，每 100 元期望赚 ${(top.ev * 100).toFixed(1)} 元）</div>`;
        if (rec.positives.length > 1) {
            html += `<div class="mb-more">另外还有：${rec.positives.slice(1, 4).map(c => `${c.market} · ${c.bet} @ ${c.odds.toFixed(2)}（${pct(c.ev)}）`).join('、')}</div>`;
        }
        html += renderHistoryVerdict(r, null, true);
    } else {
        const b = rec.finalPick;
        const gap = Math.max(0, b.fair - b.odds);
        html += `<div class="mb-reco pick">🎯 <strong>最终建议（两层结论）</strong><br>① <strong>按赔率算（你机构赔率 vs 公平赔率）</strong>：全部选项都低于门槛、没有正期望的注；这场要下一注就选 <strong>${b.market} · ${b.bet} @ ${b.odds.toFixed(2)}</strong>　公平概率 ${(b.prob * 100).toFixed(1)}% · 门槛 ${b.fair.toFixed(2)}（还差 ${gap.toFixed(2)}）· 期望回报 ${pct(b.ev)}。它只是<strong>相对最不亏</strong>的一注，建议<strong>小注</strong>、别加注。</div>`;
        html += renderHistoryVerdict(r, rec);
        const best12 = rec.cands.find(c => c.market === '胜平负' && c.source === 'my');
        if (b.market === '让球盘' && best12) {
            html += `<div class="mb-more">不想碰让球盘的话：胜平负里相对最好的是 ${best12.bet} @ ${best12.odds.toFixed(2)}（期望 ${pct(best12.ev)}）。</div>`;
        }
        // 诊断：为什么全部不划算（抽水多高、要高于公平赔率达到多少才值得下注）
        const parts = [];
        const so = src.type === 'market' ? src.odds : null;
        if (my.home != null) {
            const ov = (1 / my.home + 1 / my.draw + 1 / my.away - 1) * 100;
            let t = `你填的胜平负赔率抽水约 <strong>${ov.toFixed(1)}%</strong>`;
            if (src.type === 'market' && src.overround) {
                const mov = (src.overround - 1) * 100;
                t += `（市场约 ${mov.toFixed(1)}%，高出约 ${(ov - mov).toFixed(1)} 个百分点）`;
            }
            if (so && Math.abs(my.home - so[0]) <= 0.03 && Math.abs(my.draw - so[1]) <= 0.03 && Math.abs(my.away - so[2]) <= 0.03) {
                t += '，而且和拉取的赔率几乎一样（自己跟自己比，必然为负）';
            }
            t += `；这个抽水下随便下一注，长期平均每 100 元亏约 <strong>${(ov / (100 + ov) * 100).toFixed(1)} 元</strong>`;
            parts.push(t);
            if (so) {
                const low = (mine, mkt) => `${mine.toFixed(2)}（拉取 ${mkt.toFixed(2)}，低 ${(((mkt - mine) / mkt) * 100).toFixed(1)}%）`;
                parts.push(`你机构比市场低：主胜 ${low(my.home, so[0])}、平局 ${low(my.draw, so[1])}、客胜 ${low(my.away, so[2])}`);
            }
        }
        if (my.ahHome != null && my.ahAway != null && my.ahDraw != null) {
            const ovAh = (1 / my.ahHome + 1 / my.ahDraw + 1 / my.ahAway - 1) * 100;
            parts.push(`你填的让球盘三项赔率（主 / 让球平 / 客）抽水约 <strong>${ovAh.toFixed(1)}%</strong>，这个抽水下随便下一注，长期平均每 100 元亏约 <strong>${(ovAh / (100 + ovAh) * 100).toFixed(1)} 元</strong>`);
        }
        const thr = (mk) => rec.cands.filter(c => c.market === mk)
            .map(c => {
                const gap = c.source === 'my' ? `（你填 ${c.odds.toFixed(2)}，还差 ${(c.fair - c.odds).toFixed(2)}）` : '';
                return `${c.bet.replace(/（.*?）/, '')} 高于 <strong>${c.fair.toFixed(2)}</strong>${gap}`;
            }).join('、');
        const t12 = thr('胜平负');
        if (t12) parts.push(`胜平负要划算：${t12}`);
        const tah = thr('让球盘');
        if (tah) parts.push(`让球盘要划算：${tah}`);
        if (parts.length) html += `<div class="mb-why">💡 为什么都不划算：${parts.join('；')}。表中「公平赔率」就是门槛，你填的赔率每一项都低于/等于它，所以期望都是负的；抽水比市场高出太多时，除非机构某一边明显开高，否则很难出现正期望。</div>`;
    }
    if (rec.my12Missing) html += `<div class="mb-missing">ℹ️ 胜平负没填你机构赔率 → 按「这场胜平负未开售 / 不下注」处理，<b>不列入候选</b>；上面大白话里那组市场胜平负赔率只是用来去水算概率，不是你机构能下注的赔率。只有你填了赔率的玩法才参与排名。</div>`;
    if (rec.ahMissing) html += `<div class="mb-missing">ℹ️ 让球盘没填你机构赔率 → 按「这场让球盘未开售 / 不下注」处理，<b>不列入候选</b>；只填想下注的玩法即可。</div>`;
    if (rec.hasMyOdds && rec.ahDrawHint) {
        const h = rec.ahDrawHint;
        html += `<div class="mb-more">体彩让球平（${h.text}）你没填赔率：模型概率 ${(h.prob * 100).toFixed(1)}%、门槛 ${h.fair.toFixed(2)}，填上会一起参与排名。</div>`;
    }
    html += `<div class="mb-table">`;
    for (const c of rec.cands) {
        const pos = c.ev > 0;
        const evTxt = !rec.hasMyOdds ? `抽水 ${pct(c.ev)}` : `期望 ${pct(c.ev)}`;
        const tag = !rec.hasMyOdds ? `<span class="mb-tag na">填机构赔率</span>` : `<span class="mb-tag ${pos ? 'go' : 'no'}">${pos ? '值得下注' : '不划算'}</span>`;
        html += `<div class="mb-row${pos ? ' pos' : ''}">
            <span class="mb-mk">${c.market}</span>
            <span class="mb-bet">${c.bet}</span>
            <span class="mb-prob">公平概率 ${(c.prob * 100).toFixed(1)}%${c.push > 0.005 ? ` · 走盘 ${(c.push * 100).toFixed(1)}%` : ''}${c.modelProbs ? '（模型推算）' : ''}</span>
            <span class="mb-fair">公平赔率 ${c.fair.toFixed(2)}</span>
            <span class="mb-odds">${c.source === 'my' ? '你机构' : '拉取'} <strong>${c.odds.toFixed(2)}</strong></span>
            <span class="mb-ev ${pos ? 'pos' : 'neg'}">${evTxt}</span>
            ${tag}
        </div>`;
    }
    html += `</div><div class="mb-foot">口径：概率用拉取的市场赔率去水结果（比零售机构更准，所以不拿你机构的赔率反推概率），你机构的赔率只用来算期望回报；期望回报 = 概率 × 赔率 − 1；让球盘（体彩/竞彩让球胜平负）是整数让球（+3~-3）+ 让球胜 / 让球平 / 让球负三项互斥，<strong>没有走水退款</strong>：例如主队 +1 时，让球胜 = 主队赢或平，让球平 = 主队正好输 1 球，让球负 = 主队输 2 球及以上；让球数下拉默认取离拉取盘口线最近的整数；让球平概率取自拟合比分分布（平手盘即平局概率；选到拉取的那条整数线时主/客按市场两项去水比例分摊非平部分）；让球平不填只是它不参与排名，不影响主/客；只填了部分玩法的机构赔率时，没填的玩法按「未开售 / 不下注」处理、不列入候选（不拿拉取赔率顶替你机构能下注的选项）；一个机构赔率都没填时，表中才用拉取赔率本身作参照（自己跟自己比）。你所在机构只有胜平负和让球盘，所以这里只列这两类；大小球盘口仍参与比分反解。</div></div>`;
    return html;
}
/** 大白话总结：机构赔率 → 我的判断 → 大小球 → 亚盘 → 前五比分 → 我机构下注建议 */
function renderPlainSummary(r) {
    const src = r.predictionSource || { type: 'model', label: '模型' };
    const hName = r.hShort || '主队';
    const aName = r.aShort || '客队';
    const total = (r.homeWinProb + r.drawProb + r.awayWinProb) || 1;
    const hp = r.homeWinProb / total, dp = r.drawProb / total, ap = r.awayWinProb / total;
    const outcomeTxt = r.predictedOutcome === 'HOME' ? `${hName}（主队）取胜`
        : r.predictedOutcome === 'AWAY' ? `${aName}（客队）取胜` : '双方打平';
    const lines = [];

    // 1) 机构赔率
    if (src.type === 'market' && src.odds) {
        const or = src.overround ? `，抽水约 ${((src.overround - 1) * 100).toFixed(1)}%` : '';
        lines.push(`这场比赛机构开出的胜平负赔率是：<strong>主胜 ${src.odds[0].toFixed(2)} / 平局 ${src.odds[1].toFixed(2)} / 客胜 ${src.odds[2].toFixed(2)}</strong>（${src.label}${or}）。`);
    } else if (r.odds) {
        lines.push(`页面没抓到机构赔率，按你填的赔率算：<strong>主胜 ${r.odds.home.toFixed(2)} / 平局 ${r.odds.draw.toFixed(2)} / 客胜 ${r.odds.away.toFixed(2)}</strong>。`);
    } else {
        lines.push('这场比赛没有机构赔率，下面的判断来自模型自己算的概率（射正泊松 + Elo）。');
    }

    // 2) 胜平负 + 最可能比分
    const psh = r.predictedHomeScore, psa = r.predictedAwayScore;
    const modeOutcome = psh > psa ? 'HOME' : psh < psa ? 'AWAY' : 'DRAW';
    const modeNote = modeOutcome !== r.predictedOutcome
        ? `（单个比分最可能是 ${psh}:${psa}，但把所有比分按胜平负汇总后，${outcomeTxt}的总概率最高）`
        : '';
    lines.push(`我的预测是 <strong>${outcomeTxt}</strong>：主胜 ${(hp * 100).toFixed(1)}%、平局 ${(dp * 100).toFixed(1)}%、客胜 ${(ap * 100).toFixed(1)}%，最可能的比分是 <strong>${psh}:${psa}</strong>${modeNote}。`);

    // 3) 大小球
    const d = r.liveDetail;
    const lamTot = (r.poissonResult && r.poissonResult.homeXg != null && r.poissonResult.awayXg != null)
        ? r.poissonResult.homeXg + r.poissonResult.awayXg : null;
    if (d && d.live_ou_line != null) {
        const line = d.live_ou_line;
        const io = 1 / d.live_ou_over, iu = 1 / d.live_ou_under;
        const pOver = io / (io + iu);
        const isHalf = Math.abs((Math.abs(line) % 1) - 0.5) < 1e-9;
        let modelOver = null;
        if (isHalf && lamTot != null) {
            const k = Math.floor(line);
            let pLe = 0;
            for (let i = 0; i <= k; i++) pLe += poissonPmfLocal(i, lamTot);
            modelOver = 1 - pLe;
        }
        const useP = modelOver != null ? modelOver : pOver;
        const pickTxt = useP >= 0.5 ? '大球' : '小球';
        const probTxt = modelOver != null
            ? `我算出大 ${line} 的概率是 ${(modelOver * 100).toFixed(1)}%`
            : `去水隐含大球概率 ${(pOver * 100).toFixed(1)}%`;
        lines.push(`机构开出的大小球盘口是 <strong>${line} 球</strong>（大 ${d.live_ou_over.toFixed(2)} / 小 ${d.live_ou_under.toFixed(2)}，${d.live_ou_books} 家${d.live_ou_src === 'pinnacle' ? '·Pinnacle' : '·平均'}）；我预测本场偏 <strong>${pickTxt}</strong>（${probTxt}${lamTot != null ? `，两队合计预期进球 ${lamTot.toFixed(2)} 个` : ''}）。`);
    } else if (lamTot != null) {
        let pLe = 0;
        for (let i = 0; i <= 2; i++) pLe += poissonPmfLocal(i, lamTot);
        const pOver = 1 - pLe;
        lines.push(`这次没拉取大小球盘口；按我的比分模型，两队合计预期进球 ${lamTot.toFixed(2)} 个，大 2.5 球概率 ${(pOver * 100).toFixed(1)}%，更偏向 <strong>${pOver >= 0.5 ? '大球' : '小球'}</strong>。`);
    }

    // 4) 亚盘
    if (d && d.live_ah_line != null) {
        const line = d.live_ah_line;
        const ih = 1 / d.live_ah_home, ia = 1 / d.live_ah_away;
        const pH = ih / (ih + ia), pA = ia / (ih + ia);
        const lineTxt = line === 0 ? '平手盘（主队不让球）'
            : line > 0 ? `主队受让 ${line} 球` : `主队让 ${-line} 球`;
        lines.push(`机构亚盘开的是 <strong>${lineTxt}</strong>（主 ${d.live_ah_home.toFixed(2)} / 客 ${d.live_ah_away.toFixed(2)}，${d.live_ah_books} 家${d.live_ah_src === 'pinnacle' ? '·Pinnacle' : '·平均'}）；去水后主队赢盘 ${(pH * 100).toFixed(1)}%、客队赢盘 ${(pA * 100).toFixed(1)}%，我更偏向 <strong>${pH >= pA ? hName + '（主队）' : aName + '（客队）'}赢盘</strong>${line === 0 ? '（打平则退款）' : ''}。`);
    }

    // 5) 前五比分
    const scores = (r.poissonResult && r.poissonResult.scoreProbabilities) || [];
    if (scores.length) {
        const top5 = scores.slice(0, 5).map(s => `<strong>${s.home}:${s.away}</strong>（${(s.probability * 100).toFixed(1)}%）`).join('、');
        lines.push(`我预测概率最高的五个比分是：${top5}。`);
        if (d && d.live_cs && d.live_cs.length) {
            const mtop = d.live_cs[0];
            lines.push(`机构的正确比分盘最看好 <strong>${mtop.h}:${mtop.a}</strong>（市场概率 ${(mtop.p * 100).toFixed(1)}%），可以对照着看。`);
        }
    }

    // 6) 我所在机构的下注建议
    const recLine = myBookSummaryText(r);
    if (recLine) lines.push(recLine);

    const fit = r.poissonResult && r.poissonResult.xgFit;
    return `<div class="card plain-summary">
        <div class="card-title">📝 用大白话说结论</div>
        ${lines.map(t => `<div class="ps-line">${t}</div>`).join('')}
        <div class="ps-foot">以上概率来自市场赔率去水${fit && fit.method && fit.method !== '1x2' ? ' + 大小球/亚盘联合反解' : ''}；足球单场随机性大，仅供参考。</div>
    </div>`;
}
function renderResult(r) {
    const c = document.getElementById('result');
    c.style.display = 'block';

    const h = r.homeWinProb, d = r.drawProb, a = r.awayWinProb, total = h + d + a;
    const hp = h / total, dp = d / total, ap = a / total;
    const src = r.predictionSource || { type: 'model', label: '模型' };
    const updText = src.updated ? ` · 更新于 ${String(src.updated).slice(5, 16).replace('T', ' ')} UTC` : '';
    const srcLine = src.type === 'market'
        ? `📈 概率来源：${src.label}${src.overround ? '（抽水 ' + ((src.overround - 1) * 100).toFixed(1) + '%）' : ''}${updText}`
        : `🤖 概率来源：${src.label}（无市场赔率，模型兜底）`;
    const xgLabel = src.type === 'market' ? '市场隐含 xG' : '预期进球 (xG)';

    let html = `
    ${renderTopVerdict(r)}
    <div class="score-card">
        <div class="teams">${r.hName} vs ${r.aName}</div>
        <div class="score">${r.predictedHomeScore} : ${r.predictedAwayScore}</div>
        <div class="outcome">🎯 ${r.predictedOutcome === 'HOME' ? '主胜' : r.predictedOutcome === 'AWAY' ? '客胜' : '平局'}</div>
        <div class="confidence-text">最高概率: <strong>${r.confidence}%</strong></div>
        <div class="confidence-text" style="font-size:0.78rem;opacity:.85">${srcLine}</div>
    </div>

    ${renderPlainSummary(r)}

    ${renderMyBookCard(r)}

    <div class="card">
        <div class="card-title" style="margin-bottom:4px">🎲 胜平负概率</div>
        <div class="prob-bar-3">
            <div class="seg" style="flex:${hp.toFixed(3)};background:#2ecc71;border-radius:18px 0 0 18px">${hp > 0.08 ? '🏠 ' + (h * 100).toFixed(0) + '%' : ''}</div>
            <div class="seg" style="flex:${dp.toFixed(3)};background:#95a5a6">${dp > 0.08 ? '🤝 ' + (d * 100).toFixed(0) + '%' : ''}</div>
            <div class="seg" style="flex:${ap.toFixed(3)};background:#e74c3c;border-radius:0 18px 18px 0">${ap > 0.08 ? '✈️ ' + (a * 100).toFixed(0) + '%' : ''}</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center;margin-top:8px">
            <div><strong style="color:#2ecc71;font-size:1.1rem">${(h * 100).toFixed(1)}%</strong><br><small>主胜</small></div>
            <div><strong style="color:#95a5a6;font-size:1.1rem">${(d * 100).toFixed(1)}%</strong><br><small>平局</small></div>
            <div><strong style="color:#e74c3c;font-size:1.1rem">${(a * 100).toFixed(1)}%</strong><br><small>客胜</small></div>
        </div>
        <div style="margin-top:8px;font-size:0.85rem;color:var(--text-secondary)">${xgLabel}: ${r.hShort} ${r.poissonResult.homeXg} — ${r.aShort} ${r.poissonResult.awayXg}${r.poissonResult.xgFit && r.poissonResult.xgFit.method !== '1x2' ? `（${xgFitLabel(r.poissonResult.xgFit)}）` : ''}</div>
        <div style="font-size:0.85rem;color:var(--text-secondary)">联赛场均总进球: ${r.avg}</div>
    </div>`;

    // 比分概率
    const scores = r.poissonResult.scoreProbabilities;
    if (scores && scores.length > 0) {
        const maxP = scores[0].probability;
        html += `<div class="card"><div class="card-title">📊 比分概率分布</div><div class="score-grid-4">`;
        for (let i = 0; i < Math.min(scores.length, 8); i++) {
            const sp = scores[i];
            html += `<div class="score-grid-item"><div class="score-num">${sp.home}:${sp.away}</div>
                <div class="score-pct">${(sp.probability * 100).toFixed(1)}%</div>
                <div class="prob-bar-tiny"><div class="prob-fill" style="width:${maxP > 0 ? (sp.probability / maxP * 100) : 0}%"></div></div></div>`;
        }
        html += `</div></div>`;
    }

    // 实时盘口补充（点选比赛后拉取的大小球 / 亚盘 / 正确比分）
    if (r.liveDetail) html += renderLiveDetailCard(r);

    // 近期成绩
    html += `<div class="card"><div class="card-title">📋 近期成绩（模型计算依据）</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div><strong>🏠 ${r.hShort} 近期 5 场</strong>`;
    for (const m of r.homeRecent || []) {
        html += `<div class="form-item">${m.result === 'W' ? '✅' : m.result === 'L' ? '❌' : '➖'} <strong>${m.score}</strong> vs ${m.opponent}</div>`;
    }
    if (!r.homeRecent || !r.homeRecent.length) html += '<div style="font-size:0.8rem;color:var(--text-secondary);padding:4px 0">暂无数据</div>';
    html += `</div><div><strong>✈️ ${r.aShort} 近期 5 场</strong>`;
    for (const m of r.awayRecent || []) {
        html += `<div class="form-item">${m.result === 'W' ? '✅' : m.result === 'L' ? '❌' : '➖'} <strong>${m.score}</strong> vs ${m.opponent}</div>`;
    }
    if (!r.awayRecent || !r.awayRecent.length) html += '<div style="font-size:0.8rem;color:var(--text-secondary);padding:4px 0">暂无数据</div>';
    html += `</div></div></div>`;

    // 赔率分析：最终概率（市场优先/模型兜底） vs 你输入的赔率（去水） vs 模型独立概率
    const mr = r.modelResult || { homeWinProb: h, drawProb: d, awayWinProb: a };
    const finalProbs = [hp, dp, ap];
    const modelProbs = [mr.homeWinProb, mr.drawProb, mr.awayWinProb];
    const names = ['主胜', '平局', '客胜'];
    html += `<div class="card"><div class="card-title">💰 赔率分析（市场概率已去水）</div>`;
    if (r.odds) {
        const fair = OddsUtils.fairProbs(r.odds.home, r.odds.draw, r.odds.away);
        const oddsArr = [r.odds.home, r.odds.draw, r.odds.away];
        html += `<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">`;
        for (let i = 0; i < 3; i++) {
            const diff = finalProbs[i] - fair[i];
            html += `<div class="odds-metric"><div class="odds-label">${names[i]}</div>
                <div class="odds-model">最终 ${(finalProbs[i] * 100).toFixed(1)}%</div>
                <div class="odds-model" style="opacity:.7">模型 ${(modelProbs[i] * 100).toFixed(1)}%</div>
                <div class="odds-market">你的赔率隐含 ${(fair[i] * 100).toFixed(1)}% <span class="odds-delta ${diff > 0 ? 'pos' : 'neg'}">(${diff > 0 ? '+' : ''}${(diff * 100).toFixed(1)}%)</span></div></div>`;
        }
        html += `</div>`;
        const isMarket = src.type === 'market';
        for (let i = 0; i < 3; i++) {
            const edge = finalProbs[i] - fair[i];
            const ev = oddsArr[i] * finalProbs[i] - 1;
            if (edge >= 0.03 && ev > 0) {
                html += `<div class="value-bet" style="grid-column:1/-1"><strong>${names[i]}</strong> — 最终概率 ${(finalProbs[i] * 100).toFixed(1)}% vs 你输入的赔率隐含 ${(fair[i] * 100).toFixed(1)}%，期望回报 <strong>${(ev * 100).toFixed(1)}%</strong>（赔率 ${oddsArr[i].toFixed(2)}）</div>`;
            }
        }
        if (isMarket) {
            for (let i = 0; i < 3; i++) {
                const edgeM = modelProbs[i] - fair[i];
                const evM = oddsArr[i] * modelProbs[i] - 1;
                if (edgeM >= 0.03 && evM > 0) {
                    html += `<div class="value-bet" style="grid-column:1/-1;opacity:.85"><strong>模型视角 · ${names[i]}</strong> — 模型 ${(modelProbs[i] * 100).toFixed(1)}% vs 隐含 ${(fair[i] * 100).toFixed(1)}%，期望回报 <strong>${(evM * 100).toFixed(1)}%</strong>（仅供参考）</div>`;
                }
            }
        }
        html += `<div style="font-size:0.78rem;color:var(--text-secondary);margin-top:6px">${isMarket ? '比价口径：以市场公平概率为基准，找你输入的赔率高于公平概率的机会' : '模型口径：模型概率 vs 你输入的赔率'}；提示条件：概率优势 ≥3% 且期望回报 >0</div>`;
    } else {
        html += `<div style="font-size:0.85rem;color:var(--text-secondary)">未填赔率：无法做比价 / 价值分析。填入你看到的赔率（三项一起填）即可对比。</div>`;
    }
    html += `</div>`;

    // 模型详情（可折叠）：这里展示的是「模型独立」的 Poisson + Elo，不受市场优先覆盖
    const lp = r.leagueParams || {};
    const mp = r.modelPoissonResult || r.poissonResult;
    const mr2 = r.modelResult || {};
    html += `<details class="details-expander"><summary>🔬 模型详情（市场优先，模型兜底）</summary><div class="details-body">
        <div style="margin-bottom:6px;font-size:0.82rem;color:var(--text-secondary)">概率来源：<strong>${src.label}</strong>${src.type === 'market' && src.odds ? `（赔率 ${src.odds.map(x => x.toFixed(2)).join(' / ')}，去水后使用）` : ''}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
            <div><strong>Poisson 模型（独立）</strong>
                <div class="metric-row"><span class="label">主胜</span><span class="value">${(mp.homeWinProb * 100).toFixed(1)}%</span></div>
                <div class="metric-row"><span class="label">平局</span><span class="value">${(mp.drawProb * 100).toFixed(1)}%</span></div>
                <div class="metric-row"><span class="label">客胜</span><span class="value">${(mp.awayWinProb * 100).toFixed(1)}%</span></div>
                <div style="font-size:0.8rem;color:var(--text-secondary);margin-top:4px">xG: 主 ${mp.homeXg} / 客 ${mp.awayXg}（${mp.xgMode === 'shots' ? '射正模型' : '进球模型回退'}）</div>
            </div>
            <div><strong>Elo 模型（独立）</strong>
                <div class="metric-row"><span class="label">主胜</span><span class="value">${(r.eloResult.homeWinProb * 100).toFixed(1)}%</span></div>
                <div class="metric-row"><span class="label">平局</span><span class="value">${(r.eloResult.drawProb * 100).toFixed(1)}%</span></div>
                <div class="metric-row"><span class="label">客胜</span><span class="value">${(r.eloResult.awayWinProb * 100).toFixed(1)}%</span></div>
                <div style="font-size:0.8rem;color:var(--text-secondary);margin-top:4px">${r.hShort}: Elo ${Math.round(state.teamsById[state.homeTeam.id]?.elo || 1500)} | ${r.aShort}: Elo ${Math.round(state.teamsById[state.awayTeam.id]?.elo || 1500)}</div>
            </div>
        </div>
        <div style="margin-top:8px;font-size:0.8rem;color:var(--text-secondary)">模型融合（独立）: 主胜 ${((mr2.homeWinProb || 0) * 100).toFixed(1)}% / 平 ${((mr2.drawProb || 0) * 100).toFixed(1)}% / 客胜 ${((mr2.awayWinProb || 0) * 100).toFixed(1)}% | 权重: Poisson ${Math.round(r.modelWeights.poisson * 100)}% + Elo ${Math.round(r.modelWeights.elo * 100)}% | HFA=${lp.eloHomeAdv} | ρ=${lp.dixonColesRho} | T=${lp.temperature}</div>
        ${src.type === 'market' ? `<div style="margin-top:4px;font-size:0.78rem;color:var(--text-secondary)">市场隐含比分：${xgFitLabel(r.poissonResult.xgFit)}泊松参数（λ主=${r.poissonResult.homeXg}，λ客=${r.poissonResult.awayXg}，ρ=${lp.dixonColesRho}）</div>` : ''}
    </div></details>`;

    // 历史交锋
    if (r.h2h && r.h2h.length > 0) {
        html += `<div class="card" style="margin-top:12px"><div class="card-title">⚔️ 历史交锋</div>`;
        for (const m of r.h2h) html += `<div class="h2h-row"><span class="h2h-home">${m.homeName}</span><span class="h2h-score">${m.homeScore}-${m.awayScore}</span><span class="h2h-away">${m.awayName}</span></div>`;
        html += `<div style="text-align:right;font-size:0.8rem;color:var(--text-secondary)">${r.h2h.length} 场</div></div>`;
    }

    html += `<div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn btn-secondary" onclick="resetPred()" style="flex:1">← 新预测</button>
    </div>`;

    c.innerHTML = html;
    c.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetPred() {
    state.homeTeam = state.awayTeam = null;
    document.getElementById('homeInput').value = '';
    document.getElementById('awayInput').value = '';
    document.getElementById('result').style.display = 'none';
    document.getElementById('result').innerHTML = '';
    document.getElementById('predictBtn').disabled = true;
}

// ====== UI ======
function showLoading(t) { const el = document.getElementById('loading'); if (el) { el.style.display = 'flex'; document.getElementById('loadingText').textContent = t || '计算中...'; } }
function hideLoading() { const el = document.getElementById('loading'); if (el) el.style.display = 'none'; }
function showError(msg) { const c = document.getElementById('result'); c.style.display = 'block'; c.innerHTML = `<div class="error-box">❌ ${msg}</div>`; }

// ====== 启动 ======
async function init() {
    try {
        await Promise.all([loadLeagues(), loadTeams(), loadTeamNames()]);
        fillLeagueSelect();
        initInputs();
    } catch (e) {
        console.error(e);
        document.body.innerHTML = `<div class="error-box" style="margin:2rem;padding:2rem;text-align:center"><h3>❌ 初始化失败</h3><p>${e.message}</p></div>`;
    }
}
document.addEventListener('DOMContentLoaded', init);
