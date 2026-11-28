#!/bin/sh
# 把探索插件安装到 Antigravity 全局插件目录。卸载：rm -rf ~/.gemini/config/plugins/cartex-spike
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.gemini/config/plugins/cartex-spike"
NODE="$(command -v node)"
mkdir -p "$DEST"
cp "$HERE/plugin/plugin.json" "$DEST/plugin.json"
cat > "$DEST/mcp_config.json" <<JSON
{
  "mcpServers": {
    "spike": {
      "command": "$NODE",
      "args": ["$HERE/server.mjs", "--data=$HERE/.data"]
    }
  }
}
JSON
echo "installed to $DEST"
cat "$DEST/mcp_config.json"
