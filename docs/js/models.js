/**
 * ⚽ 足彩预测模型 — Poisson 分布 + Elo 评分 + 融合模型
 *
 * 纯 JavaScript 实现，浏览器端运行
 * v3（2026-12）：
 *   - 修正 xG 归一（per-team 基准，不再把 leagueAvg 当每队均值）
 *   - 修正主队防守项（homeDefenseStr 用 homeStats.conceded）
 *   - 修正 Dixon-Coles ρ 方向（负值放大低分平局），只保留标准 4 项
 *   - 攻防状态改用「射正」(xG 代理) 计算，缺失时回退到进球
 *   - 支持 asOf 截止时间，回测无未来信息泄漏
 *   - 概率温度校准，参数从 docs/data/leagues.json 读取
 */

// ==============================
// 1. 工具函数
// ==============================
function factorial(n) {
    if (n <= 1) return 1;
    let r = 1;
    for (let i = 2; i <= n; i++) r *= i;
    return r;
}

function poissonPMF(k, lambda) {
    if (lambda < 0 || k < 0) return 0;
    return Math.pow(lambda, k) * Math.exp(-lambda) / factorial(k);
}

function isFinishedMatch(m) {
    return m && m.status === 'FINISHED' && m.score_home != null && m.score_away != null;
}

function clampXg(x) {
    return Math.max(0.3, Math.min(x, 5.0));
}

// 联赛基准默认值（样本不足 30 场时用；五大联赛历史均值）
const DEFAULT_BASELINE = {
    homeGoals: 1.55, awayGoals: 1.15,
    homeSot: 4.8, awaySot: 4.1,
    nGames: 0, nShotGames: 0,
};

// 温度校准：T<1 让概率更尖锐，T>1 让概率更平滑
function applyTemperature(probs, T) {
    if (!T || Math.abs(T - 1) < 1e-9) return probs;
    const q = probs.map(x => Math.pow(Math.max(x, 1e-9), 1.0 / T));
    const s = q.reduce((a, b) => a + b, 0);
    return q.map(x => x / s);
}

// ==============================
// 2. Poisson 预测器（含 Dixon-Coles 校正）
// ==============================
class PoissonPredictor {
    /**
     * @param {Object} options
     * @param {number} options.recentMatches - 近期场次数 (default: 10)
     * @param {number} options.halfLife - 指数衰减半衰期，单位：场 (default: 10)
     * @param {number} options.rho - Dixon-Coles ρ (default: -0.2，负值放大低分平局)
     */
    constructor(options = {}) {
        this.recentMatches = options.recentMatches || 10;
        this.halfLife = options.halfLife || 10;
        this.rho = options.rho != null ? options.rho : -0.2;
    }

    /**
     * 联赛基准：主/客场场均进球与场均射正（只用已完赛比赛）
     * @param {Array} matches
     */
    static calcBaseline(matches) {
        const fin = matches.filter(isFinishedMatch);
        if (fin.length < 30) {
            return { ...DEFAULT_BASELINE, nGames: fin.length };
        }
        let hg = 0, ag = 0, hs = 0, as_ = 0, ns = 0;
        for (const m of fin) {
            hg += m.score_home;
            ag += m.score_away;
            if (m.hst != null && m.ast != null) {
                hs += m.hst;
                as_ += m.ast;
                ns++;
            }
        }
        const n = fin.length;
        return {
            homeGoals: hg / n,
            awayGoals: ag / n,
            homeSot: ns >= 30 ? hs / ns : DEFAULT_BASELINE.homeSot,
            awaySot: ns >= 30 ? as_ / ns : DEFAULT_BASELINE.awaySot,
            nGames: n,
            nShotGames: ns,
        };
    }

    /**
     * 球队在该场地（主/客）的近期加权进球与射正
     * @returns {Object|null} null = 没有任何该场地历史
     */
    calcTeamStats(matches, teamId, venue) {
        const ms = matches.filter(m =>
            isFinishedMatch(m) && (venue === 'home' ? m.home_team_id === teamId : m.away_team_id === teamId));
        ms.sort((a, b) => (a.utc_date < b.utc_date ? -1 : a.utc_date > b.utc_date ? 1 : (a.id || 0) - (b.id || 0)));
        const recent = ms.slice(-this.recentMatches);
        if (!recent.length) return null;

        const decay = Math.log(2) / this.halfLife;
        const isHome = venue === 'home';
        let w = 0, scored = 0, conceded = 0;
        let sw = 0, sFor = 0, sAgainst = 0, shotGames = 0;
        for (let i = 0; i < recent.length; i++) {
            const m = recent[i];
            const weight = Math.exp(-decay * (recent.length - 1 - i));
            scored += weight * (isHome ? m.score_home : m.score_away);
            conceded += weight * (isHome ? m.score_away : m.score_home);
            w += weight;
            if (m.hst != null && m.ast != null) {
                sFor += weight * (isHome ? m.hst : m.ast);
                sAgainst += weight * (isHome ? m.ast : m.hst);
                sw += weight;
                shotGames++;
            }
        }
        const last = recent[recent.length - 1];
        return {
            scored: scored / w,
            conceded: conceded / w,
            shotsFor: shotGames > 0 ? sFor / sw : null,
            shotsAgainst: shotGames > 0 ? sAgainst / sw : null,
            shotGames,
            // 最近一场是否有射正数据（数据源当前是否还在提供射正）；没有则整队回退到进球模型
            latestHasShots: last.hst != null && last.ast != null,
            games: recent.length,
        };
    }

