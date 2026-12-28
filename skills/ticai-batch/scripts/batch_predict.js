#!/usr/bin/env node
/**
 * 体彩赔率批量测算 —— 复用 football-analysis 网页同一套引擎（models.js + app.js），
 * 对多场比赛的输出与网页顶部「📌 推荐结果」横幅一致。
 *
 * 用法：
 *   node scripts/batch_predict.js <input.json> [选项]
 *   cat input.json | node scripts/batch_predict.js - [选项]
 *
 * 选项：
 *   --no-online        不联网拉单场明细（大小球/亚盘/比分），只用赛程里已有的平均赔率（单盘口反解）
 *   --json             额外输出结构化 JSON（默认输出便于阅读/转发的文本）
 *   --update           先运行 update_data.js 拉取最新赛程与赔率
 *   --help
 *
 * 输入 JSON（数组，或 {"matches":[...]}）：
 * [
 *   {
 *     "label": "周一002",              // 可选：场次编号
 *     "home": "马里迪莫",               // 主队（中文名/英文名/常见简称均可，自动在未赛赛程里匹配）
 *     "away": "布拉加",                 // 客队
 *     "league": "葡超",                // 可选：英超/德甲/西甲/意甲/法甲/葡超（不填则自动跨联赛匹配）
 *     "handicap": 1,                   // 体彩让球数，主队视角：主队 +1 填 1；主队 -1 填 -1（整数）
 *     "odds": [4.95, 3.65, 1.51],      // 胜平负 [主胜, 平局, 客胜]；未开售填 null 或 ""
 *     "ahOdds": [2.18, 3.12, 2.78]     // 让球胜平负 [让球胜, 让球平, 让球负]；未开售填 null 或 ""
 *   }
 * ]
 * 注：只填了让球盘（odds 为空）→ 按「胜平负未开售」处理；只填胜平负 → 按「让球盘未开售」处理；
 *     让球平（ahOdds[2]）不填 → 只是让球平不参与排名，主/客仍按三项互斥（体彩口径，无走水）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');
const { spawnSync } = require('child_process');

const SKILL_DIR = path.join(__dirname, '..');
const ENGINE = path.join(SKILL_DIR, 'engine');
const DATA_DIR = path.join(ENGINE, 'data');
const JS_DIR = path.join(ENGINE, 'js');
const CACHE_FILE = path.join(DATA_DIR, 'detail_cache.json');
const CACHE_TTL = 10 * 60 * 1000;

const ARGS = process.argv.slice(2);
const HELP = ARGS.includes('--help') || ARGS.includes('-h');
const NO_ONLINE = ARGS.includes('--no-online');
const JSON_MODE = ARGS.includes('--json');
const DO_UPDATE = ARGS.includes('--update');
const INPUT_ARG = ARGS.find(a => !a.startsWith('--'));

if (HELP || !INPUT_ARG) {
    const src = fs.readFileSync(__filename, 'utf8');
    console.log(src.slice(src.indexOf('/**') + 3, src.indexOf('*/')).replace(/^ \* ?/gm, ''));
    process.exit(HELP ? 0 : 1);
}

