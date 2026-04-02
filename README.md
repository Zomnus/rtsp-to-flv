# RTSP to FLV 流媒体转换器

一个基于 `Node.js + FFmpeg + node-media-server + SQLite` 的 RTSP 转 HTTP-FLV 管理控制台，适合局域网摄像头转发、浏览器预览和多路流集中运维。

## 项目概览

核心链路：

```text
RTSP 摄像头 / NVR
        │
        ▼
FFmpeg 转换进程
  RTSP -> RTMP
        │
        ▼
Node Media Server
  RTMP -> HTTP-FLV
        │
        ▼
浏览器控制台 / flv.js 播放
```

当前项目除了转换链路，还包含：

- 流配置管理与持久化
- 单流启动、停止、删除、测试
- 批量一键启动 / 一键停止
- 独立的流转换监控服务
- Docker 容器与宿主机性能监控
- 前端搜索、分页、状态汇总、测试播放

## 目录结构

```text
.
├── docker-compose.yml
├── README.md
├── server
│   ├── Dockerfile
│   ├── index.js
│   ├── package.json
│   └── stream-monitor.js
├── web
│   ├── app.js
│   ├── index.html
│   ├── style.css
│   ├── flv.min.js
│   └── chart.umd.min.js
└── nginx
    ├── Dockerfile
    └── nginx.conf
```

说明：

- [server/index.js](/Users/zhangxiaoqiang/Documents/WorkSpace/rtsp-to-flv/server/index.js) 负责 API、SQLite、FFmpeg 拉起、Docker 监控接口。
- [server/stream-monitor.js](/Users/zhangxiaoqiang/Documents/WorkSpace/rtsp-to-flv/server/stream-monitor.js) 负责流转换健康检查、失败重试、手动停止抑制。
- [web/app.js](/Users/zhangxiaoqiang/Documents/WorkSpace/rtsp-to-flv/web/app.js) 负责流列表、分页、搜索、批量操作和测试播放。

## 功能特性

- 支持 RTSP 实时转 HTTP-FLV，浏览器可直接播放。
- 支持多路流统一管理，配置保存在 SQLite。
- 支持单流启动 / 停止 / 删除 / 测试。
- 支持批量一键启动、一键停止。
- 流转换启动后由独立监控服务接管，异常时自动重试，默认最多 3 次。
- 连续失败后会更新流状态，并展示错误摘要。
- 手动停止或批量停止后，不会再被监控服务自动拉起。
- 管理台支持流名称搜索、最新流优先展示、分页和状态汇总。
- 添加新流面板默认折叠，减少主界面干扰。
- Docker 监控面板展示容器 CPU、内存、网络、运行时间，并对比宿主机。
- 内置测试流，可在无真实摄像头时验证播放链路。
- 前端减少非必要确认弹框，成功操作以轻提示或必要信息为主，失败时再明确提示。

## 快速启动

首次启动：

```bash
docker compose up -d --build
```

查看日志：

```bash
docker compose logs -f rtsp-to-flv
```

停止服务：

```bash
docker compose down
```

代码更新后建议重建：

```bash
docker compose build --no-cache rtsp-to-flv
docker compose up -d
```

管理界面默认访问地址：

```text
http://<服务器IP>:3000
```

## 端口说明

| 端口 | 用途 |
|------|------|
| 3000 | API 服务 + 管理界面 |
| 1935 | RTMP 推流端口 |
| 8080 | HTTP-FLV 播放端口 |

## 数据持久化

流配置保存在 SQLite：

- 容器路径：`/app/data/streams.db`
- Compose volume：`stream-data`

容器重建后，流配置默认会保留。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | API 服务端口 |
| `DATA_DIR` | `/app/data` | SQLite 数据目录 |
| `CORS_ORIGIN` | `*` | CORS 允许来源 |
| `MAX_RETRIES` | `3` | 流转换最大重试次数 |
| `RETRY_DELAY_MS` | `5000` | 初始重试间隔，后续指数退避 |
| `MONITOR_INTERVAL` | `10` | 流监控轮询周期，单位秒 |
| `STREAM_PROGRESS_TIMEOUT_MS` | `20000` | 无有效进度输出超时时间 |
| `STREAM_STARTUP_GRACE_MS` | `15000` | 启动宽限时间 |
| `STREAM_PROBE_TIMEOUT_MS` | `6000` | `ffprobe` 探测超时 |

## 流转换与监控逻辑

### 启动流程

1. 前端调用启动接口。
2. 服务端更新流状态为运行中。
3. `FFmpeg` 启动，将 RTSP 推到 `rtmp://localhost:1935/live/<streamName>`。
4. `stream-monitor` 开始接管该流，监听进度输出和异常退出。

### 监控流程

- 正常运行时，监控模块根据 `stdout/stderr` 中的进度信号刷新心跳。
- 超过超时时间无有效输出，会判定转换进程异常。
- 异常退出后按退避策略自动重试。
- 达到最大重试次数后，流状态会更新为失败并带摘要信息。

### 手动停止逻辑

- 单流停止和一键停止都会调用统一的 `streamMonitor.stop(...)`。
- 停止时会清理：
  - 活跃的 `ffmpeg` 进程
  - 等待中的重试定时器
  - 正在排队或执行中的探测任务
- 同时会给该流打上“手动停止抑制”标记。
- 只有用户再次显式点击启动，才会解除抑制并重新进入监控。

## Docker 监控说明

监控接口包括：

- `/api/docker/stats`
- `/api/docker/containers`
- `/api/docker/system`

当前展示的数据包括：

- 容器 CPU
- 容器内存
- 容器网络速率
- 容器运行时间
- 宿主机 CPU
- 宿主机内存
- 宿主机运行时间

说明：

- 宿主机 CPU 采样与容器 CPU 采样已拆分，不再复用同一套状态。
- 容器 CPU 按真实时间差与 cgroup 使用量计算。
- 在 Docker Desktop for macOS / Windows 环境中，界面上的“宿主机”更接近 Docker VM，而不是物理机器本机。

## 前端界面说明

当前管理台已经做了几轮整理：

- 添加新流面板默认折叠，按需展开。
- 流列表默认每页显示 3 条，可手动输入调整。
- 支持按流名称实时搜索。
- 最新添加的流排在最前面。
- 流列表分为内容区、状态区、操作区，视觉层级更清晰。
- 操作按钮尺寸和布局已适配，尽量避免操作区换行。
- 流状态、重试状态、失败摘要会同步到列表和顶部汇总。

## 本地测试

无真实摄像头时，可用测试流验证：

1. 打开控制台页面。
2. 点击“生成测试流”。
3. 等待几秒后，在测试播放区域拉取生成的 FLV 地址。
