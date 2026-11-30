#!/usr/bin/env bash
# 发布新版本：本地打包 → 建 tag → 建 Release → 上传安装包
#
# 用法：
#   ./release_local.sh v1.3 "v1.3 · 本次更新摘要"
#
# 需要环境变量 GITHUB_TOKEN（fine-grained PAT，需 Contents: Read and write）。
#
# 为什么不用 GitHub Actions：macOS 运行器按 10× 分钟计费，免费额度极易耗尽，
# 构建会在启动阶段被取消。本地打包用同一套 build_installer.sh，产物等价。

set -euo pipefail

TAG="${1:?用法: ./release_local.sh <tag> [描述]}"
DESC="${2:-$TAG}"
REPO="delete-rm/ios-locator"
ROOT="$(cd "$(dirname "$0")" && pwd)"

[ -n "${GITHUB_TOKEN:-}" ] || { echo "✗ 需要环境变量 GITHUB_TOKEN" >&2; exit 1; }

say() { printf "\033[36m▸\033[0m %s\n" "$1"; }
ok()  { printf "\033[32m✓\033[0m %s\n" "$1"; }

# ---------- 1. 打包 ----------
say "打包安装包…"
WHEELS="${WHEELS:-/tmp/wheels}" "$ROOT/build_installer.sh"
ZIP="$(ls -t "$ROOT"/dist/*.zip | head -1)"
ok "产物：$ZIP ($(du -h "$ZIP" | cut -f1))"

# ---------- 2. tag ----------
say "打 tag $TAG…"
git -C "$ROOT" tag -d "$TAG" >/dev/null 2>&1 || true
git -C "$ROOT" tag -a "$TAG" -m "$DESC"
git -C "$ROOT" push origin "$TAG" --force
ok "tag 已推送"

# ---------- 3. Release ----------
say "创建 Release…"
BODY=$(python3 -c "
import json,sys
print(json.dumps({'tag_name': sys.argv[1], 'name': sys.argv[2], 'draft': False, 'prerelease': False}, ensure_ascii=False))
" "$TAG" "$DESC")

REL=$(curl -s -X POST \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$REPO/releases" \
  -d "$BODY")
RID=$(echo "$REL" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
[ -n "$RID" ] || { echo "✗ 创建 Release 失败：$REL" >&2; exit 1; }
ok "Release id=$RID"

# ---------- 4. 上传附件 ----------
say "上传安装包…"
# 附件名用 ASCII：中文名经 URL 编码后会变成 "-.-xxx"
ASSET="ios-locator-${TAG}.zip"
cp "$ZIP" "/tmp/$ASSET"
curl -s -X POST \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary "@/tmp/$ASSET" \
  "https://uploads.github.com/repos/$REPO/releases/$RID/assets?name=$ASSET" \
  | python3 -c "
import sys, json
d = json.load(sys.stdin)
if d.get('state') == 'uploaded':
    print('✓ 已上传：' + d['browser_download_url'])
else:
    print('✗ 上传失败：' + str(d.get('message')))
"
rm -f "/tmp/$ASSET"

echo
ok "发布完成：https://github.com/$REPO/releases/tag/$TAG"
