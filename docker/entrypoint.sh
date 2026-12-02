#!/bin/sh
# 容器入口：检查数据目录、补齐子目录、打印关键信息，然后把进程交给 CMD。
# 用 /bin/sh（dash）书写，避免依赖 bash 附加包。
set -eu

# 默认按脚本位置推项目根（容器里是 /app）；便于本地直接测试这个脚本
APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
DATA_DIR="${CODECAMP_DATA_DIR:-/data}"
HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-3000}"

log() { printf '  %s\n' "$*"; }

# 1) 数据目录必须存在且可写：bind mount 权限没调好时给一句人话，而不是让 SQLite 报错
if ! mkdir -p "$DATA_DIR" 2>/dev/null; then
  echo "[codecamp] 无法创建数据目录 $DATA_DIR，请检查挂载点" >&2
  exit 1
fi
if [ ! -w "$DATA_DIR" ]; then
  echo "[codecamp] 数据目录 $DATA_DIR 不可写（当前用户 $(id -u):$(id -g)）" >&2
  echo "           命名卷通常没问题；bind mount 请先执行：sudo chown -R 1000:1000 <宿主机目录>" >&2
  exit 1
fi

# 2) 应用会用到的子目录（幂等）
for d in uploads sb3 runs scratch-assets logs pyenv; do
  mkdir -p "$DATA_DIR/$d"
done

# 3) 关键信息与提醒
VERSION="$(node -p "require('$APP_DIR/package.json').version" 2>/dev/null || echo '?')"
if [ -z "${APP_SECRET:-}" ]; then
  log "未设置 APP_SECRET：会自动生成随机密钥到 $DATA_DIR/.app-secret（多实例部署请显式设置同一个值）"
fi

log "CodeCamp v$VERSION · 监听 ${HOST}:${PORT} · 数据目录 ${DATA_DIR}"
if [ "$HOST" = "0.0.0.0" ] || [ "$HOST" = "::" ]; then
  log "提示：容器默认对外监听，公网使用前请先改掉演示账号密码（admin / 123456）"
fi

# 4) 交给 CMD（node server.js）
exec "$@"