    /**
     * 标准 Dixon-Coles 校正（只修正 0-0 / 0-1 / 1-0 / 1-1 四个比分）
     * τ(0,0)=1-λμρ, τ(0,1)=1+λρ, τ(1,0)=1+μρ, τ(1,1)=1-ρ；ρ<0 时放大低分平局
     */
    dixonColesAdjust(scoreProbs, homeXg, awayXg, rho) {
        const adjusted = {};
        for (const [key, prob] of Object.entries(scoreProbs)) {
            const [h, a] = key.split('-').map(Number);
            let tau = 1.0;
            if (h <= 1 && a <= 1) {
                if (h === 0 && a === 0) tau = 1.0 - homeXg * awayXg * rho;
                else if (h === 0 && a === 1) tau = 1.0 + homeXg * rho;
                else if (h === 1 && a === 0) tau = 1.0 + awayXg * rho;
                else if (h === 1 && a === 1) tau = 1.0 - rho;
                tau = Math.max(tau, 0.01);
            }
            adjusted[key] = prob * tau;
        }
        return adjusted;
    }

    /**
     * 预测一场比赛
     * @param {number} homeTeamId
     * @param {number} awayTeamId
     * @param {Array} allMatches - 联赛所有比赛（内含 SCHEDULED 也可，自动忽略）
     * @param {Object} [options]
     * @param {string} [options.asOf] - 截止时间（只使用 utc_date < asOf 的比赛），默认全部
     * @param {number} [options.rho]
     * @param {Object} [options.baseline]
     */
    predictMatch(homeTeamId, awayTeamId, allMatches, options = {}) {
        const rho = options.rho != null ? options.rho : this.rho;
        const asOf = options.asOf || null;
        const usable = allMatches.filter(m => isFinishedMatch(m) && (!asOf || m.utc_date < asOf));
        const base = options.baseline || PoissonPredictor.calcBaseline(usable);

        const hStats = this.calcTeamStats(usable, homeTeamId, 'home');
        const aStats = this.calcTeamStats(usable, awayTeamId, 'away');

        // 缺失时回退到联赛基准
        const hThreat = hStats ? hStats.scored : base.homeGoals;
        const hDef = hStats ? hStats.conceded : base.awayGoals;
        const aThreat = aStats ? aStats.scored : base.awayGoals;
        const aDef = aStats ? aStats.conceded : base.homeGoals;

        // 进球模型：主队进球 = 主队主场进球 × 客队客场失球 ÷ 主场基准进球（客队同理）
        const homeXgGoal = clampXg(hThreat * aDef / base.homeGoals);
        const awayXgGoal = clampXg(aThreat * hDef / base.awayGoals);

        // 射正模型（xG 代理）：比分用射正比率，再换算回进球尺度
        const useShots = !!(hStats && aStats &&
            hStats.latestHasShots && aStats.latestHasShots &&
            hStats.shotGames >= 3 && aStats.shotGames >= 3 &&
            base.nShotGames >= 30 && base.homeSot > 0 && base.awaySot > 0);

        let homeXg, awayXg;
        if (useShots) {
            homeXg = clampXg(base.homeGoals * (hStats.shotsFor / base.homeSot) * (aStats.shotsAgainst / base.homeSot));
            awayXg = clampXg(base.awayGoals * (aStats.shotsFor / base.awaySot) * (hStats.shotsAgainst / base.awaySot));
        } else {
            homeXg = homeXgGoal;
            awayXg = awayXgGoal;
        }

        // Poisson 分布 → Dixon-Coles 校正 → 归一化
        const maxGoals = 10;
        const rawProbs = {};
        for (let h = 0; h <= maxGoals; h++) {
            for (let a = 0; a <= maxGoals; a++) {
                const prob = poissonPMF(h, homeXg) * poissonPMF(a, awayXg);
                if (prob > 0.0005) rawProbs[`${h}-${a}`] = prob;
            }
        }
        const adjustedProbs = this.dixonColesAdjust(rawProbs, homeXg, awayXg, rho);
        let totalProb = 0;
        for (const p of Object.values(adjustedProbs)) totalProb += p;
        if (totalProb > 0) {
            for (const key of Object.keys(adjustedProbs)) adjustedProbs[key] /= totalProb;
        }

        let homeWinProb = 0, drawProb = 0, awayWinProb = 0;
        let bestScore = '0-0', bestProb = 0;
        for (const [key, p] of Object.entries(adjustedProbs)) {
            const [h, a] = key.split('-').map(Number);
            if (h > a) homeWinProb += p;
            else if (h === a) drawProb += p;
            else awayWinProb += p;
            if (p > bestProb) { bestProb = p; bestScore = key; }
        }
        // bestScore 可能来自被过滤掉的极低概率比分，这里确保列表包含它
        const sortedScores = Object.entries(adjustedProbs)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([key, p]) => {
                const [h, a] = key.split('-').map(Number);
                return { home: h, away: a, probability: Math.round(p * 10000) / 10000 };
            });
        const [predH, predA] = bestScore.split('-').map(Number);

