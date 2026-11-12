#!/bin/bash
# 打安装包：./build_installer.sh  →  /tmp/iOS定位-安装包.zip
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
NAME="iOS定位-安装包"
STAGE="/tmp/build/$NAME"
PYSRC="$HOME/.local/share/uv/python/cpython-3.15.2-macos-aarch64-none"
WHEELS="${WHEELS:-/tmp/wheels}"

rm -rf "/tmp/build"; mkdir -p "$STAGE/payload/app"

echo "▸ 复制程序"
/usr/bin/rsync -a --exclude '.venv' --exclude 'docs' --exclude '__pycache__' \
  "$ROOT/app.py" "$ROOT/static" "$ROOT/README.md" "$STAGE/payload/app/"

echo "▸ 复制 Python 运行时（剪掉 include/tkinter/idlelib 等）"
/usr/bin/rsync -a \
  --exclude 'include' --exclude 'share' --exclude '__pycache__' \
  --exclude 'lib/python3.15/idlelib' --exclude 'lib/python3.15/pydoc_data' \
  --exclude 'lib/python3.15/turtledemo' --exclude 'lib/python3.15/tkinter' \
  --exclude 'lib/python3.15/site-packages/pip' --exclude 'lib/python3.15/site-packages/setuptools*' \
  "$PYSRC/" "$STAGE/payload/python/"

if [ -d "$WHEELS" ] && ls "$WHEELS"/*.whl >/dev/null 2>&1; then
  echo "▸ 复制离线 wheels（$(ls "$WHEELS"/*.whl | wc -l | tr -d ' ') 个）"
  mkdir -p "$STAGE/payload/wheels"
  cp "$WHEELS"/*.whl "$STAGE/payload/wheels/"
else
  echo "! 没找到 wheels 目录，安装包将联网安装依赖"
fi

echo "▸ 复制安装脚本"
cp "$ROOT/installer/安装 iOS 定位.command" "$ROOT/installer/卸载 iOS 定位.command" \
   "$ROOT/installer/使用说明.txt" "$STAGE/"
chmod 755 "$STAGE"/*.command

echo "▸ 压缩"
rm -f "/tmp/$NAME.zip"
/usr/bin/ditto -c -k --keepParent "$STAGE" "/tmp/$NAME.zip"
ls -lh "/tmp/$NAME.zip" | awk '{print "完成：" $9 "  " $5}'