// ===================== 引擎装载（mock 浏览器环境，与网页同一套 JS） =====================
function makeEl(tag) {
    const el = {
        tag, children: [], style: {}, className: '', textContent: '', _innerHTML: '', value: '', disabled: false,
        append(...nodes) { this.children.push(...nodes); },
        appendChild(n) { this.children.push(n); return n; },
        querySelectorAll() { return []; },
        scrollIntoView() {},
    };
    Object.defineProperty(el, 'innerHTML', {
        get() { return el._innerHTML; },
        set(v) { el._innerHTML = String(v); if (v === '') el.children = []; },
    });
    el.classList = {
        _set: new Set(),
        add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
        toggle(c, on) { if (on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
    };
    return el;
}
const els = {};
for (const id of ['oddsHome', 'oddsDraw', 'oddsAway', 'oddsStatus', 'oddsFetched', 'fetchOddsBtn', 'leagueInfo', 'leagueSelect',
    'inputArea', 'result', 'oddsToolbar', 'homeInput', 'awayInput', 'homeSuggestions', 'awaySuggestions', 'predictBtn', 'loading', 'loadingText',
    'myOddsHome', 'myOddsDraw', 'myOddsAway', 'myAhHome', 'myAhAway', 'myAhDraw', 'myAhGroup', 'myAhLine',
    'myAhHomeLabel', 'myAhAwayLabel', 'myAhDrawLabel', 'myAhDrawGroup', 'myOddsBox']) {
    els[id] = makeEl('div');
}
const document = {
    getElementById: id => els[id] || null,
    createElement: tag => makeEl(tag),
    addEventListener: () => {},
    querySelectorAll: () => [],
    body: makeEl('body'),
};
const store = {};
const localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
const ctx = {
    document, localStorage, fetch: async () => { throw new Error('unexpected fetch'); }, console,
    setTimeout, clearTimeout, Date, Math, JSON, Object, Array, Set, String, Number, isFinite, isNaN,
    parseInt, parseFloat, encodeURIComponent, decodeURIComponent, Promise, Error,
};
vm.createContext(ctx);

for (const f of ['models.js', 'app.js']) {
    const p = path.join(JS_DIR, f);
    if (!fs.existsSync(p)) { console.error(`❌ 缺 engine/js/${f}，请先运行：node scripts/update_data.js`); process.exit(1); }
    vm.runInContext(fs.readFileSync(p, 'utf8'), ctx);
}
// 捕获 doPredict 的预测结果对象，便于同时输出结构化 JSON
vm.runInContext(`globalThis.__lastR = null;
(function () {
    const orig = renderResult;
    renderResult = function (r) { globalThis.__lastR = r; return orig(r); };
})();`, ctx);

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj) + '\n');

if (!fs.existsSync(path.join(DATA_DIR, 'leagues.json'))) {
    console.error('❌ 缺少数据文件，请先运行：node scripts/update_data.js');
    process.exit(1);
}
const leagues = readJson(path.join(DATA_DIR, 'leagues.json'));
const teams = readJson(path.join(DATA_DIR, 'teams.json'));
const teamNames = readJson(path.join(DATA_DIR, 'team_names.json'));
const oddsAliases = readJson(path.join(DATA_DIR, 'odds_aliases.json'));
const oddsConfig = fs.existsSync(path.join(DATA_DIR, 'odds_config.json')) ? readJson(path.join(DATA_DIR, 'odds_config.json')) : {};
const leagueMatches = {};
for (const lg of leagues) {
    const f = path.join(DATA_DIR, `matches_${lg.id}.json`);
    leagueMatches[lg.id] = fs.existsSync(f) ? readJson(f) : [];
}
const lp = {};
for (const l of leagues) lp[l.id] = l;
const byId = {};
for (const t of (Array.isArray(teams) ? teams : teams.teams || [])) byId[t.id] = t;
const enToCn = (teamNames && teamNames.en_to_cn) || {};
const cnToEn = (teamNames && teamNames.cn_to_en) || {};
const LEAGUE_ABBR = {};
const LEAGUE_SPORT = {};
for (const lg of leagues) {
    const meta = vm.runInContext(`LEAGUE_META[${JSON.stringify(lg.id)}]`, ctx) || {};
    LEAGUE_ABBR[lg.id] = meta.abbr || lg.code || lg.name;
    const od = vm.runInContext(`ODDS_API.LEAGUES[${JSON.stringify(lg.id)}]`, ctx);
    LEAGUE_SPORT[lg.id] = od ? od.sport : null;
}
const leagueIdByQuery = (q) => {
    if (q == null || q === '') return null;
    const s = String(q).trim().toLowerCase();
    for (const lg of leagues) {
        const ab = String(LEAGUE_ABBR[lg.id] || '').toLowerCase();
        const nm = String(lg.name || '').toLowerCase();
        const code = String(lg.code || '').toLowerCase();
        if (s === ab || s === nm || s === code || ab.includes(s) || nm.includes(s) || s.includes(ab)) return lg.id;
    }
    return null;
};
ctx.__mAll = leagueMatches; ctx.__byId = byId; ctx.__tn = teamNames; ctx.__lp = lp;
vm.runInContext('state.teamsById = __byId; state.teamNames = __tn; state.leagueParams = __lp;', ctx);

