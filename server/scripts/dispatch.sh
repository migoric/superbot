#!/usr/bin/env bash
# superdesk 统一入口：一句话派活给后台 agent。
#
# 用法：
#   ./scripts/dispatch.sh "帮我打开邮件写一封测试邮件"
#   ./scripts/dispatch.sh              # 从剪贴板读任务（pbpaste）
#   ./scripts/dispatch.sh --open "..." # 派活后打开待办面板
#
# 接入 Raycast：新建 Script Command，脚本指向本文件，传参 {$input}。
# 接入 macOS 快捷指令：「运行 Shell 脚本」= /path/to/dispatch.sh，输入传「快捷指令输入」。
#
# 环境变量：
#   SUPERDESK_URL  默认 http://127.0.0.1:8788
#   SUPERDESK_KEY  可选，服务设了 API_KEY 时必填

set -euo pipefail

URL="${SUPERDESK_URL:-http://127.0.0.1:8788}"
KEY="${SUPERDESK_KEY:-}"
OPEN_PANEL=0

if [[ "${1:-}" == "--open" ]]; then
  OPEN_PANEL=1
  shift
fi

TASK="${1:-}"
if [[ -z "$TASK" ]]; then
  TASK="$(pbpaste 2>/dev/null || true)"
fi
if [[ -z "$TASK" ]]; then
  echo "用法: dispatch.sh \"任务描述\"（或从剪贴板读）" >&2
  exit 2
fi

# JSON 转义（用 python 保证引号/换行正确）
BODY="$(TASK="$TASK" python3 -c 'import os,json; print(json.dumps({"task":os.environ["TASK"],"source":"mac-shortcut"}))')"

HEADERS=(-H 'content-type: application/json')
if [[ -n "$KEY" ]]; then
  HEADERS+=(-H "x-api-key: $KEY")
fi

RESP="$(curl -sS -X POST "$URL/dispatch" "${HEADERS[@]}" -d "$BODY")"
echo "$RESP"

TASK_ID="$(echo "$RESP" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("taskId",""))' 2>/dev/null || true)"

if [[ "$OPEN_PANEL" == "1" && -n "$TASK_ID" ]]; then
  PANEL="$URL/?task=$TASK_ID"
  [[ -n "$KEY" ]] && PANEL="$PANEL&key=$KEY"
  open "$PANEL" 2>/dev/null || true
fi
