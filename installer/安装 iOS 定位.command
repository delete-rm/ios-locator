#!/bin/bash
# iOS 定位 · 安装脚本（自包含，无需联网也能装）
# 安装位置：~/Library/Application Support/ios-locator
# 启动器：~/Applications/iOS 定位.app

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="$HOME/Library/Application Support/ios-locator"
APP="$HOME/Applications/iOS 定位.app"
PORT=8756
PAYLOAD="$HERE/payload"

say()  { printf "\033[36m▸\033[0m %s\n" "$1"; }
ok()   { printf "\033[32m✓\033[0m %s\n" "$1"; }
warn() { printf "\033[33m!\033[0m %s\n" "$1"; }
die()  { printf "\033[31m✗\033[0m %s\n" "$1"; echo; echo "安装中止。把这段输出发给出包的人即可。"; exit 1; }

clear
cat <<'BANNER'
  ┌──────────────────────────────────────────┐
  │   iOS 定位 · 模拟器   安装程序            │
  │   把 iPhone 的定位传送到地图上任意一点    │
  └──────────────────────────────────────────┘

BANNER

# ---------- 0. 环境检查 ----------
[ "$(uname -s)" = "Darwin" ] || die "这个安装包只能在 macOS 上运行。"

OSVER="$(sw_vers -productVersion)"
OSMAJOR="${OSVER%%.*}"
if [ "$OSMAJOR" -lt 12 ]; then
  die "需要 macOS 12 或更新版本，当前是 $OSVER。"
fi
say "macOS $OSVER ($(uname -m))"

if [ -d "/Applications/Xcode.app" ] || xcode-select -p >/dev/null 2>&1; then
  say "检测到 Xcode / 命令行工具（可选，用不到也没关系）"
fi

# ---------- 1. 放到一个不受 TCC 限制的位置 ----------
say "安装目录：$TARGET"
mkdir -p "$TARGET" || die "无法创建目录 $TARGET"
mkdir -p "$HOME/Applications" || die "无法创建 ~/Applications"

# 旧版本如果正在跑，先停掉
pkill -f "$TARGET/app/app.py" >/dev/null 2>&1 && { sleep 1; say "已停止正在运行的旧版本"; }

# ---------- 2. Python ----------
PYBUNDLE="$PAYLOAD/python/bin/python3"
PYBASE=""
if [ -x "$PYBUNDLE" ] && "$PYBUNDLE" -c "import sys" >/dev/null 2>&1; then
  say "内置 Python：$("$PYBUNDLE" -V 2>&1)"
  if [ ! -x "$TARGET/python/bin/python3" ] || ! "$TARGET/python/bin/python3" -c "import sys" >/dev/null 2>&1; then
    say "复制 Python 运行时…"
    mkdir -p "$TARGET/python"
    /usr/bin/rsync -a "$PAYLOAD/python/" "$TARGET/python/" || die "复制 Python 失败"
  fi
  PYBASE="$TARGET/python/bin/python3"
else
  warn "内置 Python 无法运行（可能是 Intel Mac），改用系统 python3"
  PYBASE="$(command -v python3 || true)"
  [ -n "$PYBASE" ] || die "系统里没有 python3。请先安装「命令行开发者工具」：xcode-select --install，然后重新运行本安装脚本。"
  "$PYBASE" -c "import sys; sys.exit(0 if sys.version_info >= (3,9) else 1)" \
    || die "系统 python3 版本过低（需要 3.9+）：$("$PYBASE" -V 2>&1)"
fi

# ---------- 3. 虚拟环境 ----------
if [ ! -x "$TARGET/.venv/bin/python" ]; then
  say "创建虚拟环境…"
  "$PYBASE" -m venv "$TARGET/.venv" || die "创建虚拟环境失败"
fi
VENV_PY="$TARGET/.venv/bin/python"
VENV_PIP="$TARGET/.venv/bin/pip"

say "检查 pymobiledevice3…"
if "$VENV_PY" -c "import pymobiledevice3" >/dev/null 2>&1; then
  ok "pymobiledevice3 已就绪（$("$VENV_PY" -m pymobiledevice3 version 2>/dev/null | tail -1)）"