        return {
            homeWinProb: Math.round(homeWinProb * 10000) / 10000,
            drawProb: Math.round(drawProb * 10000) / 10000,
            awayWinProb: Math.round(awayWinProb * 10000) / 10000,
            predictedHomeScore: predH,
            predictedAwayScore: predA,
            homeXg: Math.round(homeXg * 100) / 100,
            awayXg: Math.round(awayXg * 100) / 100,
            xgMode: useShots ? 'shots' : 'goals',
            scoreProbabilities: sortedScores,
            model: 'poisson_v3',
            baseline: base,
            homeStats: hStats ? {
                scored: Math.round(hStats.scored * 100) / 100,
                conceded: Math.round(hStats.conceded * 100) / 100,
                shotsFor: hStats.shotsFor != null ? Math.round(hStats.shotsFor * 100) / 100 : null,
                shotsAgainst: hStats.shotsAgainst != null ? Math.round(hStats.shotsAgainst * 100) / 100 : null,
                shotGames: hStats.shotGames,
                games: hStats.games,
            } : null,
            awayStats: aStats ? {
                scored: Math.round(aStats.scored * 100) / 100,
                conceded: Math.round(aStats.conceded * 100) / 100,
                shotsFor: aStats.shotsFor != null ? Math.round(aStats.shotsFor * 100) / 100 : null,
                shotsAgainst: aStats.shotsAgainst != null ? Math.round(aStats.shotsAgainst * 100) / 100 : null,
                shotGames: aStats.shotGames,
                games: aStats.games,
            } : null,
        };
    }
}

// ==============================
// 2b. 市场优先：赔率去水 + 由 1x2 概率反推泊松参数（市场隐含比分）
// ==============================
// 优先级：Pinnacle 收盘 → 市场平均收盘 → Pinnacle 开盘 → 市场平均开盘
//        → 实时 Pinnacle → 实时市场平均（未开赛比赛的当前赔率，由 tools/fetch_upcoming_odds.py 写入）
const MARKET_SOURCES = [
    { key: 'pin_c', label: 'Pinnacle 收盘赔率', h: 'pin_c_h', d: 'pin_c_d', a: 'pin_c_a' },
    { key: 'avg_c', label: '市场平均收盘赔率', h: 'odds_c_h', d: 'odds_c_d', a: 'odds_c_a' },
    { key: 'pin_o', label: 'Pinnacle 开盘赔率', h: 'pin_h', d: 'pin_d', a: 'pin_a' },
    { key: 'avg_o', label: '市场平均开盘赔率', h: 'odds_h', d: 'odds_d', a: 'odds_a' },
    { key: 'live_pin', label: 'Pinnacle 实时赔率', h: 'live_pin_h', d: 'live_pin_d', a: 'live_pin_a', updated: 'live_updated' },
    { key: 'live_avg', label: '市场平均实时赔率', h: 'live_avg_h', d: 'live_avg_d', a: 'live_avg_a', updated: 'live_updated' },
];

const MarketOdds = {
    /** 比例法去水：返回三项归一化概率 */
    fairProbs(h, d, a) {
        const inv = [h, d, a].map(o => (o > 0 ? 1 / o : 0));
        const s = inv[0] + inv[1] + inv[2];
        return s > 0 ? inv.map(x => x / s) : null;
    },
    /** 从一场比赛记录（含赔率字段）按优先级取市场赔率 */
    fromMatch(match) {
        if (!match) return null;
        for (const src of MARKET_SOURCES) {
            const h = match[src.h], d = match[src.d], a = match[src.a];
            if (h > 1 && d > 1 && a > 1) {
                const probs = this.fairProbs(h, d, a);
                if (!probs) continue;
                return {
                    source: src.key, label: src.label, type: 'market',
                    odds: [h, d, a], probs,
                    overround: 1 / h + 1 / d + 1 / a,
                    updated: src.updated ? (match[src.updated] || null) : null,
                };
            }
        }
        return null;
    },
    /** 用户输入的赔率（去水后作为市场概率） */
    fromUserOdds(h, d, a) {
        if (!(h > 1 && d > 1 && a > 1)) return null;
        const probs = this.fairProbs(h, d, a);
        if (!probs) return null;
        return {
            source: 'user', label: '你输入的赔率（去水）', type: 'market',
            odds: [h, d, a], probs,
            overround: 1 / h + 1 / d + 1 / a,
        };
    },
};