// ===================== 工具 =====================
const strip = (s) => String(s).replace(/<br\s*\/?>/g, ' ').replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const num = (x) => {
    if (x === null || x === undefined) return null;
    const s = String(x).trim();
    if (s === '' || s === '-' || s === '--' || s === '未开售') return null;
    const v = parseFloat(s);
    return isFinite(v) && v > 0 ? v : null;
};
const signedNum = (x) => {
    if (x === null || x === undefined) return null;
    const s = String(x).trim();
    if (s === '' || s === '-' || s === '--') return null;
    const v = parseFloat(s);
    return isFinite(v) ? v : null;
};
function normTeam(s) {
    return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[\s\-_.'’·()（）【】\[\]\/]/g, '')
        .replace(/队$/, '')
        .replace(/足球俱乐部$/, '');
}
function teamMatches(inputName, variants) {
    const q = normTeam(inputName);
    if (!q) return false;
    for (const v of variants) {
        if (!v) continue;
        if (v === q) return true;
        if (q.length >= 2 && (v.includes(q) || q.includes(v))) return true;
    }
    return false;
}
function fixtureVariants(fx) {
    const out = new Set();
    for (const en of [fx.home_team_name, fx.away_team_name]) {
        if (!en) continue;
        out.add(normTeam(en));
        const cn = enToCn[en];
        if (cn) { out.add(normTeam(cn)); const en2 = cnToEn[cn]; if (en2) out.add(normTeam(en2)); }
    }
    return out;
}
function sideVariants(en) {
    const s = new Set();
    if (!en) return s;
    s.add(normTeam(en));
    const cn = enToCn[en];
    if (cn) { s.add(normTeam(cn)); const en2 = cnToEn[cn]; if (en2) s.add(normTeam(en2)); }
    return s;
}
function findFixture(item) {
    const wantLeague = leagueIdByQuery(item.league);
    const qHome = normTeam(item.home), qAway = normTeam(item.away);
    if (!qHome || !qAway) return null;
    const cands = [];
    for (const lg of leagues) {
        if (wantLeague && lg.id !== wantLeague) continue;
        for (const m of (leagueMatches[lg.id] || [])) {
            if (m.status === 'FINISHED') continue;
            if (!m.home_team_name || !m.away_team_name) continue;
            if (!teamMatches(item.home, sideVariants(m.home_team_name))) continue;
            if (!teamMatches(item.away, sideVariants(m.away_team_name))) continue;
            const ms = ctx.parseUtcMs ? ctx.parseUtcMs(m.utc_date) : Date.parse(String(m.utc_date).replace(' ', 'T') + 'Z');
            cands.push({ leagueId: lg.id, league: lg, fixture: m, ms: isFinite(ms) ? ms : Infinity });
        }
    }
    if (!cands.length) return null;
    // 优先选离现在最近的未赛（开赛时间最早的；已过开赛时间的排除）
    const now = Date.now();
    const future = cands.filter(c => !isFinite(c.ms) || c.ms > now - 24 * 3600 * 1000);
    const pool = future.length ? future : cands;
    pool.sort((a, b) => a.ms - b.ms);
    return pool[0];
}

// ===================== 单场明细（大小球/亚盘/比分盘）拉取 =====================
function httpGetCurl(url, timeoutSec) {
    // 兜底：https.get 不读取 HTTPS_PROXY 环境变量；检测到代理或直连失败时用系统 curl（若存在）
    let out;
    try {
        out = execFileSync('curl', ['-sSL', '--max-time', String(timeoutSec), '-w', '\n%{http_code}', url],
            { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: (timeoutSec + 5) * 1000 });
    } catch (e) {
        throw new Error('curl 兜底也失败：' + (e && e.message ? e.message : e));
    }
    const nl = out.lastIndexOf('\n');
    const code = parseInt(out.slice(nl + 1).trim(), 10);
    const body = out.slice(0, nl);
    if (code !== 200) {
        let msg = `HTTP ${code}`;
        if (code === 401 || code === 403) msg = 'API key 无效/已失效';
        else if (code === 429) msg = '本月免费额度已用完（HTTP 429）';
        throw new Error(msg);
    }
    try { return JSON.parse(body); } catch (e) { throw new Error('返回不是 JSON'); }
}
function httpGetDirect(url, timeoutMs = 25000, depth = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'ticai-batch-skill' } }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 5) {
                res.resume();
                resolve(httpGetDirect(new URL(res.headers.location, url).toString(), timeoutMs, depth + 1));
                return;
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode !== 200) {
                    let msg = `HTTP ${res.statusCode}`;
                    if (res.statusCode === 401 || res.statusCode === 403) msg = 'API key 无效/已失效';
                    else if (res.statusCode === 429) msg = '本月免费额度已用完（HTTP 429）';
                    else { try { const j = JSON.parse(body); if (j && j.message) msg += ' ' + j.message; } catch (e) {} }
                    reject(new Error(msg));
                    return;
                }
                try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('返回不是 JSON')); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
    });
}
async function httpGet(url, timeoutMs = 25000) {
    const hasProxy = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy);
    if (hasProxy) {
        // 有代理时 https.get 不会走代理，直接用 curl（读 HTTPS_PROXY）
        try { return httpGetCurl(url, Math.ceil(timeoutMs / 1000)); } catch (e) { /* 再试直连 */ }
    }
    try { return await httpGetDirect(url, timeoutMs); }
    catch (e) {
        try { return httpGetCurl(url, Math.ceil(timeoutMs / 1000)); }
        catch (e2) { throw e; }
    }
}
let detailCache = {};
try { detailCache = fs.existsSync(CACHE_FILE) ? readJson(CACHE_FILE) : {}; } catch (e) { detailCache = {}; }
const eventsBySport = {};

