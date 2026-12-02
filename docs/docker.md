# Docker 部署

镜像里已经装好 Node 22 与 Python 3（含 venv / pip），`data/` 之外没有需要持久化的东西。
所有运行时数据（SQLite、上传素材、`.sb3` 作品、Python 虚拟环境、临时运行目录、令牌密钥）都在 `/data` 这一个数据卷里。

> 镜像以非 root 用户 `node`（uid 1000）运行；`/data` 在镜像里已属于该用户。

## 1. 最快上手

```bash
# 构建（仓库根目录执行，约 2~4 分钟，主要耗时在 apt 装 python3）
docker build -t codecamp:1.3.2 .

# 运行：数据放命名卷，APP_SECRET 用环境变量传入
docker run -d --name codecamp \
  -p 3000:3000 \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -v codecamp-data:/data \
  --restart unless-stopped \
  codecamp:1.3.2

# 打开 http://localhost:3000 ；演示账号 admin / teacher / student，密码都是 123456
```

首次启动会创建 `data/pyenv` 虚拟环境（约 5~10 秒），期间站点已经可以访问，只是「运行代码」要等它就绪。

## 2. 用 Docker Compose（推荐）

仓库自带 [`docker-compose.yml`](../docker-compose.yml)：

```bash
# compose 会自动读取同目录的 .env 做变量替换，所以把密钥写进去最省事
echo "APP_SECRET=$(openssl rand -hex 32)" > .env

docker compose up -d --build     # 构建并后台启动
docker compose logs -f           # 看日志（含密钥来源、默认密码告警、Python 并发）
docker compose ps                # 状态 + 健康检查
docker compose down              # 停止（数据卷保留）
```

常用操作：

```bash
# 改密码（交互式隐藏输入）
docker compose exec codecamp node scripts/setup.js passwd admin

# 进容器看日志 / 数据目录
docker compose exec codecamp sh -c 'ls -lh /data; tail -n 50 /data/logs/app.log 2>/dev/null'

# 只备份数据库（WAL 模式下用 .backup 才安全；镜像里没有 sqlite3 CLI，用临时容器跑）
docker run --rm -v codecamp-data:/data -v "$PWD":/backup keinos/sqlite3 \
  /data/codecamp.db ".backup /backup/codecamp-$(date +%F).db"
```

## 3. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_SECRET` | 空（自动生成到 `/data/.app-secret`） | 令牌签名密钥，**长度 ≥ 32**。多实例部署必须显式设置成同一个值。 |
| `HOST` | `0.0.0.0`（镜像内固定） | 容器里不能用 `127.0.0.1`，否则端口映射访问不到。 |
| `PORT` | `3000` | 容器内监听端口；对外端口用 `-p` 或 `CODECAMP_PORT` 改。 |
| `CODECAMP_DATA_DIR` | `/data` | 数据目录，一般不要改。 |
| `PIP_INDEX` | 阿里云镜像 | 学生/老师 pip 装包的源，失败会自动回退官方源。 |
| `WX_APPID` / `WX_SECRET` | 空 | 接微信小程序时才需要；空着 Web 端完全正常。 |
| `PY_RUN_CONCURRENCY` | `min(4, CPU/2)` | 同时执行的 Python 进程数。小内存机器建议设成 1~2。 |
| `PY_RUN_QUEUE` | `60` | 排队上限，排满返回 429。 |
| `TRUST_PROXY` | 空 | 前面有 Nginx/Traefik 时设 `1`，限流才会按真实 IP 统计。 |
| `TZ` | `Asia/Shanghai` | 只影响容器内日志时间。 |

## 4. 数据卷、备份与迁移

```bash
# 备份整个数据目录（含数据库、上传素材、sb3、密钥）
docker run --rm -v codecamp-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/codecamp-data-$(date +%F).tar.gz -C /data .

# 恢复：先停容器，再用新卷解压
docker compose down
docker run --rm -v codecamp-data:/data -v "$PWD":/backup alpine \
  sh -c "rm -rf /data/* /data/.[!.]* && tar xzf /backup/codecamp-data-2026-12-02.tar.gz -C /data"
docker compose up -d
```

> 备份里包含 `codecamp.db`（账号密码哈希）和 `.app-secret`（令牌密钥），请按敏感数据保管。
> 想用宿主目录而不是命名卷：把 compose 里的 `codecamp-data:/data` 改成 `./data:/data`，并先 `sudo mkdir -p ./data && sudo chown -R 1000:1000 ./data`。