/** 给定 (λ主, λ客, ρ) 生成 Dixon-Coles 比分分布与胜平负概率 */
function buildScoreGrid(homeXg, awayXg, rho, maxGoals = 10) {
    const adj = {};
    let total = 0;
    for (let h = 0; h <= maxGoals; h++) {
        for (let a = 0; a <= maxGoals; a++) {
            let p = poissonPMF(h, homeXg) * poissonPMF(a, awayXg);
            if (p <= 0.0005) continue;
            let tau = 1.0;
            if (h <= 1 && a <= 1) {
                if (h === 0 && a === 0) tau = 1.0 - homeXg * awayXg * rho;
                else if (h === 0 && a === 1) tau = 1.0 + homeXg * rho;
                else if (h === 1 && a === 0) tau = 1.0 + awayXg * rho;
                else tau = 1.0 - rho;
                tau = Math.max(tau, 0.01);
            }
            p *= tau;
            adj[`${h}-${a}`] = p;
            total += p;
        }
    }
    let hw = 0, dr = 0, aw = 0, bestScore = '0-0', bestProb = 0;
    for (const [key, q] of Object.entries(adj)) {
        const p = total > 0 ? q / total : 0;
        const [h, a] = key.split('-').map(Number);
        if (h > a) hw += p; else if (h === a) dr += p; else aw += p;
        if (p > bestProb) { bestProb = p; bestScore = key; }
    }
    const sortedScores = Object.entries(adj)
        .sort((x, y) => y[1] - x[1])
        .slice(0, 10)
        .map(([key, q]) => {
            const [h, a] = key.split('-').map(Number);
            return { home: h, away: a, probability: total > 0 ? Math.round((q / total) * 10000) / 10000 : 0 };
        });
    const [predH, predA] = bestScore.split('-').map(Number);
    return { homeWinProb: hw, drawProb: dr, awayWinProb: aw, predictedHomeScore: predH, predictedAwayScore: predA, scoreProbabilities: sortedScores };
}

/** 全量 Dixon-Coles 网格（不截断任何格子），用于联合约束拟合；返回归一化后的 Float64Array */
function buildFullScoreGrid(homeXg, awayXg, rho, maxGoals = 10) {
    const n = maxGoals + 1;
    const g = new Float64Array(n * n);
    let total = 0;
    for (let h = 0; h <= maxGoals; h++) {
        for (let a = 0; a <= maxGoals; a++) {
            let p = poissonPMF(h, homeXg) * poissonPMF(a, awayXg);
            if (h <= 1 && a <= 1) {
                let tau;
                if (h === 0 && a === 0) tau = 1 - homeXg * awayXg * rho;
                else if (h === 0 && a === 1) tau = 1 + homeXg * rho;
                else if (h === 1 && a === 0) tau = 1 + awayXg * rho;
                else tau = 1 - rho;
                tau = Math.max(tau, 0.01);
                p *= tau;
            }
            g[h * n + a] = p;
            total += p;
        }
    }
    if (total > 0) for (let i = 0; i < g.length; i++) g[i] /= total;
    return g;
}

/** 从全量网格汇总：胜平负概率 + 总进球数分布 */
function summarizeFullGrid(g, maxGoals = 10) {
    const n = maxGoals + 1;
    const goals = new Float64Array(2 * maxGoals + 1);
    let hw = 0, dr = 0, aw = 0;
    for (let h = 0; h <= maxGoals; h++) {
        for (let a = 0; a <= maxGoals; a++) {
            const p = g[h * n + a];
            if (h > a) hw += p; else if (h === a) dr += p; else aw += p;
            goals[h + a] += p;
        }
    }
    return { hw, dr, aw, goals };
}

/** 大小球：Over 在盘口线 line 上的「等效赢盘比例」（走盘算 0.5，四分之一盘拆两半取平均） */
function overCoverProb(goals, line) {
    const winAt = (l) => {
        let win = 0;
        for (let k = 0; k < goals.length; k++) {
            if (k > l + 1e-9) win += goals[k];
            else if (Math.abs(k - l) < 1e-9) win += 0.5 * goals[k];
        }
        return win;
    };
    const q = Math.round(line * 4);
    if (Math.abs(q % 2) === 1) return 0.5 * (winAt(line - 0.25) + winAt(line + 0.25));
    return winAt(line);
}

/** 亚盘：主队让球线 line（负=让球，正=受让）下的等效赢盘比例（走盘 0.5，四分之一盘拆两半） */
function ahCoverProb(g, line, maxGoals = 10) {
    const n = maxGoals + 1;
    const one = (l) => {
        let s = 0;
        for (let h = 0; h <= maxGoals; h++) {
            for (let a = 0; a <= maxGoals; a++) {
                const d = h - a + l;
                if (d > 1e-9) s += g[h * n + a];
                else if (Math.abs(d) < 1e-9) s += 0.5 * g[h * n + a];
            }
        }
        return s;
    };
    const q = Math.round(line * 4);
    if (Math.abs(q % 2) === 1) return 0.5 * (one(line - 0.25) + one(line + 0.25));
    return one(line);
}

/**
 * 亚盘（让球盘）：主队让球线 line 下主队赢盘 / 客队赢盘 / 走盘的真实概率。
 * 四分之一盘拆两半取平均（无走盘）。line 为负表示主队让球（如 -1 主让 1 球），正表示主队受让。
 */
function ahResultProbs(g, line, maxGoals = 10) {
    const n = maxGoals + 1;
    const one = (l) => {
        let ph = 0, pa = 0, pp = 0;
        for (let h = 0; h <= maxGoals; h++) {
            for (let a = 0; a <= maxGoals; a++) {
                const d = h - a + l;
                const p = g[h * n + a];
                if (d > 1e-9) ph += p;
                else if (d < -1e-9) pa += p;
                else pp += p;
            }
        }
        return { ph, pa, pp };
    };
    const q = Math.round(line * 4);
    if (Math.abs(q % 2) === 1) {
        const x = one(line - 0.25), y = one(line + 0.25);
        return { pH: (x.ph + y.ph) / 2, pA: (x.pa + y.pa) / 2, pPush: (x.pp + y.pp) / 2 };
    }
    const r = one(line);
    return { pH: r.ph, pA: r.pa, pPush: r.pp };
}
/** 由 (λ主, λ客, ρ) 直接算任意让球线下的赢盘概率 */
function ahProbsFromXg(homeXg, awayXg, rho, line) {
    return ahResultProbs(buildFullScoreGrid(homeXg, awayXg, rho), line);
}