async function fetchEventDetail(fx, leagueId) {
    const key = `${leagueId}|${fx.home_team_name}|${fx.away_team_name}`;
    const hit = detailCache[key];
    if (hit && hit.ev) {
        const fresh = Date.now() - (hit.ts || 0) < CACHE_TTL;
        if (fresh || NO_ONLINE) return { inCache: true, fresh, ev: hit.ev };
    }
    if (NO_ONLINE) return null;
    const apiKey = (oddsConfig && oddsConfig.api_key) || '';
    const sport = LEAGUE_SPORT[leagueId];
    if (!apiKey || !sport) return null;
    const base = 'https://api.the-odds-api.com/v4/sports';
    if (!eventsBySport[sport]) {
        eventsBySport[sport] = await httpGet(`${base}/${sport}/events?apiKey=${encodeURIComponent(apiKey)}`);
    }
    const events = eventsBySport[sport] || [];
    const code = vm.runInContext(`(LEAGUE_META[${JSON.stringify(leagueId)}] && LEAGUE_META[${JSON.stringify(leagueId)}].code) || ''`, ctx);
    const aliasMap = (oddsAliases && (oddsAliases[code] || oddsAliases[LEAGUE_ABBR[leagueId]])) || {};
    const ourNames = new Set();
    for (const m of (leagueMatches[leagueId] || [])) { if (m.home_team_name) ourNames.add(m.home_team_name); if (m.away_team_name) ourNames.add(m.away_team_name); }
    const fxTime = ctx.parseUtcMs ? ctx.parseUtcMs(fx.utc_date) : Date.parse(fx.utc_date);
    let best = null, bestDiff = Infinity;
    for (const ev of events) {
        const hc = vm.runInContext(`resolveOddsTeam(${JSON.stringify(aliasMap)}, ${JSON.stringify(ev.home_team || '')}, __ourNames)`, Object.assign(ctx, { __ourNames: ourNames }));
        const ac = vm.runInContext(`resolveOddsTeam(${JSON.stringify(aliasMap)}, ${JSON.stringify(ev.away_team || '')}, __ourNames)`, ctx);
        if (hc !== fx.home_team_name || ac !== fx.away_team_name) continue;
        const et = Date.parse(ev.commence_time);
        const diff = (isFinite(et) && isFinite(fxTime)) ? Math.abs(et - fxTime) : 0;
        if (diff < bestDiff) { bestDiff = diff; best = ev; }
    }
    if (!best || bestDiff > 36 * 3600 * 1000) return null;
    const markets = 'totals,spreads,correct_score';
    const ev = await httpGet(`${base}/${sport}/events/${encodeURIComponent(best.id)}/odds?apiKey=${encodeURIComponent(apiKey)}&regions=eu&markets=${markets}&oddsFormat=decimal`);
    detailCache[key] = { ts: Date.now(), ev };
    try { writeJson(CACHE_FILE, detailCache); } catch (e) {}
    return { inCache: false, fresh: true, ev };
}

