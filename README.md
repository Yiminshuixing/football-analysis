# ⚽ 足彩分析系统

基于 **市场赔率优先** + **射正泊松 / Elo 模型兜底** 的足球比赛预测系统。覆盖英超、德甲、西甲、意甲、法甲五大联赛 + 葡超（2020-21 起）。葡超（2017）数据由 `tools/build_portugal.py` 从 football-data.co.uk 的 P1 CSV 生成（已完赛 7 季 + The Odds API 带回的近期未赛赛程）；GitHub Actions「自动更新联赛数据」每周二/五也会刷新五联赛 + 葡超当季 CSV 并用 Football-Data.org（葡超 code `PPL`）更新新赛季赛程/比分（葡超 FD 队名映射到内部 ID 8701-8727，未知队名自动分配 ID 记入 `docs/data/league_2017_team_map.json`）。

## 🌐 在线版本

**静态前端版**（可直接部署到 GitHub Pages）:
- 纯 HTML/CSS/JS，浏览器端运行
- 数据从本地 JSON 文件加载
- 所有计算（Poisson、Elo、融合模型）在浏览器中完成
- 移动端优化，PWA 支持

> 📁 静态版本位于 `docs/` 文件夹
> 
> 部署方式: GitHub → Settings → Pages → Source: `main` branch → `/docs` folder