/**
 * 联合约束反解 (λ主, λ客)：1x2 两个概率 + 可选的大小球 / 亚盘约束，
 * 用 Gauss-Newton 最小化加权残差平方和（2 个未知数、2~4 个方程）。
 * targets: [{ kind: 'hw'|'draw'|'away'|'over'|'ah', target, weight, line? }]
 */
function fitXgJoint(targets, rho) {
    let lh = 1.45, la = 1.15;
    const eps = 1e-4;
    const residuals = (x, y) => {
        const g = buildFullScoreGrid(x, y, rho);
        const s = summarizeFullGrid(g);
        return targets.map(tg => {
            let val;
            if (tg.kind === 'hw') val = s.hw;
            else if (tg.kind === 'draw') val = s.dr;
            else if (tg.kind === 'away') val = s.aw;
            else if (tg.kind === 'over') val = overCoverProb(s.goals, tg.line);
            else val = ahCoverProb(g, tg.line);
            return tg.weight * (val - tg.target);
        });
    };
    for (let iter = 0; iter < 60; iter++) {
        const r = residuals(lh, la);
        const rh = residuals(lh + eps, la), ra = residuals(lh, la + eps);
        let a00 = 0, a01 = 0, a11 = 0, b0 = 0, b1 = 0;
        for (let i = 0; i < r.length; i++) {
            const j0 = (rh[i] - r[i]) / eps, j1 = (ra[i] - r[i]) / eps;
            a00 += j0 * j0; a01 += j0 * j1; a11 += j1 * j1;
            b0 += j0 * r[i]; b1 += j1 * r[i];
        }
        const det = a00 * a11 - a01 * a01;
        if (Math.abs(det) < 1e-14) break;
        const d0 = (a11 * b0 - a01 * b1) / det;
        const d1 = (-a01 * b0 + a00 * b1) / det;
        const s0 = Math.max(-0.5, Math.min(0.5, d0));
        const s1 = Math.max(-0.5, Math.min(0.5, d1));
        lh = Math.min(Math.max(lh - s0, 0.08), 6.0);
        la = Math.min(Math.max(la - s1, 0.08), 6.0);
        if (Math.abs(s0) < 1e-7 && Math.abs(s1) < 1e-7) break;
    }
    return [lh, la];
}

/** 由市场 1x2 概率反解 (λ主, λ客)：2 个未知数、2 个独立方程，牛顿法数值求导 */
function fitXgToProbs(target, rho) {
    let lh = 1.45, la = 1.15;
    const eps = 1e-4;
    const f = (x, y) => { const g = buildScoreGrid(x, y, rho); return [g.homeWinProb, g.drawProb, g.awayWinProb]; };
    for (let iter = 0; iter < 60; iter++) {
        const cur = f(lh, la);
        const e0 = cur[0] - target[0], e1 = cur[1] - target[1];
        if (Math.abs(e0) < 1e-6 && Math.abs(e1) < 1e-6) break;
        const fh = f(lh + eps, la), fa = f(lh, la + eps);
        const j00 = (fh[0] - cur[0]) / eps, j01 = (fa[0] - cur[0]) / eps;
        const j10 = (fh[1] - cur[1]) / eps, j11 = (fa[1] - cur[1]) / eps;
        const det = j00 * j11 - j01 * j10;
        if (Math.abs(det) < 1e-12) break;
        const dlh = (j11 * e0 - j01 * e1) / det;
        const dla = (-j10 * e0 + j00 * e1) / det;
        lh = Math.min(Math.max(lh - 0.8 * Math.max(-0.6, Math.min(0.6, dlh)), 0.12), 6.0);
        la = Math.min(Math.max(la - 0.8 * Math.max(-0.6, Math.min(0.6, dla)), 0.12), 6.0);
    }
    return [lh, la];
}

/** 从比赛记录中提取与所选 1x2 来源对应的大小球 / 亚盘约束（去水后作为联合反解目标） */
function marketConstraints(match, sourceKey) {
    if (!match) return null;
    const isLive = sourceKey === 'live_pin' || sourceKey === 'live_avg' || sourceKey === 'user';
    const isClose = sourceKey === 'pin_c' || sourceKey === 'avg_c';
    let ouLine, ouOver, ouUnder, ahLine, ahHome, ahAway;
    if (isLive) {
        ouLine = match.live_ou_line; ouOver = match.live_ou_over; ouUnder = match.live_ou_under;
        ahLine = match.live_ah_line; ahHome = match.live_ah_home; ahAway = match.live_ah_away;
    } else if (isClose) {
        ouLine = 2.5; ouOver = match.ou_c_over; ouUnder = match.ou_c_under;
        ahLine = match.ah_c_line; ahHome = match.ah_c_h; ahAway = match.ah_c_a;
    } else {
        ouLine = 2.5; ouOver = match.ou_over; ouUnder = match.ou_under;
        ahLine = match.ah_line; ahHome = match.ah_h; ahAway = match.ah_a;
    }
    const fair2 = (x, y) => {
        if (!(x > 1) || !(y > 1)) return null;
        const ix = 1 / x, iy = 1 / y;
        return ix / (ix + iy);
    };
    const out = {};
    const pOver = fair2(ouOver, ouUnder);
    if (pOver != null && Number.isFinite(ouLine) && ouLine > 0 && ouLine <= 6 && pOver > 0.02 && pOver < 0.98) {
        out.over = { line: ouLine, prob: pOver, weight: 1 };
    }
    const pAH = fair2(ahHome, ahAway);
    if (pAH != null && Number.isFinite(ahLine) && Math.abs(ahLine) <= 5 && pAH > 0.02 && pAH < 0.98) {
        out.ah = { line: ahLine, prob: pAH, weight: 1 };
    }
    return (out.over || out.ah) ? out : null;
}

