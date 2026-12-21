# PulsePage — 自托管服务状态监控页

零第三方依赖的服务状态监控页，仅使用 Node.js 内置模块（`node:http` / `node:https` / `node:sqlite` / `node:fs`）。单文件 `server.js`，无需 `npm install`。

## 功能

- **配置文件驱动**：`config.json`（JSON 数组）定义监控目标
- **定时探测**：内置 `setInterval` 每分钟探测全部目标（HTTP 请求，记录状态码 / 耗时 / 错误）
- **SQLite 历史**：结果存入 `DATA_DIR/pulse.sqlite`，自动清理 30 天前的数据
- **深色状态页**：每个目标一张卡片——名称、当前状态（🟢 正常 / 🟡 无数据 / 🔴 故障）、今日可用率、平均延迟、最近 24 小时逐小时可用比例条状图（纯 CSS div）
- **只读**：页面与管理接口均无需登录；`config.json` 由文件编辑

## API

| 接口 | 说明 |
|---|---|
| `GET /` | 深色状态页（HTML） |
| `GET /api/status` | JSON：全部目标当前状态、今日可用率、平均延迟、24h 每小时比例 |
| `GET /api/history?name=目标名&limit=100` | JSON：该目标最近记录（按时间倒序） |

## config.json 格式

```json
[
  {
    "name": "百度",
    "url": "https://www.baidu.com",
    "method": "GET",
    "timeout_ms": 5000,
    "expect_status": [200, 301]
  }
]
```

- `name`、`url` 必填；`method` 默认 `GET`
- 期望状态码：默认接受 `2xx` / `3xx`；可用 `expect_status` 指定单个或数组
- `timeout_ms` 默认 `5000`

## 运行

```bash
PORT=3000 DATA_DIR=./data node server.js
```

环境变量：

- `PORT`：监听端口，默认 `3000`
- `DATA_DIR`：数据目录（存放 `pulse.sqlite`），默认 `./data`
- `CONFIG_PATH`：配置文件路径，默认 `./config.json`

## 配置热加载

修改 `config.json` 后两种方式生效：

1. **SIGHUP**：`kill -HUP <pid>` 立即重读配置
2. **自动**：每 5 分钟自动重新读取一次

读取失败（如 JSON 语法错误）时保留原配置继续运行，并在日志中报错。

## Docker

```bash
docker build -t pulsepage .
docker run -d --name pulsepage -p 3000:3000 \
  -v $(pwd)/config.json:/app/config.json:ro \
  -v pulsepage-data:/app/data \
  pulsepage
```

向容器发 SIGHUP：`docker kill -s HUP pulsepage`

## 许可证

MIT © 2026 hutututu008
