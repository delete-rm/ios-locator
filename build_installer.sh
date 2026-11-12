#!/bin/bash
# 打安装包：./build_installer.sh  →  dist/iOS定位-安装包.zip
#
# 依赖：
#   * uv 托管的 CPython 3.15（uv python install 3.15）
#   * 离线 wheels（没有会自动 pip download 到 /tmp/wheels）
#
# 可用环境变量覆盖：
#   PYSRC=...      Python 运行时目录
#   WHEELS=...     wheel 目录
#   INDEX_URL=...  PyPI 源（默认阿里云，海外可设 https://pypi.org/simple）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
NAME="iOS定位-安装包"
STAGE="/tmp/build/$NAME"
INDEX_URL="${INDEX_URL:-https://mirrors.aliyun.com/pypi/simple}"
WHEELS="${WHEELS:-/tmp/wheels}"

# ---------- Python 运行时 ----------
if [ -z "${PYSRC:-}" ]; then
  PYSRC="$(ls -d "$HOME"/.local/share/uv/python/cpython-3.15.*-macos-aarch64-none 2>/dev/null | tail -1 || true)"
fi
if [ -z "${PYSRC:-}" ] || [ ! -x "$PYSRC/bin/python3" ]; then
  echo "✗ 找不到 uv 托管的 Python 3.15。先运行：uv python install 3.15" >&2
  exit 1
fi
PYVER="$("$PYSRC/bin/python3" -c 'import sys;print("%d.%d"%sys.version_info[:2])')"
PYTAG="$(echo "$PYVER" | tr -d '.')"
case "$(uname -m)" in
  arm64)  PLAT="macosx_11_0_arm64" ;;
  x86_64) PLAT="macosx_10_9_x86_64" ;;
  *) echo "✗ 不支持的架构：$(uname -m)" >&2; exit 1 ;;
esac

# ---------- 离线 wheels ----------
if ! ls "$WHEELS"/*.whl >/dev/null 2>&1; then
  echo "▸ 下载 wheels（$PYVER / $PLAT，源：$INDEX_URL）"
  rm -rf "$WHEELS"; mkdir -p "$WHEELS"
  "$PYSRC/bin/python3" -m pip download pymobiledevice3 -d "$WHEELS" \
    --only-binary=:all: --python-version "$PYVER" --platform "$PLAT" \
    --implementation cp --abi "cp$PYTAG" -i "$INDEX_URL" --quiet
fi

rm -rf "/tmp/build"; mkdir -p "$STAGE/payload/app"

echo "▸ 复制程序"
/usr/bin/rsync -a --exclude '.venv' --exclude 'docs' --exclude 'dist' --exclude '__pycache__' \
  "$ROOT/app.py" "$ROOT/static" "$ROOT/README.md" "$STAGE/payload/app/"

echo "▸ 复制 Python 运行时（剪掉 include/tkinter/idlelib 等）"
/usr/bin/rsync -a \
  --exclude 'include' --exclude 'share' --exclude '__pycache__' \
  --exclude "lib/python$PYVER/idlelib" --exclude "lib/python$PYVER/pydoc_data" \
  --exclude "lib/python$PYVER/turtledemo" --exclude "lib/python$PYVER/tkinter" \
  --exclude "lib/python$PYVER/site-packages/pip" --exclude "lib/python$PYVER/site-packages/setuptools*" \
  "$PYSRC/" "$STAGE/payload/python/"

echo "▸ 复制离线 wheels（$(ls "$WHEELS"/*.whl | wc -l | tr -d ' ') 个）"
mkdir -p "$STAGE/payload/wheels"
cp "$WHEELS"/*.whl "$STAGE/payload/wheels/"

echo "▸ 复制安装脚本"
cp "$ROOT/installer/安装 iOS 定位.command" "$ROOT/installer/卸载 iOS 定位.command" \
   "$ROOT/installer/使用说明.txt" "$STAGE/"
chmod 755 "$STAGE"/*.command

echo "▸ 压缩"
mkdir -p "$ROOT/dist"
rm -f "$ROOT/dist/$NAME.zip"
/usr/bin/ditto -c -k --keepParent "$STAGE" "$ROOT/dist/$NAME.zip"
ls -lh "$ROOT/dist/$NAME.zip" | awk '{print "完成：" $9 "  " $5}'