/**
 * 市场隐含的泊松结果：胜平负概率直接用市场去水概率；
 * 比分分布 / 隐含 xG 由 1x2（+ 可选大小球 / 亚盘约束）反解出的 λ 生成。
 * constraints: { over: {line, prob, weight}, ah: {line, prob, weight} }，没有时退化为仅 1x2 反解
 */
function marketImpliedResult(probs, rho, constraints) {
    const targets = [
        { kind: 'hw', target: probs[0], weight: 1 },
        { kind: 'draw', target: probs[1], weight: 1 },
    ];
    const used = [];
    if (constraints && constraints.over) {
        targets.push({ kind: 'over', line: constraints.over.line, target: constraints.over.prob, weight: constraints.over.weight || 1 });
        used.push('ou');
    }
    if (constraints && constraints.ah) {
        targets.push({ kind: 'ah', line: constraints.ah.line, target: constraints.ah.prob, weight: constraints.ah.weight || 1 });
        used.push('ah');
    }
    let lh, la;
    if (used.length) [lh, la] = fitXgJoint(targets, rho);
    else [lh, la] = fitXgToProbs(probs, rho);
    const grid = buildScoreGrid(lh, la, rho);
    // 拟合后各约束的达成情况（用全量网格评估，与拟合口径一致）
    const full = buildFullScoreGrid(lh, la, rho);
    const summary = summarizeFullGrid(full);
    const fitConstraints = [];
    if (constraints && constraints.over) {
        fitConstraints.push({
            kind: 'ou', line: constraints.over.line,
            target: Math.round(constraints.over.prob * 10000) / 10000,
            fitted: Math.round(overCoverProb(summary.goals, constraints.over.line) * 10000) / 10000,
        });
    }
    if (constraints && constraints.ah) {
        fitConstraints.push({
            kind: 'ah', line: constraints.ah.line,
            target: Math.round(constraints.ah.prob * 10000) / 10000,
            fitted: Math.round(ahCoverProb(full, constraints.ah.line) * 10000) / 10000,
        });
    }
    return {
        homeWinProb: Math.round(probs[0] * 10000) / 10000,
        drawProb: Math.round(probs[1] * 10000) / 10000,
        awayWinProb: Math.round(probs[2] * 10000) / 10000,
        predictedHomeScore: grid.predictedHomeScore,
        predictedAwayScore: grid.predictedAwayScore,
        homeXg: Math.round(lh * 100) / 100,
        awayXg: Math.round(la * 100) / 100,
        xgMode: 'market',
        scoreProbabilities: grid.scoreProbabilities,
        model: 'market_implied_poisson',
        xgFit: {
            method: used.length ? `1x2+${used.join('+')}` : '1x2',
            constraints: fitConstraints,
        },
    };
}

// ==============================
// 3. Elo 评分系统
// ==============================
class EloRating {
    constructor(options = {}) {
        this.kFactor = options.kFactor || 32;
        this.homeAdvantage = options.homeAdvantage || 100;
        this.initialRating = options.initialRating || 1500;
    }

    expectedScore(ratingA, ratingB) {
        return 1.0 / (1.0 + Math.pow(10, (ratingB - ratingA) / 400.0));
    }

    /**
     * 更新 Elo 评分
     * @returns {{ newHome: number, newAway: number }}
     */
    updateRatings(homeRating, awayRating, homeScore, awayScore) {
        const homeEffective = homeRating + this.homeAdvantage;
        const expectedHome = this.expectedScore(homeEffective, awayRating);
        const expectedAway = 1.0 - expectedHome;

        let actualHome, actualAway;
        if (homeScore > awayScore) { actualHome = 1.0; actualAway = 0.0; }
        else if (homeScore < awayScore) { actualHome = 0.0; actualAway = 1.0; }
        else { actualHome = 0.5; actualAway = 0.5; }

        const goalDiff = Math.abs(homeScore - awayScore);
        let goalFactor = 1.0;
        if (goalDiff >= 3) goalFactor = 1.5;
        else if (goalDiff >= 2) goalFactor = 1.25;

        return {
            newHome: homeRating + this.kFactor * goalFactor * (actualHome - expectedHome),
            newAway: awayRating + this.kFactor * goalFactor * (actualAway - expectedAway),
        };
    }

