#!/bin/bash
# 卸载 iOS 定位
set -u
TARGET="$HOME/Library/Application Support/ios-locator"
APP="$HOME/Applications/iOS 定位.app"

echo "即将删除："
echo "  $TARGET"
echo "  $APP"
printf "确认卸载？[y/N] "
read -r a
case "$a" in
  [Yy]*) ;;
  *) echo "已取消"; exit 0 ;;
esac

pkill -f "$TARGET/app/app.py" >/dev/null 2>&1 && echo "已停止运行中的服务"
rm -rf "$TARGET"
rm -rf "$APP"
echo "✓ 已卸载"
