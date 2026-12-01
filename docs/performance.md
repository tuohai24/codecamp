# 性能改造与实测结果

测试环境：Node.js v22.18.0、本机回环网络、Chromium（Playwright）、桌面视口 1440×900。基准版本和优化版本使用同一份隔离数据库副本，避免改动真实数据。

## 1. 首页浏览器指标

同一脚本 `perf-baseline.mjs` 分别访问 `#/`，采集首次加载资源与 Paint Timing。

| 指标 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| 请求数 | 26 | 11 | -57.7% |
| 传输体积 | 1,597,138 B | 111,695 B | **-93.0%** |
| 解码后资源 | 1,753,296 B | 195,352 B | -88.9% |
| `/api/site` 次数 | 2 | 1 | -50% |
| 首屏加载视图模块 | 9 个 | 1 个 | 按路由加载 |
| DOMContentLoaded | 420 ms | 84–120 ms | 约 -71% 至 -80% |
| First Contentful Paint | 504 ms | 120–159 ms | 约 -69% 至 -76% |

优化后数据来自两次独立运行；浏览器指标存在本机抖动，因此给出范围。

## 2. 大静态脚本

`/vendor/scratch-gui/scratch-gui.js` 源文件 18.16MB。

| 场景 | 优化前 p50 | 优化后 p50 | 变化 |
| --- | ---: | ---: | ---: |
| `Accept-Encoding: gzip` | 685.35 ms | 20.91–21.26 ms | **-96.9%** |
| 压缩后传输 | 5,797,018 B | 5,777,524 B | -0.3% |

优化前每次请求都在事件循环中实时压缩 18MB 脚本。现在部署期生成 `.gz` sidecar，服务端直接以 `Content-Length` 流式返回，不再占用请求主线程压缩。

预压缩命令：

```bash
npm run precompress
```

脚本处理 `public/` 中超过 128KiB 的文本资源；`public/**/*.gz` 是部署产物，不提交仓库。

## 3. API 延迟

| 接口 | 优化前 p50 | 优化后 p50 |
| --- | ---: | ---: |
| `GET /api/site` | 6.95 ms | 0.69–0.77 ms |
| `GET /api/projects?limit=24&sort=new` | 9.43 ms | 0.85–1.06 ms |

本机数值只用于横向比较，不代表生产网络延迟。

## 4. 关键实现

- 路由级动态 `import()`，首页只加载 `home.js`；导航使用路由序号、`AbortController` 和 view cleanup。
- `/site`、`/auth/me` 并行启动并 single-flight；首页复用 `state.site`。
- 作品详情并行请求作品与评论；评论提交后只刷新评论区，避免重复计数和播放器重建。
- 静态文本资源异步压缩；超过 512KiB 的文件使用流式 gzip；有效 `.gz` sidecar 直接返回。
- 字体从 1.5MB TTF 预加载改为 75KB WOFF2 子集预加载。
- SB3 上传流式写入同目录临时文件，校验 ZIP 头后原子 rename；下载使用 `createReadStream`。
- SQLite 增加发布列表、班级和提交记录索引；数据目录支持 `CODECAMP_DATA_DIR` 隔离。
- Studio 保存使用 revision 队列：并发单飞、尾随保存、发布等待最新内容；旧响应不能把新修改标成已保存。

## 5. 复测方式

```bash
PORT=3120 CODECAMP_DATA_DIR=/tmp/codecamp-perf-data node server.js
BASE=http://127.0.0.1:3120 OUT=/tmp/perf-after.json node /tmp/pw/perf-baseline.mjs
```

复测前先运行 `npm run precompress`，并确认响应头包含 `Content-Length`（命中 sidecar）而不是 `Transfer-Encoding: chunked`（实时压缩）。