    /**
     * 基于 Elo 预测比赛概率
     */
    predictMatchProbs(homeRating, awayRating) {
        const homeEffective = homeRating + this.homeAdvantage;
        const expectedHome = this.expectedScore(homeEffective, awayRating);
        const expectedAway = 1.0 - expectedHome;

        const ratingDiff = Math.abs(homeEffective - awayRating);
        const drawBase = 0.34 * Math.exp(-ratingDiff / 400.0);

        let homeWin = expectedHome * (1.0 - drawBase) + drawBase * 0.5;
        let awayWin = expectedAway * (1.0 - drawBase) + drawBase * 0.5;
        const drawProb = drawBase;

        const total = homeWin + drawProb + awayWin;
        return {
            homeWinProb: Math.round((homeWin / total) * 10000) / 10000,
            drawProb: Math.round((drawProb / total) * 10000) / 10000,
            awayWinProb: Math.round((awayWin / total) * 10000) / 10000,
        };
    }

    /**
     * 批量计算所有球队 Elo 评分
     */
    recalculateAll(matches, initialRatings = {}) {
        const ratings = { ...initialRatings };
        const finished = matches
            .filter(isFinishedMatch)
            .sort((a, b) => (a.utc_date < b.utc_date ? -1 : a.utc_date > b.utc_date ? 1 : (a.id || 0) - (b.id || 0)));
        for (const m of finished) {
            const hRating = ratings[m.home_team_id] != null ? ratings[m.home_team_id] : this.initialRating;
            const aRating = ratings[m.away_team_id] != null ? ratings[m.away_team_id] : this.initialRating;
            const { newHome, newAway } = this.updateRatings(hRating, aRating, m.score_home, m.score_away);
            ratings[m.home_team_id] = newHome;
            ratings[m.away_team_id] = newAway;
        }
        return ratings;
    }
}

// ==============================
// 4. 融合预测服务 (Poisson + Elo)
// ==============================
class PredictionService {
    /**
     * @param {Object} options
     * @param {Object} options.leagueParams - 来自 leagues.json 的参数，{ [leagueId]: {...} }
     */
    constructor(options = {}) {
        this.leagueParams = options.leagueParams || {};
        this.defaultEloHomeAdv = options.defaultEloHomeAdv != null ? options.defaultEloHomeAdv : 100;
        this.defaultRho = options.defaultRho != null ? options.defaultRho : -0.2;
        this.defaultPoissonWeight = options.defaultPoissonWeight != null ? options.defaultPoissonWeight : 0.5;
        this.defaultFallbackWeight = options.defaultFallbackWeight != null ? options.defaultFallbackWeight : 0.25;
        this.defaultTemperature = options.defaultTemperature != null ? options.defaultTemperature : 1.0;
    }

    _getLeagueParams(leagueId) {
        return this.leagueParams[leagueId] || {};
    }

