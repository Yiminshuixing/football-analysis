#!/usr/bin/env bash
# 安装 ticai-batch 技能到 WorkBuddy（Linux / macOS / Windows Git Bash 通用）
#
# 两种用法：
#   1) 从 football-analysis 仓库安装（引擎/数据直接取仓库 docs/，不联网）：
#        git clone https://github.com/Yiminshuixing/football-analysis.git
#        bash football-analysis/skills/ticai-batch/install.sh
#   2) 从解压后的技能包安装（压缩包自带 engine/，不依赖仓库）：
#        unzip ticai-batch.zip -d ticai-batch-src
#        bash ticai-batch-src/ticai-batch/install.sh
#
# 自定义技能目录：WORKBUDDY_SKILLS_DIR=/path bash install.sh（默认 ~/.workbuddy/skills）
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${WORKBUDDY_SKILLS_DIR:-$HOME/.workbuddy/skills}"
DEST="$DEST_DIR/ticai-batch"

# 找仓库 docs/：优先从脚本位置向上找（skills/ticai-batch → 仓库根），其次当前目录
REPO=""
for cand in "$SRC/../.." "$PWD"; do
  if [ -f "$cand/docs/js/app.js" ] && [ -f "$cand/docs/data/leagues.json" ]; then
    REPO="$(cd "$cand" && pwd)"; break
  fi
done

echo "→ 安装到：$DEST"
mkdir -p "$DEST/scripts" "$DEST/engine/js" "$DEST/engine/data"
cp "$SRC/SKILL.md" "$DEST/SKILL.md"
cp "$SRC/scripts/"*.js "$DEST/scripts/"
chmod +x "$DEST/scripts/"*.js 2>/dev/null || true

if [ ! -f "$SRC/engine/js/app.js" ] && [ -n "$REPO" ]; then
  echo "→ 从仓库复制引擎与数据：$REPO"
  cp "$REPO/docs/js/models.js" "$REPO/docs/js/app.js" "$DEST/engine/js/"
  cp "$REPO/docs/data/leagues.json" "$REPO/docs/data/teams.json" "$REPO/docs/data/team_names.json" \
     "$REPO/docs/data/odds_aliases.json" "$REPO/docs/data/odds_config.json" "$DEST/engine/data/"
  for f in "$REPO"/docs/data/matches_*.json; do [ -f "$f" ] && cp "$f" "$DEST/engine/data/"; done
elif [ -f "$SRC/engine/js/app.js" ]; then
  cp -R "$SRC/engine/." "$DEST/engine/"
  rm -f "$DEST/engine/data/detail_cache.json"
else
  echo "→ 安装包不含 engine/，联网拉取最新数据到 $DEST ..."
  (cd "$DEST" && node scripts/update_data.js)
fi

if ! command -v node >/dev/null 2>&1; then
  echo "⚠️ 未找到 node。请先安装 Node.js ≥ 16（例如 sudo apt install nodejs 或 https://nodejs.org），再重新运行本脚本。"
  exit 0
fi
echo "node 版本：$(node -v)"
(cd "$DEST" && node scripts/update_data.js --check)
echo "✅ 已安装：$DEST"
echo "   测试：node \"$DEST/scripts/batch_predict.js\" <input.json>"
echo "   之后在 WorkBuddy 里发体彩赔率截图 / 说「这几场体彩赔率帮我算一下」即可自动触发 ticai-batch 技能。"
