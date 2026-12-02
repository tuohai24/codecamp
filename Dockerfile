# syntax=docker/dockerfile:1
#
# CodeCamp 教学平台镜像
#
#   docker build -t codecamp:1.3.2 .
#   docker run -d --name codecamp -p 3000:3000 \
#     -e APP_SECRET="$(openssl rand -hex 32)" \
#     -v codecamp-data:/data codecamp:1.3.2
#
# 说明：
# - 基础镜像自带 Node 22（本项目要求 >= 22.5，用内置 node:sqlite，零 npm 依赖）
# - 额外装 python3 + venv + pip，用于「真实执行学生代码」；虚拟环境落在 /data/pyenv，
#   随数据卷一起持久化（学生 pip 装的包升级容器后还在）
# - 以非 root 用户 node(1000) 运行；/data 是唯一需要持久化的目录
# - tini 作为 PID 1：转发 SIGTERM 并回收 Python 子进程留下的孤儿

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    CODECAMP_DATA_DIR=/data \
    LANG=C.UTF-8 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# tini：容器 init；python3-venv/pip：代码执行与装包；ca-certificates：pip / 微信接口出网
# 这里不锁 apt 版本：Debian 点版本会滚动，锁死反而让构建在不特定的日子失败
# hadolint ignore=DL3008
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      tini \
      ca-certificates \
      python3 \
      python3-venv \
      python3-pip; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /data; \
    chown -R node:node /data

WORKDIR /app

# 先拷元信息再拷源码，改代码时缓存层仍然有效
COPY --chown=node:node package.json ./
COPY --chown=node:node . .

# 预压缩静态资源（server 直接返回 .gz），顺便校验入口语法
RUN set -eux; \
    node scripts/precompress.js; \
    node --check server.js; \
    chmod +x docker/entrypoint.sh

USER node

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/site').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker/entrypoint.sh"]
CMD ["node", "server.js"]