    /**
     * 综合预测
     * @param {Object} data
     * @param {number} data.homeTeamId
     * @param {number} data.awayTeamId
     * @param {number} data.homeElo
     * @param {number} data.awayElo
     * @param {number} data.leagueId
     * @param {Array} data.matches - 该联赛所有比赛
     * @param {string} [data.asOf] - 截止日期（回测用）
     */
    predict(data) {
        const lp = this._getLeagueParams(data.leagueId);
        const eloHfa = lp.elo_home_advantage != null ? lp.elo_home_advantage : this.defaultEloHomeAdv;
        const rho = lp.dixon_coles_rho != null ? lp.dixon_coles_rho : this.defaultRho;
        const pw = lp.poisson_weight != null ? lp.poisson_weight : this.defaultPoissonWeight;
        const fw = lp.poisson_fallback_weight != null ? lp.poisson_fallback_weight : this.defaultFallbackWeight;
        const T = lp.temperature != null ? lp.temperature : this.defaultTemperature;

        // Poisson（射正模型；射正缺失时自动回退到进球模型）
        const poissonPred = new PoissonPredictor({
            recentMatches: lp.recent_matches || 10,
            halfLife: lp.half_life || 10,
            rho,
        });
        const poissonResult = poissonPred.predictMatch(
            data.homeTeamId, data.awayTeamId, data.matches, { rho, asOf: data.asOf }
        );

        // Elo
        const eloPred = new EloRating({ homeAdvantage: eloHfa });
        const eloResult = eloPred.predictMatchProbs(data.homeElo, data.awayElo);

        // 模型融合：射正可用时泊松占 poisson_weight；射正缺失时（如 2026-27）泊松只占 fallback_weight
        const poissonWeight = poissonResult.xgMode === 'shots' ? pw : fw;
        const eloWeight = 1.0 - poissonWeight;
        let blended = [
            poissonResult.homeWinProb * poissonWeight + eloResult.homeWinProb * eloWeight,
            poissonResult.drawProb * poissonWeight + eloResult.drawProb * eloWeight,
            poissonResult.awayWinProb * poissonWeight + eloResult.awayWinProb * eloWeight,
        ];
        let t = blended[0] + blended[1] + blended[2];
        if (t > 0) blended = blended.map(x => x / t);
        // 温度校准
        blended = applyTemperature(blended, T);
        const [modelHomeWin, modelDraw, modelAwayWin] = blended;

        // ---------- 市场优先 ----------
        // 优先级：收盘 Pinnacle → 收盘 Avg → 开盘 Pinnacle → 开盘 Avg → 用户输入赔率 → 模型兜底
        let market = data.match ? MarketOdds.fromMatch(data.match) : null;
        if (!market && data.userOdds) {
            market = MarketOdds.fromUserOdds(data.userOdds.home, data.userOdds.draw, data.userOdds.away);
        }

        let finalProbs = [modelHomeWin, modelDraw, modelAwayWin];
        let finalPoisson = poissonResult;
        let predictionSource;
        if (market) {
            finalProbs = market.probs.slice();
            // 若赛程/实时明细里带同口径的大小球、亚盘赔率，联合约束 λ（只影响隐含 xG / 比分分布，胜平负仍用市场 1x2 去水概率）
            const constraints = marketConstraints(data.match, market.source);
            finalPoisson = marketImpliedResult(market.probs, rho, constraints);
            predictionSource = {
                type: 'market', key: market.source, label: market.label,
                odds: market.odds, overround: Math.round(market.overround * 10000) / 10000,
                updated: market.updated || null,
            };
        } else {
            predictionSource = {
                type: 'model', key: 'model',
                label: poissonResult.xgMode === 'shots' ? '射正泊松 + Elo 模型' : '进球泊松回退 + Elo 模型',
                odds: null, overround: null,
            };
        }
        const [homeWin, draw, awayWin] = finalProbs;

        let predictedOutcome = 'DRAW';
        if (homeWin > draw && homeWin > awayWin) predictedOutcome = 'HOME';
        else if (awayWin > homeWin && awayWin > draw) predictedOutcome = 'AWAY';

        // "置信度" = 最终概率中的最大值
        const maxProb = Math.max(homeWin, draw, awayWin);
        const confidence = Math.round(maxProb * 1000) / 10;

        return {
            homeWinProb: Math.round(homeWin * 10000) / 10000,
            drawProb: Math.round(draw * 10000) / 10000,
            awayWinProb: Math.round(awayWin * 10000) / 10000,
            predictedHomeScore: finalPoisson.predictedHomeScore,
            predictedAwayScore: finalPoisson.predictedAwayScore,
            predictedOutcome,
            confidence,
            predictionSource,
            market,
            poissonResult: finalPoisson,
            modelPoissonResult: poissonResult,
            modelResult: {
                homeWinProb: Math.round(modelHomeWin * 10000) / 10000,
                drawProb: Math.round(modelDraw * 10000) / 10000,
                awayWinProb: Math.round(modelAwayWin * 10000) / 10000,
                predictedHomeScore: poissonResult.predictedHomeScore,
                predictedAwayScore: poissonResult.predictedAwayScore,
                xgMode: poissonResult.xgMode,
            },
            eloResult,
            baseline: poissonResult.baseline,
            modelWeights: { poisson: poissonWeight, elo: eloWeight },
            leagueParams: {
                eloHomeAdv: eloHfa,
                dixonColesRho: rho,
                poissonWeight,
                poissonWeightFull: pw,
                fallbackWeight: fw,
                temperature: T,
            },
        };
    }
}

// ==============================
// 5. 赔率分析工具（全部先去水）
// ==============================
const OddsUtils = {
    impliedProb(odds) { return odds > 0 ? 1 / odds : 0; },

    /** 去水后的市场隐含概率（三项之和 = 1） */
    fairProbs(homeOdds, drawOdds, awayOdds) {
        const inv = [homeOdds, drawOdds, awayOdds].map(o => (o > 0 ? 1 / o : 0));
        const s = inv[0] + inv[1] + inv[2];
        return s > 0 ? inv.map(x => x / s) : [0, 0, 0];
    },

    valueRatio(modelProb, impliedProb) {
        return impliedProb > 0 ? modelProb / impliedProb : 0;
    },

    kellyFraction(b, p, factor = 0.25) {
        const q = 1 - p;
        const f = b > 0 ? (b * p - q) / b : 0;
        return Math.max(0, Math.min(f, 1)) * factor;
    },

    expectedValue(odds, prob) {
        return odds * prob - 1;
    },
};

// ==============================
// 6. 积分榜计算
// ==============================
function calcStandings(matches) {
    const stats = {};
    const finished = matches.filter(isFinishedMatch);
    for (const m of finished) {
        for (const { teamId, teamName, gf, ga } of [
            { teamId: m.home_team_id, teamName: m.home_team_name, gf: m.score_home, ga: m.score_away },
            { teamId: m.away_team_id, teamName: m.away_team_name, gf: m.score_away, ga: m.score_home },
        ]) {
            if (!stats[teamId]) {
                stats[teamId] = { teamId, teamName: teamName || `Team ${teamId}`, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, pts: 0 };
            }
            const s = stats[teamId];
            s.played++;
            s.gf += gf;
            s.ga += ga;
            if (gf > ga) { s.won++; s.pts += 3; }
            else if (gf < ga) s.lost++;
            else { s.drawn++; s.pts += 1; }
        }
    }
    return Object.values(stats).sort((a, b) => {
        if (b.pts !== a.pts) return b.pts - a.pts;
        const gdA = a.gf - a.ga, gdB = b.gf - b.ga;
        if (gdB !== gdA) return gdB - gdA;
        return b.gf - a.gf;
    }).map((s, i) => ({ ...s, position: i + 1, gd: s.gf - s.ga }));
}
