#!/bin/sh
# 本机一键安装后端：构建 → 同步到 ~/.superdesk/runtime → 加载 launchd → 健康检查。
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
sh "$ROOT/server/scripts/service.sh" install

echo "正在等待 /healthz 就绪…"
i=0
while [ "$i" -lt 30 ]; do
  if curl -fsS -m 2 http://127.0.0.1:8788/healthz >/dev/null 2>&1; then
    echo ""
    echo "✓ 后端已就绪：http://127.0.0.1:8788（独立运行时位于 ~/.superdesk/runtime，不依赖源码目录）"
    echo "  首次使用请在 SuperBot「设置 → 代码/模型 → 主模型」测试并保存 API Key。"
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done

echo "✗ 服务未在 30 秒内通过健康检查，请查看 ~/.superdesk/logs/service-error.log" >&2
exit 1