在线 Demo: [https://yiminshuixing.github.io/football-analysis/](https://yiminshuixing.github.io/football-analysis/)（部署后可用）

## 📸 截图

> （待补充）

## ✨ 功能

- **🎯 比赛预测** — 输入主客队名称（中/英文）和博彩赔率，系统自动计算比分概率
- **📥 数据更新** — 自动从 Football-Data.co.uk 下载 CSV 导入，或手动上传文件
- **📈 市场优先** — 胜平负概率优先取市场赔率去水（Pinnacle 收盘 → 平均收盘 → Pinnacle 开盘 → 平均开盘 → 实时 Pinnacle → 实时市场平均）；未开赛比赛的实时赔率在页面上点 **🔄 抓取本联赛未开赛赔率** 按钮按需拉取（The Odds API 免费层，每联赛 1 credit），也可用 `tools/fetch_upcoming_odds.py` 批量写入；再没有时用你填的赔率（可选）；都没有才回退到模型。比分与 xG 由 1x2 概率反解泊松参数得到“市场隐含比分”；当同一来源带大小球、亚盘赔率时（历史收盘数据自动读取，实时盘口在列表里点选比赛后拉取），会用 1x2 + 大小球 + 亚盘 联合反解 λ（只修正隐含 xG / 比分分布，胜平负概率仍取 1x2 去水）；正确比分盘仅作对比展示
- **🧮 双模型兜底** — 射正泊松（缺射正时回退进球泊松）+ Elo 评分，Dixon-Coles 低分校正 + 温度校准；始终作为“模型独立视角”展示，用于对照与找价值
- **💹 赔率分析** — 模型概率 vs 市场去水概率，标注价值投注机会
- **📊 近期战绩** — 提取近 10 场主/客场成绩（指数衰减）作为计算依据，清晰展示
- **📱 移动端适配** — 响应式布局，手机访问同样友好

## 🏗 技术栈

| 层 | 技术 |
|------|------|
| 后端框架 | FastAPI (Python) |
| 前端框架 | Streamlit |
| 数据库 | SQLite (SQLAlchemy) |
| 预测模型 | 射正泊松 + Elo 评分融合 + Dixon-Coles |
| 数据源 | Football-Data.org API（新赛季）+ Football-Data.co.uk CSV（历史数据、射正/赔率补充） |

## 🚀 快速开始

### 本地运行

```bash
# 1. 克隆仓库
git clone https://github.com/YOUR_USERNAME/football-analysis.git
cd football-analysis

# 2. 创建虚拟环境
python3 -m venv venv
source venv/bin/activate

# 3. 安装依赖
pip install -r requirements.txt

# 4. 一键启动
chmod +x start.sh
./start.sh
```

启动后访问:
- 前端页面: http://localhost:8501
- API 文档: http://localhost:8000/docs

### Docker 部署

```bash
docker build -t football-analysis .
docker run -p 8000:8000 -p 8501:8501 football-analysis
```

### Streamlit Cloud 部署

1. 将代码推送到 GitHub
2. 在 [Streamlit Community Cloud](https://streamlit.io/cloud) 选择该仓库
3. 部署配置:
   - 主文件: `app.py`
   - Python 版本: 3.11
   - 启动命令: `streamlit run app.py`
4. 后端需要单独部署到 Railway / Render 等服务

## 📁 项目结构

```
football-analysis/
├── app.py                       # Streamlit 主入口
├── backend/
│   ├── main.py                  # FastAPI 应用
│   ├── database.py              # 数据库模型
│   ├── data/
│   │   └── league_data_updater.py  # 拉取新赛季数据、去重、重算 Elo、写 JSON
│   ├── routers/                 # API 路由
│   │   ├── matches.py           # 比赛数据
│   │   ├── predictions.py       # 预测接口
│   │   ├── teams.py             # 球队查询
│   │   └── backtest.py          # 回测
│   ├── models/                  # 预测模型
│   │   ├── poisson.py           # Poisson 分布
│   │   └── elo.py               # Elo 评分
│   └── services/                # 业务逻辑
│       └── prediction_service.py
├── frontend/
│   ├── pages/
│   │   ├── prediction.py        # 预测页面
│   │   └── data_update.py       # 数据更新页面
│   ├── utils.py                 # API 调用工具
│   └── team_names.py            # 中英球队名映射
├── tools/                       # 数据清洗 / 回测 / 校验脚本
│   ├── rebuild_data.py          # 一次性数据重建（去重、规范球队 ID、合并扩展数据、重算 Elo）
│   ├── validate_data.py         # 数据一致性校验
│   ├── merge_odds_csv.py        # 合并 football-data.co.uk 完整赔率列（开/收盘、Pinnacle、亚盘、大小球）
│   ├── fetch_upcoming_odds.py   # 抓取未开赛比赛实时赔率（The Odds API 免费层 → live_* 字段）
│   ├── evaluate.py              # Python 无泄漏 walk-forward 回测与参数扫描
│   └── verify_js.js             # 前端 JS 模型口径核对
├── data/                        # JSON 数据快照（与 docs/data 一致）+ raw_football_data/ 原始 CSV + raw_odds_api/ 原始赔率
├── requirements.txt
├── Dockerfile
└── start.sh
```

## 📖 使用说明

### 比赛预测

1. 主页点击 **🎯 开始预测**
2. 输入主队名称（中文或英文，如"曼城"或"Manchester City")
3. 输入客队名称
4. 填写从机构查询到的胜/平/负赔率
5. 点击 **🔮 开始预测**

结果页面包含：
- 比分预测 + 置信度
- 胜平负概率条
- Top 8 比分概率格子
- 近 10 场主/客场战绩与计算基准
- 模型概率 vs 市场去水概率对比
- 价值投注建议

### 数据更新

- **自动更新**: 从 Football-Data.co.uk 自动下载最新 CSV 并导入（显示每联赛新增/跳过明细）
- **手动上传**: 下载 CSV 文件后手动上传导入

## 📊 预测模型

### 概率来源：市场优先（前端 `MarketOdds` / 后端 `market_from_extra`）
1. 赛程记录里该场的 **Pinnacle 收盘赔率**（`pin_c_h/d/a`）
2. **市场平均收盘赔率**（`odds_c_h/d/a`）
3. **Pinnacle 开盘赔率**（`pin_h/d/a`）
4. **市场平均开盘赔率**（`odds_h/d/a`）
5. **Pinnacle 实时赔率**（`live_pin_h/d/a`，未开赛比赛的当前赔率，含 `live_updated` 更新时间）
6. **市场平均实时赔率**（`live_avg_h/d/a`，多家 bookmaker 当前赔率算术平均）
7. 用户输入的赔率（可选，三项一起填，去水后使用）
8. 以上都没有 → 射正泊松 + Elo 模型兜底

赔率用比例法去水；比分分布与 xG 由去水后的 1x2 概率反解泊松参数（牛顿法，ρ 取联赛值），拟合残差 < 1e-4。若同口径带大小球 / 亚盘赔率（收盘数据自动读取 `ou_c_*` / `ah_c_*`，实时盘口在列表里点选比赛后拉取 `live_ou_*` / `live_ah_*`），改用 Gauss-Newton 联合反解 λ（1x2 + 大小球 + 亚盘加权最小二乘，走盘按 0.5、四分之一盘拆两半）：胜平负概率仍直接用市场 1x2 去水结果，只让隐含 xG、预测比分和比分分布同时贴合大小球与亚盘。历史回测（五大联赛 2024-25~2026-27 共 4248 场）：比分分布 logloss 3.0501 → 2.9205，前 5 比分命中率 44.8% → 49.3%，首选比分命中率 11.6% → 12.6%，大 2.5 球 logloss 0.7224 → 0.6658（提升几乎全部来自大小球，亚盘贡献很小）。模型（Poisson + Elo）始终独立计算并在详情中展示，赔率分析卡片同时给出“最终概率 / 模型独立概率 / 你输入的赔率隐含概率”三种口径。

实时赔率有两条路：

- **页面按钮（按需，只作用于当前页面）**：选好联赛后点 **🔄 抓取本联赛未开赛赔率**，浏览器直接请求 The Odds API（当前联赛 1 credit），按 `docs/data/odds_aliases.json` 的队名别名表匹配到未开赛比赛，只更新当前页面内存，**不在浏览器保存 key 或赔率**。API key 来自仓库文件 `docs/data/odds_config.json`（随仓库提交，浏览器只读）。状态栏会显示匹配场次与剩余额度。
- **脚本（写入仓库 JSON）**：`tools/fetch_upcoming_odds.py` 抓五大联赛 + 葡超并把实时赔率写回 `docs/data/matches_*.json` 与 `data/matches_*.json`（`live_pin_h/d/a`、`live_avg_h/d/a`、`live_books`、`live_updated`，加 `--markets h2h,totals` 还有 `live_ou_over/under`），已完赛比赛自动清理 `live_*`。本地跑：`python tools/fetch_upcoming_odds.py`（`--leagues 2021,2014` 只抓指定联赛）；也可在 GitHub Actions 里手动触发 **抓取未开赛赔率并写入仓库** workflow（`workflow_dispatch`，不设定时）。

数据源为 [The Odds API](https://the-odds-api.com/) 免费层：500 credits/月，`h2h` × 1 区域 = 1 credit/联赛。API key 读取顺序：`--key` → 环境变量 `ODDS_API_KEY` → `docs/data/odds_config.json` → 仓库根 `.odds_api_key`（已 gitignore）。⚠️ 仓库公开时 `odds_config.json` 里的 key 也是公开的，注意轮换。

### Poisson 模型（v3）
- **基准**：每个联赛从历史已完赛比赛统计 主场/客场 每队场均进球（≈1.55 / 1.15）与场均射正（≈4.8 / 4.1）
- **射正模型**（有射正数据的赛季）：预期进球 = 本队近 10 场同主/客场射正 × 对手同主/客场被射正 ÷ 联赛该主/客场场均射正
- **进球模型**（回退）：预期进球 = 本队近 10 场同主/客场进球 × 对手被进球 ÷ 联赛该主/客场场均进球；2026-27 等暂无射正数据的赛季自动使用
- **近期状态**：窗口 10 场、指数衰减半衰期 10 场（同主/客场分别统计）
- **Dixon-Coles 校正**：标准 4 项 τ（0-0 / 1-0 / 0-1 / 1-1），ρ = -0.30（负值提高 0-0、1-1 概率、压低 1-0、0-1）
- **温度校准**：T = 1.0（当前未缩放，参数保留可调）

### Elo 模型
- 初始分 1500，K=32；升班马首季 1500，之后新队 1450
- 每场比赛加主队主场优势（英超 80 / 德甲 115 / 西甲 115 / 意甲 60 / 法甲 75 / 葡超 100）
- 净胜球系数：1 球 1.0x，2 球 1.25x，3+ 球 1.5x
- 从 2020-21 全量重算、幂等；不跨季回归（保留全部历史信号）

### 融合策略
- 概率 = w × Poisson + (1 - w) × Elo，再做温度校准
- 射正模型赛季 w = 0.40；射正缺失回退进球模型时 w = 0.25
- 联赛参数写在 `docs/data/leagues.json` 与 `backend/config.py`，前端与后端共用同一份

### 回测（无泄漏 walk-forward）
```bash
python3 tools/evaluate.py --detail   # Python 全量回测 + 参数扫描 + 市场赔率基准
node tools/verify_js.js              # 核对前端 JS 模型与 Python 一致
python3 tools/validate_data.py       # 校验数据一致性与完整性
python3 tools/rebuild_data.py --check  # 查看清洗后数据统计
python3 tools/fetch_upcoming_odds.py --check  # 查看未开赛实时赔率匹配情况（--offline 用缓存）
```

市场赔率基准（去水 logloss，2025-26，n=1752）：开盘 Avg 0.9784 → 收盘 Avg 0.9774 / 收盘 B365 0.9779；收盘 Pinnacle（仅部分场次）0.9641；我们的模型 0.9970。2024-25：开盘 Avg 0.9640 → 收盘 Avg 0.9608 / 收盘 Pinnacle 0.9606，模型 0.9909。

## 📄 数据来源

- [Football-Data.org API](https://www.football-data.org/)：新赛季赛程与比分（`backend/data/league_data_updater.py` 拉取并合并）
- [Football-Data.co.uk](https://www.football-data.co.uk/data.php) CSV：历史赛季结果、射正/射门等统计、完整赔率（`tools/merge_odds_csv.py` 合并，原始 CSV 缓存在 `data/raw_football_data/`）
- [The Odds API](https://the-odds-api.com/)（免费层）：未开赛比赛的实时 1x2 赔率（`tools/fetch_upcoming_odds.py` 抓取，原始响应缓存在 `data/raw_odds_api/`）

每场比赛的赔率字段（均可空，缺失不写）：
- 开盘 1x2：`odds_h/d/a`（Avg）、`b365_h/d/a`、`pin_h/d/a`（Pinnacle）、`max_h/d/a`
- 收盘 1x2：`odds_c_h/d/a`（Avg）、`b365_c_h/d/a`、`pin_c_h/d/a`、`max_c_h/d/a`
- 大小球 2.5：`ou_over/ou_under`（Avg）、`pin_ou_*`、`b365_ou_*`；收盘 `ou_c_*`、`pin_ou_c_*`、`b365_ou_c_*`
- 亚盘：`ah_line`、`ah_h/ah_a`（Avg）、`pin_ah_h/a`、`b365_ah_h/a`；收盘 `ah_c_line`、`ah_c_h/a`、`pin_ah_c_h/a`、`b365_ah_c_h/a`
- 裁判：`referee`（仅英超有）

覆盖：2020-21 ~ 2025-26 收盘 Avg 赔率 100%；Pinnacle 覆盖 2020-21 ~ 2024-25 全量、2025-26 前半季（898/1752 场）、2026-27 无；大小球/亚盘 2020-21 起基本全覆盖（Pinnacle 的 OU/亚盘同 Pinnacle 覆盖）。

包含比赛结果与比分、射正/射门/角球/犯规/牌等扩展统计、多家公司赔率。

## ⚖️ 免责声明

本系统仅供学习和研究使用，不构成任何投注建议。足球比赛结果受多种因素影响，预测模型无法保证准确率。

## 📜 许可证

MIT License