else
  if ls "$PAYLOAD"/wheels/*.whl >/dev/null 2>&1; then
    say "离线安装依赖（本地 wheels，约 90 个包，1~2 分钟）…"
    if ! "$VENV_PIP" install --quiet --no-index --find-links "$PAYLOAD/wheels" pymobiledevice3; then
      warn "离线安装失败，尝试联网安装…"
      "$VENV_PIP" install --quiet --upgrade -i https://mirrors.aliyun.com/pypi/simple pymobiledevice3 \
        || die "联网安装也失败了。检查网络后重试，或换台机器。"
    fi
  else
    say "联网安装依赖（阿里云镜像）…"
    "$VENV_PIP" install --quiet --upgrade -i https://mirrors.aliyun.com/pypi/simple pymobiledevice3 \
      || die "依赖安装失败，检查网络后重试。"
  fi
  ok "pymobiledevice3 $("$VENV_PY" -m pymobiledevice3 version 2>/dev/null | tail -1)"
fi

# ---------- 4. 应用本体 ----------
say "复制程序文件…"
mkdir -p "$TARGET/app"
/usr/bin/rsync -a --delete --exclude '.venv' "$PAYLOAD/app/" "$TARGET/app/" || die "复制程序文件失败"
ok "程序文件就位"

# ---------- 5. 启动器 .app ----------
say "创建启动器…"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>iOS 定位</string>
  <key>CFBundleDisplayName</key><string>iOS 定位</string>
  <key>CFBundleIdentifier</key><string>local.ioslocator.app</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

cat > "$APP/Contents/MacOS/launcher" <<LAUNCH
#!/bin/bash
PORT=$PORT
LOG="\$HOME/Library/Logs/ios-locator.log"
mkdir -p "\$HOME/Library/Logs"
if /usr/bin/curl -s -o /dev/null --max-time 1 "http://127.0.0.1:\$PORT/api/status"; then
  /usr/bin/open "http://127.0.0.1:\$PORT/"
  exit 0
fi
exec "$VENV_PY" "$TARGET/app/app.py" --port "\$PORT" >>"\$LOG" 2>&1
LAUNCH
chmod +x "$APP/Contents/MacOS/launcher"

/usr/bin/codesign --force --deep --sign - "$APP" >/dev/null 2>&1 \
  || warn "ad-hoc 签名失败（不影响使用）"

/usr/bin/xattr -dr com.apple.quarantine "$APP" >/dev/null 2>&1 || true
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" >/dev/null 2>&1 || true
ok "启动器：$APP"

cp "$HERE/使用说明.txt" "$TARGET/使用说明.txt" 2>/dev/null || true

# ---------- 6. 自检 ----------
say "自检：启动一次本地服务…"
if /usr/bin/curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/status"; then
  ok "检测到已有实例在 $PORT 端口运行"
else
  "$VENV_PY" "$TARGET/app/app.py" --port "$PORT" --no-browser >/tmp/ioslocator-selftest.log 2>&1 &
  TESTPID=$!
  READY=0
  for _ in $(seq 1 24); do
    sleep 0.5
    if /usr/bin/curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/status"; then READY=1; break; fi
  done
  kill "$TESTPID" >/dev/null 2>&1
  wait "$TESTPID" 2>/dev/null
  if [ "$READY" = "1" ]; then
    ok "自检通过：网页服务正常"
  else
    warn "自检没起来，看看 /tmp/ioslocator-selftest.log"
  fi
fi

# ---------- 7. 完成 ----------
cat <<DONE

$(printf "\033[32m安装完成\033[0m")

  启动方式：双击「应用程序 → iOS 定位」，或 Spotlight 搜 "iOS 定位"
  本机地址：http://127.0.0.1:$PORT
  安装目录：$TARGET

  第一次用手机：
    1. 数据线连 Mac，iPhone 解锁 → 点「信任」
    2. iPhone：设置 → 隐私与安全性 → 开发者模式 → 打开 → 重启
    3. 打开 App 点「刷新设备」，顶部出现设备名即可
    4. 如果顶部说「开发者模式 未开」，点侧栏那张引导卡里的按钮

  卸载：双击安装包里的「卸载 iOS 定位.command」
DONE

printf "\n现在打开？[Y/n] "
read -r answer
case "${answer:-Y}" in
  [Nn]*) echo "好的，随时可以在 ~/Applications 里双击启动。"; exit 0 ;;
esac
open "$APP" 2>/dev/null || echo "（没有图形会话，稍后手动双击 ~/Applications/iOS 定位.app）"
