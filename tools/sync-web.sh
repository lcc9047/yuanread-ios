#!/bin/sh
# 把源阅前端同步进 iOS App（2026-12-05）。
#
# 为什么是「复制」而不是子模块：`yuanread-full` 是私有仓库，iOS 仓的 CI 克隆不到它；
# 走子模块还要给 Actions 配一个 PAT，为了 2.4MB 静态文件不值。
# 代价很明确：**前端改了必须重跑本脚本并提交 `Web/`**，否则 App 里还是旧页面。
# 判断是否过期：`git log -1 --format=%cd -- Web` 应该晚于前端最后一次发布。
#
# 用法：在 ios 仓根目录执行
#   sh tools/sync-web.sh ../yuanread-full/public
set -eu

SRC="${1:-../yuanread-full/public}"

if [ ! -d "$SRC" ]; then
  echo "找不到前端目录：$SRC" >&2
  echo "用法：sh tools/sync-web.sh <path-to-yuanread-full/public>" >&2
  exit 1
fi

if [ ! -f "$SRC/index.html" ]; then
  echo "$SRC 里没有 index.html，路径可能给错了" >&2
  exit 1
fi

rm -rf Web
cp -R "$SRC" Web

COUNT=$(find Web -type f | wc -l | tr -d ' ')
SIZE=$(du -sh Web | cut -f1)
echo "已同步 $COUNT 个文件（$SIZE）→ Web/"
echo "记得一起提交：git add Web && git commit -m 'chore(web): 同步前端'"