async function ensureFixtureDetail(fx, leagueId) {
    if (fx.live_ah_line != null || fx.live_ou_line != null || fx.live_cs) return { detail: true, note: '' };
    try {
        const got = await fetchEventDetail(fx, leagueId);
        if (!got || !got.ev) return { detail: false, note: '未拉到单场大小球/亚盘明细（按胜平负单盘口反解，概率可能和网页略有差异）' };
        const det = vm.runInContext('extractMatchDetails', ctx)(got.ev || {});
        if (det && (det.live_ah_line != null || det.live_ou_line != null || det.live_cs)) {
            Object.assign(fx, det);
            return { detail: true, note: '' };
        }
        return { detail: false, note: '单场明细里没有大小球/亚盘盘口（按胜平负单盘口反解）' };
    } catch (e) {
        return { detail: false, note: `拉取单场明细失败：${e.message}（按胜平负单盘口反解）` };
    }
}

// ===================== 单场测算 =====================
function fmtKickoff(utcStr) {
    const ms = ctx.parseUtcMs ? ctx.parseUtcMs(utcStr) : Date.parse(utcStr);
    if (!isFinite(ms)) return '';
    const d = new Date(ms + 8 * 3600 * 1000);
    return d.toISOString().slice(5, 16).replace('T', ' ');
}
function echoInputs(item, odds, ahOdds, handicap) {
    const parts = [];
    if (odds[0] != null || odds[1] != null || odds[2] != null) {
        const f = (x) => x == null ? '—' : x.toFixed(2);
        parts.push(`胜平负 ${f(odds[0])} / ${f(odds[1])} / ${f(odds[2])}`);
    }
    if (ahOdds[0] != null || ahOdds[1] != null || ahOdds[2] != null) {
        const f = (x) => x == null ? '—' : x.toFixed(2);
        const line = ctx.fmtHandicap(handicap);
        parts.push(`让球 主 ${line}：胜 ${f(ahOdds[0])} / 平 ${f(ahOdds[1])} / 负 ${f(ahOdds[2])}`);
    }
    return parts.join('；');
}
function bannerLines(html) {
    const a = html.indexOf('<div class="verdict-banner">');
    const b = html.indexOf('<div class="score-card">');
    if (a < 0 || b < 0 || b <= a) return [];
    const block = html.slice(a, b);
    const parts = block.split(/<div class="vb-line[^"]*">/).slice(1);
    const out = [];
    for (const p of parts) {
        const nested = p.split(/<div class="vb-sub vb-ifbet">/);
        const main = strip(nested[0]).replace(/^(根据平均赔率|根据体彩赔率|根据成绩数据)/, '$1：');
        if (main) out.push({ text: main, sub: false });
        for (let i = 1; i < nested.length; i++) {
            const subTxt = strip(nested[i].replace(/<\/div>[\s\S]*$/, ''));
            if (subTxt) out.push({ text: subTxt, sub: true });
        }
    }
    return out;
}

