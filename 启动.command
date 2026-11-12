#!/bin/bash
# 双击启动：本地 HTTP 服务 + 自动开浏览器
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-8756}"

if /usr/bin/curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/status"; then
  /usr/bin/open "http://127.0.0.1:$PORT/"
  exit 0
fi

# 优先用 uv 托管的 Python（不依赖 CommandLineTools；macOS 26 上更稳）
PY="$PWD/.venv/bin/python"
if [ ! -x "$PY" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv --python 3.15 .venv >/dev/null 2>&1
  fi
fi
[ -x "$PY" ] || PY="$(command -v python3 || echo /usr/bin/python3)"

exec "$PY" app.py --port "$PORT" "$@"
