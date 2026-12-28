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
const { PredictionService, EloRating, MarketOdds, fitXgToProbs, buildScoreGrid } =
    new Function(src + '; return { PredictionService, EloRating, MarketOdds, fitXgToProbs, buildScoreGrid };')();

const LEAGUES = [2021, 2002, 2014, 2019, 2015, 2017];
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
const names = { 2021: '英超', 2002: '德甲', 2014: '西甲', 2019: '意甲', 2015: '法甲', 2017: '葡超' };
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
    if (r.predictionSource.type !== 'model') { console.error('❌ 无赔率场次应回退模型'); process.exitCode = 1; }
}

// ===== 市场优先自检 =====
console.log('\n== 市场优先自检 ==');
const checks = [];
const ok = (name, cond, detail = '') => { checks.push(cond); console.log(`  ${cond ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`); };

// 1) 赔率来源优先级：Pinnacle 收盘 → 平均收盘 → Pinnacle 开盘 → 平均开盘
const mkAll = { pin_c_h: 2.1, pin_c_d: 3.4, pin_c_a: 3.6, odds_c_h: 2.0, odds_c_d: 3.5, odds_c_a: 3.7,
    pin_h: 2.2, pin_d: 3.3, pin_a: 3.5, odds_h: 2.05, odds_d: 3.45, odds_a: 3.55 };
ok('优先级 pin_c', MarketOdds.fromMatch(mkAll).source === 'pin_c');
delete mkAll.pin_c_h;
ok('优先级 avg_c', MarketOdds.fromMatch(mkAll).source === 'avg_c');
delete mkAll.odds_c_h;
ok('优先级 pin_o', MarketOdds.fromMatch(mkAll).source === 'pin_o');
delete mkAll.pin_h;
ok('优先级 avg_o', MarketOdds.fromMatch(mkAll).source === 'avg_o');
delete mkAll.odds_h;
ok('无赔率返回 null', MarketOdds.fromMatch(mkAll) === null);

// 1b) 未开赛实时赔率（live_*）：实时 Pinnacle → 实时平均 → 无
const mkLive = { live_pin_h: 1.9, live_pin_d: 3.5, live_pin_a: 4.2,
    live_avg_h: 1.85, live_avg_d: 3.6, live_avg_a: 4.1, live_updated: '2026-12-28T02:30:00Z' };
const ml = MarketOdds.fromMatch(mkLive);
ok('优先级 live_pin', ml.source === 'live_pin' && ml.updated === '2026-12-28T02:30:00Z');
delete mkLive.live_pin_h;
ok('优先级 live_avg', MarketOdds.fromMatch(mkLive).source === 'live_avg');
delete mkLive.live_avg_h;
ok('无赔率返回 null（仅 live 残留）', MarketOdds.fromMatch(mkLive) === null);

// 2) 由 1x2 概率反解 λ 的拟合精度
let maxRes = 0;
for (const p of [[0.5, 0.27, 0.23], [0.2, 0.25, 0.55], [0.7, 0.2, 0.1], [0.35, 0.32, 0.33], [0.12, 0.2, 0.68]]) {
    const [lh, la] = fitXgToProbs(p, -0.3);
    const g = buildScoreGrid(lh, la, -0.3);
    maxRes = Math.max(maxRes, Math.abs(g.homeWinProb - p[0]), Math.abs(g.drawProb - p[1]), Math.abs(g.awayWinProb - p[2]));
}
ok('1x2 反解 λ 拟合残差 < 0.001', maxRes < 0.001, `maxResidual=${maxRes.toExponential(2)}`);

// 3) 带收盘赔率的场次：最终概率 = Pinnacle 收盘去水概率，比分为市场隐含
const wo = rowsByLeague[2021].find(x => x.status === 'FINISHED' && x.pin_c_h && x.odds_c_h && x.odds_c_h > 1);
const rw = ps.predict({
    homeTeamId: wo.home_team_id, awayTeamId: wo.away_team_id,
    homeElo: teams[wo.home_team_id].elo, awayElo: teams[wo.away_team_id].elo,
    leagueId: 2021, matches: rowsByLeague[2021], match: wo,
});
const fair = MarketOdds.fairProbs(wo.pin_c_h, wo.pin_c_d, wo.pin_c_a);
ok('赛程带赔率 → Pinnacle 收盘', rw.predictionSource.key === 'pin_c', rw.predictionSource.label);
ok('最终概率 = 去水赔率', Math.abs(rw.homeWinProb - fair[0]) < 1e-4 && Math.abs(rw.awayWinProb - fair[2]) < 1e-4,
    `${rw.homeWinProb}/${rw.drawProb}/${rw.awayWinProb}`);
ok('市场隐含 xG 模式', rw.poissonResult.xgMode === 'market', `xG=${rw.poissonResult.homeXg}-${rw.poissonResult.awayXg}`);

// 4) 无赛程赔率但用户填了赔率 → 用户赔率去水
const ru = ps.predict({
    homeTeamId: wo.home_team_id, awayTeamId: wo.away_team_id,
    homeElo: teams[wo.home_team_id].elo, awayElo: teams[wo.away_team_id].elo,
    leagueId: 2021, matches: rowsByLeague[2021], match: null, userOdds: { home: 2.0, draw: 3.4, away: 3.8 },
});
ok('用户赔率 → user 来源', ru.predictionSource.key === 'user', ru.predictionSource.label);

// 5) 实时赔率优先于用户输入赔率
const rl = ps.predict({
    homeTeamId: wo.home_team_id, awayTeamId: wo.away_team_id,
    homeElo: teams[wo.home_team_id].elo, awayElo: teams[wo.away_team_id].elo,
    leagueId: 2021, matches: rowsByLeague[2021],
    match: { live_pin_h: 1.9, live_pin_d: 3.5, live_pin_a: 4.2, live_updated: '2026-12-28T02:30:00Z' },
    userOdds: { home: 2.0, draw: 3.4, away: 3.8 },
});
ok('实时赔率优先于用户赔率', rl.predictionSource.key === 'live_pin' && rl.predictionSource.updated === '2026-12-28T02:30:00Z',
    rl.predictionSource.label);

if (checks.some(c => !c)) {
    console.error('\n❌ 市场优先自检未通过');
    process.exitCode = 1;
} else {
    console.log('\n✅ 市场优先自检通过');
}