## 5. 升级

```bash
git pull                       # 或下载新的源码包
docker compose up -d --build   # 重新构建并用新镜像重建容器
```

- 数据卷不会被删除；`.env` 不会被覆盖。
- 升级到 1.3.1 之后签名密钥换了来源，**已登录用户需要重新登录一次**；如果之前没有设置 `APP_SECRET`，密钥会写到 `/data/.app-secret` 并在升级后继续沿用（前提是同一个数据卷）。
- 升级前建议先按上一节备份。

## 6. 资源限制与并发

```yaml
# docker-compose.yml 里按机器规格加
deploy:
  resources:
    limits:
      cpus: "2"
      memory: 2g
```

- 2 核 2G 的机器建议：`PY_RUN_CONCURRENCY=1`、`PY_RUN_QUEUE=30`。
- Python 每次运行有 15s 超时、32MB 单文件上限、2GB 虚拟内存上限（`ulimit`），输出截断 200KB。
- 上传：单个文件 8MB、请求体 30MB（`.sb3` 走流式上传，上限 40MB）。

## 7. 反向代理（可选）

容器本身是明文 HTTP，前面挂 Nginx / Caddy 时记得：

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  client_max_body_size 42m;      # 与 .sb3 上传上限匹配
  proxy_read_timeout 180s;       # Python 运行最长 15s，留足余量
}
```

同时给应用容器加 `-e TRUST_PROXY=1`（限流按真实 IP），并在代理层加 HTTPS：应用检测到 `X-Forwarded-Proto: https` 时会自动补 `Strict-Transport-Security`。

## 8. 安全说明（重要）

容器解决的是「部署与环境一致性」，**不是**学生代码的沙箱：

- 学生 Python 代码在容器内以 `node` 用户执行，**可以读写 `/data`**（包括 `codecamp.db`）。因此：
  - 不要把数据库口令、第三方密钥等放到同一个容器的环境变量或 `/data` 里；
  - 不要在同一容器里跑别的服务；
  - 需要更强隔离时，把 `python-runner` 拆成独立容器（或用 gVisor / Kata / Firecracker 跑这个镜像）。
- `APP_SECRET` 建议用环境变量传入而不是落盘：环境变量不会被透传给 Python 子进程（白名单机制），而 `/data/.app-secret` 文件对同用户可读。
- 镜像默认带 `cap_drop: ALL` 与 `no-new-privileges`（compose 里已配）；不要为了图方便加 `--privileged`。
- 公网部署前必须：改掉 `admin/teacher/student` 的默认密码（或在管理后台关掉「登录页演示账号按钮」）、设置 `APP_SECRET`、在代理层上 HTTPS。

## 9. 离线 / 内网部署

```bash
# 有网的机器
docker build -t codecamp:1.3.2 .
docker save codecamp:1.3.2 | gzip > codecamp-1.3.2.tar.gz

# 内网机器
gunzip -c codecamp-1.3.2.tar.gz | docker load
docker run -d --name codecamp -p 3000:3000 \
  -e APP_SECRET=... -v codecamp-data:/data codecamp:1.3.2
```

官方 Scratch 素材可以提前预热到数据卷里（可选）：

```bash
docker compose exec codecamp node scripts/fetch-scratch-assets.js --retry 2
```

## 10. 排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 启动即退出，日志提示「数据目录不可写」 | bind mount 权限不对：`sudo chown -R 1000:1000 <宿主目录>` |
| 端口映射后打不开 | 容器内 `HOST` 必须是 `0.0.0.0`（镜像已固定），检查 `-p` 与防火墙 |
| 「运行代码」报未检测到 Python | 自定义镜像时漏装 `python3-venv`；或首次启动 venv 还没建好（看日志「Python 运行环境就绪」） |
| pip 装包失败 | 内网无外网：设置可用的 `PIP_INDEX`；需要编译的包请基于本镜像另建带 `build-essential` 的变体 |
| 健康检查 unhealthy | `docker exec codecamp node -e "fetch('http://127.0.0.1:3000/api/site').then(r=>console.log(r.status))"` 看具体状态 |
| 忘记管理员密码 | `docker compose exec codecamp node scripts/setup.js passwd admin` |