async function predictOne(item, idx) {
    const label = item.label ? String(item.label) : `第 ${idx + 1} 场`;
    const rawOdds = Array.isArray(item.odds) ? item.odds : [null, null, null];
    const rawAh = Array.isArray(item.ahOdds) ? item.ahOdds : [null, null, null];
    const odds = [num(rawOdds[0]), num(rawOdds[1]), num(rawOdds[2])];
    const ahOdds = [num(rawAh[0]), num(rawAh[1]), num(rawAh[2])];
    // 让球数可以为负数（主队让球）或 0（平手盘），不能用只接受正数的 num()
    let handicap = signedNum(item.handicap != null ? item.handicap : item.ahLine);
    if (handicap != null) handicap = Math.round(handicap * 100) / 100;

    const base = { label, home: item.home, away: item.away, league: item.league || null, ok: false };
    const warnings = [];
    const hasAny12 = odds.some(x => x != null);
    const hasAnyAh = ahOdds[0] != null || ahOdds[2] != null || ahOdds[1] != null;
    if (!hasAny12 && !hasAnyAh) return { ...base, error: '既没填胜平负也没填让球盘赔率，无法测算' };
    if (hasAny12 && odds.some(x => x == null)) warnings.push('胜平负三项没填全 → 按未开售处理');
    const use12 = hasAny12 && odds.every(x => x != null) ? odds : [null, null, null];
    let useAh = [null, null, null];
    let useLine = null;
    if (hasAnyAh) {
        if (ahOdds[0] == null || ahOdds[2] == null) warnings.push('让球盘缺让球胜或让球负赔率 → 按未开售处理');
        else if (handicap == null || Math.abs(handicap - Math.round(handicap)) > 1e-9) warnings.push('让球数缺失或不是整数 → 让球盘按未开售处理');
        else { useLine = Math.round(handicap); useAh = [ahOdds[0], ahOdds[1], ahOdds[2]]; }
    }

    const found = findFixture(item);
    if (!found) {
        return { ...base, error: '没在未赛赛程里匹配到这场比赛（联赛可能未覆盖、已开赛，或队名对不上；支持：英超/德甲/西甲/意甲/法甲/葡超）', warnings };
    }
    const { leagueId, league, fixture: fx, ms } = found;
    base.league = LEAGUE_ABBR[leagueId];
    base.leagueId = leagueId;
    base.fixture = { home: fx.home_team_name, away: fx.away_team_name, kickoff_utc: fx.utc_date };
    base.kickoff_bjt = fmtKickoff(fx.utc_date);

    const { detail, note } = await ensureFixtureDetail(fx, leagueId);
    base.detail = detail;
    if (note) warnings.push(note);

    // 注入 state 与输入框（与网页点选同一路径）
    ctx.__lg = leagueId; ctx.__ms = leagueMatches[leagueId];
    ctx.__h = fx.home_team_id; ctx.__a = fx.away_team_id;
    vm.runInContext('state.currentLeagueId = __lg; state.currentMatches = __ms; state.homeTeam = { id: __h }; state.awayTeam = { id: __a };', ctx);
    els.myOddsHome.value = use12[0] != null ? String(use12[0]) : '';
    els.myOddsDraw.value = use12[1] != null ? String(use12[1]) : '';
    els.myOddsAway.value = use12[2] != null ? String(use12[2]) : '';
    els.myAhLine.value = useLine != null ? String(useLine) : '';
    vm.runInContext('onMyAhLineChange();', ctx);
    els.myAhHome.value = useAh[0] != null ? String(useAh[0]) : '';
    els.myAhDraw.value = useAh[1] != null ? String(useAh[1]) : '';
    els.myAhAway.value = useAh[2] != null ? String(useAh[2]) : '';

    try {
        await vm.runInContext('doPredict()', ctx);
    } catch (e) {
        return { ...base, error: '预测计算出错：' + (e && e.message ? e.message : e), warnings };
    }
    const html = els.result.innerHTML;
    const lines = bannerLines(html);
    const r = vm.runInContext('globalThis.__lastR', ctx);
    let verdict = null;
    try { verdict = r ? JSON.parse(JSON.stringify(vm.runInContext('computeTopVerdict', ctx)(r))) : null; } catch (e) { verdict = null; }

    return {
        ...base, ok: true,
        matched: { home: vm.runInContext('teamShort', ctx)(fx.home_team_id), away: vm.runInContext('teamShort', ctx)(fx.away_team_id) },
        inputs: { odds: use12, handicap: useLine, ahOdds: useAh },
        inputEcho: echoInputs(item, use12, useAh, useLine),
        lines, verdict, warnings,
        error: null,
    };
}

