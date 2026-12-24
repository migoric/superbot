#!/bin/sh
# 生成可脱离源码仓库分发的后端安装器目录（含预构建 dist、生产依赖锁文件与双击安装脚本）。
# 用法：scripts/build-backend-installer.sh <输出目录>
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-}"
if [ -z "$OUT" ]; then
  echo "用法：$0 <输出目录>" >&2
  exit 2
fi

(cd "$ROOT/server" && npm run build)
rm -rf "$OUT"
mkdir -p "$OUT"
cp -R "$ROOT/server/dist" "$OUT/dist"
cp "$ROOT/server/package.json" "$OUT/package.json"
cp "$ROOT/server/package-lock.json" "$OUT/package-lock.json"
cp "$ROOT/server/scripts/service.sh" "$OUT/service.sh"
chmod 755 "$OUT/service.sh"

cat > "$OUT/install.sh" <<'EOF'
#!/bin/sh
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
echo "正在安装 SuperBot 本地后端到 ~/.superdesk/runtime（开机自启、崩溃自动拉起）…"
sh "$DIR/service.sh" install
echo ""
echo "安装完成，健康检查："
curl -s -m 5 http://127.0.0.1:8788/healthz || true
echo ""
EOF
chmod 755 "$OUT/install.sh"

cat > "$OUT/安装本地后端.command" <<'EOF'
#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
sh "$DIR/install.sh"
echo ""
read -r -p "按回车键关闭此窗口（也可直接关闭）… " _ || true
EOF
chmod 755 "$OUT/安装本地后端.command"

echo "已生成便携后端安装器：$OUT"
