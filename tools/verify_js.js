#!/usr/bin/env node
/**
 * 校验 docs/js/models.js 新模型：与 tools/evaluate.py 同口径的无泄露 walk-forward 回测
 * 运行: node tools/verify_js.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'docs', 'data');
const src = fs.readFileSync(path.join(ROOT, 'docs', 'js', 'models.js'), 'utf8');
const { PredictionService, EloRating } = new Function(src + '; return { PredictionService, EloRating };')();

const LEAGUES = [2021, 2002, 2014, 2019, 2015];
const EVAL_SEASONS = new Set(['2024-25', '2025-26', '2026-27']);
const leagues = JSON.parse(fs.readFileSync(path.join(DATA, 'leagues.json'), 'utf8'));
const paramsById = {};
for (const l of leagues) paramsById[l.id] = l;

const rowsByLeague = {};
const teams = {};
for (const l of leagues) {
    rowsByLeague[l.id] = JSON.parse(fs.readFileSync(path.join(DATA, `matches_${l.id}.json`), 'utf8'));
}
for (const t of JSON.parse(fs.readFileSync(path.join(DATA, 'teams.json'), 'utf8'))) teams[t.id] = t;

const stats = {};  // season -> {n, ll, brier, acc}
const perLeague = {};
function add(bucket, p, y) {
    bucket.n++;
    bucket.ll += -Math.log(Math.max(Math.min(p[y], 0.999999), 1e-6));
    bucket.brier += p.reduce((s, x, i) => s + (x - (i === y ? 1 : 0)) ** 2, 0);
    if (p.indexOf(Math.max(...p)) === y) bucket.acc++;
}

const ps = new PredictionService({ leagueParams: paramsById });

for (const lid of LEAGUES) {
    const rows = rowsByLeague[lid]
        .filter(m => m.status === 'FINISHED' && m.score_home != null && m.score_away != null)
        .sort((a, b) => (a.utc_date < b.utc_date ? -1 : a.utc_date > b.utc_date ? 1 : a.id - b.id));
    const lp = paramsById[lid];
    const elo = new EloRating({ homeAdvantage: lp.elo_home_advantage });
    const ratings = {};
    const firstSeason = rows.reduce((s, m) => (s === null || m.season < s ? m.season : s), null);

    for (const m of rows) {
        const newElo = m.season === firstSeason ? 1500 : 1450;
        const hElo = ratings[m.home_team_id] != null ? ratings[m.home_team_id] : newElo;
        const aElo = ratings[m.away_team_id] != null ? ratings[m.away_team_id] : newElo;

        if (EVAL_SEASONS.has(m.season)) {
            const r = ps.predict({
                homeTeamId: m.home_team_id, awayTeamId: m.away_team_id,
                homeElo: hElo, awayElo: aElo, leagueId: lid,
                matches: rowsByLeague[lid], asOf: m.utc_date,
            });
            const p = [r.homeWinProb, r.drawProb, r.awayWinProb];
            const s = p[0] + p[1] + p[2];
            const pn = p.map(x => x / s);
            const y = m.score_home > m.score_away ? 0 : m.score_home === m.score_away ? 1 : 2;
            if (!stats[m.season]) stats[m.season] = { n: 0, ll: 0, brier: 0, acc: 0 };
            add(stats[m.season], pn, y);
            if (!perLeague[lid]) perLeague[lid] = { n: 0, ll: 0, brier: 0, acc: 0 };
            add(perLeague[lid], pn, y);
        }
        // 赛后更新 Elo（与 rebuild_data.py / evaluate.py 相同规则）
        const upd = elo.updateRatings(hElo, aElo, m.score_home, m.score_away);
        ratings[m.home_team_id] = upd.newHome;
        ratings[m.away_team_id] = upd.newAway;
    }
}

console.log('== JS 模型 walk-forward（与 Python evaluate.py 对照）==');
for (const s of ['2024-25', '2025-26', '2026-27']) {
    const b = stats[s];
    console.log(`  ${s}: n=${b.n} logloss=${(b.ll / b.n).toFixed(4)} brier=${(b.brier / b.n).toFixed(4)} acc=${(b.acc / b.n * 100).toFixed(2)}%`);
}
const names = { 2021: '英超', 2002: '德甲', 2014: '西甲', 2019: '意甲', 2015: '法甲' };
console.log('== 分联赛（24-25 + 25-26 + 26-27）==');
for (const lid of LEAGUES) {
    const b = perLeague[lid];
    if (b) console.log(`  ${names[lid]}: n=${b.n} logloss=${(b.ll / b.n).toFixed(4)} acc=${(b.acc / b.n * 100).toFixed(1)}%`);
}

// 简单冒烟测试：用最终 teams.json Elo 预测一场 2026-27 未来比赛
const m = rowsByLeague[2021].find(x => x.season === '2026-27' && x.status === 'SCHEDULED');
if (m) {
    const r = ps.predict({
        homeTeamId: m.home_team_id, awayTeamId: m.away_team_id,
        homeElo: teams[m.home_team_id].elo, awayElo: teams[m.away_team_id].elo,
        leagueId: 2021, matches: rowsByLeague[2021],
    });
    console.log('\n2026-27 未来比赛示例:', m.home_team_name, 'vs', m.away_team_name);
    console.log(`  概率 H/D/A = ${(r.homeWinProb * 100).toFixed(1)}% / ${(r.drawProb * 100).toFixed(1)}% / ${(r.awayWinProb * 100).toFixed(1)}%  xG=${r.poissonResult.homeXg}-${r.poissonResult.awayXg}  mode=${r.poissonResult.xgMode}`);
    console.log(`  weights: poisson=${r.modelWeights.poisson} elo=${r.modelWeights.elo}  T=${r.leagueParams.temperature} rho=${r.leagueParams.dixonColesRho}`);
}
