/**
 * ⚽ 足彩泊松分析 — 预测页
 */
const CONFIG = {
    DATA_PATH: 'data',
    CACHE_TTL: 6 * 60 * 60 * 1000,
    CACHE_VERSION: 'v6-live-odds',
};

// 中文展示名（仅展示用；模型参数统一来自 docs/data/leagues.json）
const LEAGUE_META = {
    2021: { code: 'PL', name: '英格兰超级联赛', abbr: '英超' },
    2002: { code: 'BL1', name: '德国超级联赛', abbr: '德甲' },
    2014: { code: 'PD', name: '西班牙超级联赛', abbr: '西甲' },
    2019: { code: 'SA', name: '意大利超级联赛', abbr: '意甲' },
    2015: { code: 'FL1', name: '法国超级联赛', abbr: '法甲' },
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
async function fetchJSON(url) {
    const cached = cacheGet(url);
    if (cached) return cached;
    const resp = await fetch(url + '?_=' + Date.now());
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (JSON.stringify(data).length > 1024) cacheSet(url, data);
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
    const data = await fetchJSON(`${CONFIG.DATA_PATH}/teams.json`);
    state.teams = data;
    state.teamsById = {};
    for (const t of data) state.teamsById[t.id] = t;
    return data;
}

async function loadTeamNames() {
    try { state.teamNames = await fetchJSON(`${CONFIG.DATA_PATH}/team_names.json`); }
    catch { state.teamNames = { cn_to_en: {}, en_to_cn: {} }; }
}

async function loadMatches(leagueId) {
    return fetchJSON(`${CONFIG.DATA_PATH}/matches_${leagueId}.json`);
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

function initInputs() {
    setupTeamInput('homeInput', 'homeSuggestions', (t) => { state.homeTeam = t; updateBtn(); });
    setupTeamInput('awayInput', 'awaySuggestions', (t) => { state.awayTeam = t; updateBtn(); });
}
function updateBtn() {
    document.getElementById('predictBtn').disabled = !(state.homeTeam && state.awayTeam && state.homeTeam.id !== state.awayTeam.id);
}

// ====== 预测 ======
async function doPredict() {
    if (!state.homeTeam || !state.awayTeam) return;
    if (state.homeTeam.id === state.awayTeam.id) { showError('主队和客队不能相同'); return; }

    // 赔率改为可选：三项都填 → 作为市场概率（若赛程记录里没有更优赔率）；都留空 → 模型兜底
    const rawOdds = ['oddsHome', 'oddsDraw', 'oddsAway'].map(id => document.getElementById(id).value.trim());
    const filled = rawOdds.filter(v => v !== '').length;
    let userOdds = null;
    if (filled > 0) {
        const o = rawOdds.map(v => parseFloat(v));
        if (filled < 3 || o.some(x => !(x > 1))) { showError('赔率三项要么都填（>1），要么都留空'); return; }
        userOdds = { home: o[0], draw: o[1], away: o[2] };
    }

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
        renderResult({
            ...r,
            hName: teamDisplay(state.homeTeam.id), aName: teamDisplay(state.awayTeam.id),
            hShort: teamShort(state.homeTeam.id), aShort: teamShort(state.awayTeam.id),
            homeRecent, awayRecent, h2h, odds: userOdds,
            avg: Math.round((r.baseline.homeGoals + r.baseline.awayGoals) * 100) / 100,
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
    <div class="score-card">
        <div class="teams">${r.hName} vs ${r.aName}</div>
        <div class="score">${r.predictedHomeScore} : ${r.predictedAwayScore}</div>
        <div class="outcome">🎯 ${r.predictedOutcome === 'HOME' ? '主胜' : r.predictedOutcome === 'AWAY' ? '客胜' : '平局'}</div>
        <div class="confidence-text">最高概率: <strong>${r.confidence}%</strong></div>
        <div class="confidence-text" style="font-size:0.78rem;opacity:.85">${srcLine}</div>
    </div>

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
        <div style="margin-top:8px;font-size:0.85rem;color:var(--text-secondary)">${xgLabel}: ${r.hShort} ${r.poissonResult.homeXg} — ${r.aShort} ${r.poissonResult.awayXg}</div>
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
        ${src.type === 'market' ? `<div style="margin-top:4px;font-size:0.78rem;color:var(--text-secondary)">市场隐含比分：由 1x2 去水概率反解泊松参数（λ主=${r.poissonResult.homeXg}，λ客=${r.poissonResult.awayXg}，ρ=${lp.dixonColesRho}）</div>` : ''}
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