// ===================== 输出 =====================
function printResult(res) {
    const head = `【${res.label}】${res.home} vs ${res.away}`;
    if (!res.ok) {
        console.log(`\n${head}`);
        console.log(`  ⚠️ ${res.error}`);
        for (const w of res.warnings || []) console.log(`  ℹ️ ${w}`);
        return;
    }
    console.log(`\n${head}  ·  ${res.league}  ·  北京时间 ${res.kickoff_bjt}`);
    if (res.inputEcho) console.log(`  你填：${res.inputEcho}`);
    console.log('  📌 推荐结果');
    for (const l of res.lines) console.log(`  ${l.sub ? '    ↳ ' : '· '}${l.text}`);
    for (const w of res.warnings || []) console.log(`  ℹ️ ${w}`);
}

async function main() {
    if (DO_UPDATE) {
        const rr = spawnSync(process.execPath, [path.join(__dirname, 'update_data.js')], { stdio: 'inherit' });
        if (rr.status !== 0) console.error('⚠️ 数据更新失败，继续使用现有数据...');
    }
    let raw;
    try {
        raw = INPUT_ARG === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(INPUT_ARG, 'utf8');
    } catch (e) {
        console.error(`❌ 读不到输入文件：${INPUT_ARG}（${e.message}）`);
        process.exit(1);
    }
    let input;
    try { input = JSON.parse(raw); } catch (e) {
        console.error(`❌ 输入不是合法 JSON：${e.message}`);
        process.exit(1);
    }
    const inputs = Array.isArray(input) ? input : (Array.isArray(input.matches) ? input.matches : null);
    if (!inputs || !inputs.length) { console.error('❌ 输入应为 JSON 数组（或 {"matches":[...]}），且至少一场'); process.exit(1); }

    const results = [];
    for (let i = 0; i < inputs.length; i++) {
        const res = await predictOne(inputs[i] || {}, i);
        results.push(res);
        if (!JSON_MODE) printResult(res);
    }
    if (JSON_MODE) console.log(JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 2));
    else {
        const okN = results.filter(r => r.ok).length;
        const errN = results.length - okN;
        console.log(`\n—— 共 ${results.length} 场：成功 ${okN} 场${errN ? `，未匹配/出错 ${errN} 场` : ''} ——`);
    }
    process.exitCode = results.some(r => r.ok) ? 0 : 1;
}

main().catch(e => { console.error('❌ 运行出错：' + (e && e.stack ? e.stack : e)); process.exit(1); });
