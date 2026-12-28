#!/usr/bin/env node
/**
 * 更新技能内的引擎与数据（models.js / app.js / 各联赛赛程与赔率 / 球队名表）。
 *
 * 用法：
 *   node scripts/update_data.js                 # 从 GitHub 仓库拉取最新（默认，优先 raw.githubusercontent，失败自动换 jsDelivr）
 *   node scripts/update_data.js --repo-dir DIR   # 从本地的 football-analysis 仓库复制（docs/ 目录）
 *   node scripts/update_data.js --check         # 只检查当前数据版本与文件完整性，不下载
 *
 * 说明：只使用 Node 内置模块，无需 npm install；Linux / Windows / macOS 通用。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const SKILL_DIR = path.join(__dirname, '..');
const ENGINE = path.join(SKILL_DIR, 'engine');
const DATA_DIR = path.join(ENGINE, 'data');
const JS_DIR = path.join(ENGINE, 'js');
const META_FILE = path.join(DATA_DIR, '_meta.json');

const REPO = 'Yiminshuixing/football-analysis';
const MIRRORS = [
    `https://raw.githubusercontent.com/${REPO}/main/`,
    `https://cdn.jsdelivr.net/gh/${REPO}@main/`,
];
const SMALL_FILES = [
    ['data/leagues.json', 'data'],
    ['data/teams.json', 'data'],
    ['data/team_names.json', 'data'],
    ['data/odds_aliases.json', 'data'],
    ['data/odds_config.json', 'data'],
    ['js/models.js', 'js'],
    ['js/app.js', 'js'],
];

function log(...a) { console.log(...a); }

function httpGetCurl(url, timeoutSec) {
    // 兜底：https.get 不读取 HTTPS_PROXY；检测到代理/直连失败时用系统 curl（若存在）
    return execFileSync('curl', ['-sSL', '--max-time', String(timeoutSec), url],
        { maxBuffer: 64 * 1024 * 1024, timeout: (timeoutSec + 5) * 1000 });
}
function httpGetDirect(url, timeoutMs = 60000, depth = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'ticai-batch-skill' } }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 5) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                resolve(httpGetDirect(next, timeoutMs, depth + 1));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode} ${url}`));
                return;
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('timeout', () => req.destroy(new Error(`timeout ${url}`)));
        req.on('error', reject);
    });
}

async function httpGet(url, timeoutMs = 60000) {
    const hasProxy = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy);
    if (hasProxy) {
        try { return httpGetCurl(url, Math.ceil(timeoutMs / 1000)); } catch (e) { /* 再试直连 */ }
    }
    try { return await httpGetDirect(url, timeoutMs); }
    catch (e) {
        try { return httpGetCurl(url, Math.ceil(timeoutMs / 1000)); }
        catch (e2) { throw e; }
    }
}
async function fetchFromMirrors(relPath, tries = MIRRORS.length) {
    let lastErr;
    for (let i = 0; i < tries && i < MIRRORS.length; i++) {
        const url = MIRRORS[i] + relPath;
        try { return await httpGet(url); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('download failed');
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function writeJson(p, obj) { fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n'); }

async function updateFromRepo(repoDir) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(JS_DIR, { recursive: true });
    const docs = path.join(repoDir, 'docs');
    if (!fs.existsSync(path.join(docs, 'js', 'app.js'))) throw new Error(`不是有效的仓库目录：${docs}/js/app.js 不存在`);
    let n = 0;
    for (const [rel, dir] of SMALL_FILES) {
        const src = path.join(docs, rel);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(ENGINE, dir, path.basename(rel));
        fs.copyFileSync(src, dst); n++;
    }
    const leagues = readJson(path.join(DATA_DIR, 'leagues.json'));
    for (const lg of leagues) {
        const f = `matches_${lg.id}.json`;
        const src = path.join(docs, 'data', f);
        if (!fs.existsSync(src)) { log(`  ⚠️ 仓库缺 ${f}，跳过`); continue; }
        fs.copyFileSync(src, path.join(DATA_DIR, f)); n++;
    }
    writeJson(META_FILE, { updated_at: new Date().toISOString(), source: `repo:${repoDir}`, files: n });
    log(`✅ 已从本地仓库同步 ${n} 个文件 → ${ENGINE}`);
}

async function updateFromGithub() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(JS_DIR, { recursive: true });
    log('⏳ 正在从 GitHub 拉取最新引擎与数据...');
    let n = 0;
    for (const [rel, dir] of SMALL_FILES) {
        const buf = await fetchFromMirrors(rel);
        fs.writeFileSync(path.join(ENGINE, dir, path.basename(rel)), buf);
        n++;
    }
    const leagues = readJson(path.join(DATA_DIR, 'leagues.json'));
    for (const lg of leagues) {
        const rel = `data/matches_${lg.id}.json`;
        const buf = await fetchFromMirrors(rel);
        fs.writeFileSync(path.join(DATA_DIR, `matches_${lg.id}.json`), buf);
        log(`  ✓ matches_${lg.id}.json（${(buf.length / 1024).toFixed(0)} KB）`);
        n++;
    }
    writeJson(META_FILE, { updated_at: new Date().toISOString(), source: MIRRORS[0], files: n });
    log(`✅ 已更新 ${n} 个文件 → ${ENGINE}`);
}

function check() {
    const leaguesFile = path.join(DATA_DIR, 'leagues.json');
    if (!fs.existsSync(leaguesFile)) { log('❌ 缺少 engine/data/leagues.json，请先运行 node scripts/update_data.js'); process.exitCode = 1; return; }
    const leagues = readJson(leaguesFile);
    let okCount = 0;
    for (const lg of leagues) {
        const f = path.join(DATA_DIR, `matches_${lg.id}.json`);
        if (!fs.existsSync(f)) { log(`  ❌ 缺 matches_${lg.id}.json（联赛 ${lg.id} ${lg.name}）`); continue; }
        try {
            const ms = readJson(f);
            const up = ms.filter(m => m.status !== 'FINISHED').length;
            log(`  ✓ 联赛 ${lg.id} ${lg.code || lg.name}: ${ms.length} 场，其中未赛 ${up} 场`);
            okCount++;
        } catch (e) { log(`  ❌ matches_${lg.id}.json 解析失败：${e.message}`); }
    }
    for (const f of ['models.js', 'app.js']) {
        if (!fs.existsSync(path.join(JS_DIR, f))) { log(`  ❌ 缺 engine/js/${f}`); process.exitCode = 1; }
    }
    if (fs.existsSync(META_FILE)) {
        const meta = readJson(META_FILE);
        log(`📅 数据更新于：${meta.updated_at}（来源 ${meta.source}）`);
    } else {
        log('📅 没有更新记录（使用技能打包时自带的初始数据）');
    }
    if (okCount === leagues.length) log('✅ 数据完整性检查通过');
    else process.exitCode = 1;
}

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('--check')) { check(); return; }
    const ri = args.indexOf('--repo-dir');
    try {
        if (ri >= 0 && args[ri + 1]) await updateFromRepo(path.resolve(args[ri + 1]));
        else await updateFromGithub();
        check();
    } catch (e) {
        log(`❌ 更新失败：${e.message}`);
        log('   可以改用本地仓库：node scripts/update_data.js --repo-dir /path/to/football-analysis');
        log('   或检查网络/代理（raw.githubusercontent.com、cdn.jsdelivr.net）。');
        process.exitCode = 1;
    }
}

if (require.main === module) main();
module.exports = { fetchFromMirrors };
