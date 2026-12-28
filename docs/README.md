# ⚽ 足彩泊松分析 — 静态版

纯前端静态版本，使用 Poisson 分布 + Elo 评分 + Dixon-Coles 校正进行足球比赛预测。

## 部署到 GitHub Pages

1. **推送代码到 GitHub**
   ```bash
   git add docs/
   git commit -m "添加静态前端版本"
   git push
   ```

2. **在 GitHub 仓库设置中开启 Pages**
   - Settings → Pages → Source: **Deploy from a branch**
   - Branch: `main` → `/docs` 文件夹
   - Save

3. 等待 1-2 分钟，访问 `https://<你的用户名>.github.io/football-analysis/` 即可

## 更新数据

数据文件位于 `docs/data/` 目录下：
- `leagues.json` — 联赛信息
- `teams.json` — 球队信息（含 Elo 评分）
- `team_names.json` — 中英文队名映射
- `matches_{leagueId}.json` — 各联赛比赛数据

### 自动更新（GitHub Actions）

`.github/workflows/update-league-data.yml` 每周二、周五 02:12 UTC 自动运行（也可手动触发），依次执行：
1. `python3 tools/merge_odds_csv.py --fetch` — 刷新五大联赛 football-data.co.uk 当季 CSV 并合并赔率/统计
2. `python3 tools/build_portugal.py --fetch-csv` — 刷新葡超当季 CSV 并重建 `matches_2017.json`（收盘赔率/统计，不耗 Odds API 额度）
3. `FOOTBALL_API_KEY=... python3 backend/data/league_data_updater.py` — 从 Football-Data.org 拉新赛季赛程/比分（五大联赛 + 葡超 `PPL`），去重合并、重算 Elo（合并时保留旧记录上的赔率/统计字段；葡超 FD 队名按映射表转成内部 ID 8701-8727，未知队名自动分配新 ID 记入 `docs/data/league_2017_team_map.json`）
4. `python3 tools/validate_data.py` — 校验，有变化才提交

### 手动更新步骤

```bash
# 1. 拉取新赛季数据并合并（去重、重算 Elo、自动写 docs/data 与 data/ 两份镜像；含葡超 PPL）
cd football-analysis
FOOTBALL_API_KEY=xxx python3 backend/data/league_data_updater.py
#   先干跑看变更：python3 backend/data/league_data_updater.py --dry-run
#   历史数据一次性清洗/重建（已执行，可重复）：python3 tools/rebuild_data.py

# 1b. 合并 football-data.co.uk 完整赔率列（开盘/收盘 Avg、B365、Pinnacle、大小球、亚盘、裁判）
#     原始 CSV 缓存在 data/raw_football_data/，加 --fetch 会重新下载；脚本幂等
python3 tools/merge_odds_csv.py

# 1c. （可选，手动）抓取未开赛比赛实时赔率并写入 live_* 字段（docs/data 与 data/ 双写）；CI 不自动定时跑
#     页面上的「🔄 抓取本联赛未开赛赔率」按钮只作用于当前页面；要让仓库 JSON 带上最新赔率就跑本脚本
#     key 读 docs/data/odds_config.json（随仓库提交），也可用 --key / 环境变量 ODDS_API_KEY 覆盖；--offline 用缓存不耗额度
python3 tools/fetch_upcoming_odds.py            # 五大联赛 + 葡超全部（6 credits）
python3 tools/fetch_upcoming_odds.py --leagues 2021,2014   # 只抓指定联赛

# 2. 校验数据一致性（失败退出码 1，CI 也会跑）
python3 tools/validate_data.py

# 3. 可选：无泄漏 walk-forward 回测，核对模型效果
python3 tools/evaluate.py --detail
node tools/verify_js.js

# 4. 提交并推送
git add docs/data/ data/matches_*.json data/teams.json data/leagues.json
git commit -m "更新比赛数据"
git push
```

数据目录说明（`docs/data/` 与 `data/` 内容一致）：
- `leagues.json` — 联赛信息 + 模型参数（HFA、ρ、融合权重、温度、窗口/半衰期；含葡超 2017）
- `teams.json` — 球队信息（规范 ID + Elo 评分，从 2020-21 全量重算）
- `team_names.json` — 中英文队名映射（145 队全覆盖）
- `matches_{leagueId}.json` — 各联赛比赛数据（含射正/射门等扩展统计；完整赔率：开盘/收盘 Avg、B365、Pinnacle、Max，大小球 2.5，亚盘，英超裁判；未开赛比赛含实时赔率 `live_pin_*` / `live_avg_*` / `live_books` / `live_updated`）
- `matches_2023..2027.json` — 国际赛事/世界杯数据（保留，不参与五大联赛预测）
- `odds_aliases.json` — The Odds API 队名 → 规范队名别名表（96 条，页面按钮与抓取脚本共用）
- `odds_config.json` — The Odds API key 与默认参数（随仓库提交，页面按钮与抓取脚本共用；仓库公开时 key 亦公开，注意轮换）

## 技术栈

- **前端**: 纯 HTML + CSS + JavaScript（无框架）
- **预测模型**: 射正泊松（缺射正回退进球泊松）| Elo 评分 | Dixon-Coles 校正 | 温度校准 | 融合模型
- **数据源**: 本地 JSON 文件（Football-Data.org API 新赛季 + Football-Data.co.uk 历史/扩展统计/赔率）
- **赔率**: 比赛数据自带赔率（开盘/收盘/实时，The Odds API 免费层抓未开赛实时赔率）；页面去水归一后使用
- **部署**: GitHub Pages（静态托管）

## 功能

- ✅ 5 个联赛支持（英超、德甲、西甲、意甲、法甲；已移除中超）
- ✅ 中文/英文球队搜索
- ✅ **市场优先**：概率取收盘 Pinnacle → 平均收盘 → Pinnacle 开盘 → 平均开盘 → 实时 Pinnacle → 实时平均 → 用户输入赔率 → 模型兜底；市场隐含比分由 1x2（+ 大小球 / 亚盘 联合约束）概率反解泊松参数，胜平负仍用 1x2 去水
- ✅ **🔄 抓取本联赛未开赛赔率** 按钮：选好联赛后按需点击，浏览器直连 The Odds API（每联赛 1 credit），匹配未开赛比赛并更新当前页面（不在浏览器保存 key 或赔率）；API key 读仓库里的 `docs/data/odds_config.json`；状态栏显示匹配场次与剩余额度。抓到的赔率要写进仓库 JSON，运行 `python tools/fetch_upcoming_odds.py` 或手动触发 GitHub Actions「抓取未开赛赔率并写入仓库」
- ✅ 射正泊松 + Elo 融合模型（无赔率时兜底，并作为独立视角展示）
- ✅ Dixon-Coles ρ 校正 + 温度校准
- ✅ 赔率去水分析 + 价值提示
- ✅ 赔率分析 + 凯利公式
- ✅ 积分榜
- ✅ 球队详情（近期状态、Elo 评分）
- ✅ 移动端优化
- ✅ PWA 支持
