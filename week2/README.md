# Week2 · Web 远程采集指令与执行结果反馈

对应任务卡：**第 2 周 实现 Web 远程采集指令与执行结果反馈（理论 1 + 实践 3 学时）**

> 本周问题：点击「采集一次最新数据」，怎样证明开发板进行了**新采集**，而非页面重新显示了数据库中的旧值？

## 对照语义（必考）

| 按钮 | 服务端行为 | 证据 |
|---|---|---|
| 刷新已存数据 | 只 `GET /api/latest` | 无新 `request_id`；`mode=stored` |
| 采集一次最新数据 | `POST /api/collect` 创建 request | 板端 poll → 现场采样 → 带 `request_id` 回传 → completed |

**完成条件**：`readings.request_id` 匹配，且入库/采样时间不早于请求创建（允许 5s 时钟偏差）。  
**旧值不能冒充完成**；**超时 ≠ 硬件故障**。

## 架构

```
Web ──POST /api/collect──► Server(request submitted)
Board ──GET /api/cmd/pull?device=──► dispatched
Board ──POST /api/cmd/ack──────────► received
Board ──采样──► POST /api/ingest {request_id,sample_ts_ms,sample_seq,boot_id}
Server 校验 ──► completed | failed | timeout
```

指令通道：**板端轮询 HTTP**（不重写底层协议）。暂停周期上报时命令通道仍可用。

## 运行

```bat
:: 1) 服务端（默认 3001，避免与 week1 的 3000 冲突）
cd /d D:\ESP32\week2\server
node server.js

:: 2) 模拟开发板（无硬件时）
node simulate-board.js 709C 1000 http://127.0.0.1:3001
:: 终端输入 offline / online / fail 可切换模式

:: 3) 仪表
http://127.0.0.1:3001/?device=709C

:: 4) 验收测试
cd /d D:\ESP32\week2\server
node test/remote-collect.test.js

:: 5) 课程页（cwd）
http://127.0.0.1:3001/  或直接打开 D:\ESP32\index.html
```

板子接电脑时：`W2_INGEST_URL=http://<电脑局域网IP>:3001/api/ingest`，并放行防火墙 TCP 3001。

## API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/collect` | `{device_id, sensor?, pause_periodic?}` → `request_id` |
| GET | `/api/cmd/pull?device=` | 板端领取指令；含 `pause_periodic` |
| POST | `/api/cmd/ack` | 设备接收回执 |
| POST | `/api/cmd/result` | 设备失败回执 |
| POST | `/api/ingest` | 观测；可选 `request_id, sample_ts_ms, sample_seq, boot_id` |
| GET | `/api/latest?device=` | 已存最新值（刷新路径） |
| GET | `/api/requests?device=` | 请求列表 |
| GET | `/api/requests/:id` | 单条 + 关联观测 |
| POST | `/api/pause` | 设置设备周期上报暂停 |

## 状态机

`submitted → dispatched → received → completed | failed | timeout`

- 超时：`PULL_TIMEOUT_MS`（默认 8s，submitted 未被领取）或 `RESULT_TIMEOUT_MS`（默认 12s，已领取未完成）
- 重复点击：每次新 `request_id`，并行排队
- 关机：不 poll → timeout；旧值不能改标为本次完成

## 固件

`firmware/main/cmd_channel.c` 提供轮询/ack/collect/pause 语义，**沿用 week1 驱动**。

**编译路径（本机已验证的 IDF 包装方式）**：

```bat
:: 将 week2/firmware/main/* 合入 week1_iot/firmware/main/ 覆盖/并列
:: 确保 main/CMakeLists.txt 的 SRCS 含 cmd_channel.c，REQUIRES 含 esp_timer / json
cd /d D:\ESP32\week1_iot\firmware
:: 用 week1 的 idf_run.py 包装（勿直接跑 idf.py）
:: Python: C:\Users\user\.espressif\python_env\idf6.0_py3.13_env\Scripts\python.exe
:: Script: D:\ESP32\.workbuddy-ai\idf_run.py  + D:\ESP32\esp\6.0.3\esp-idf\tools\idf.py
:: 命令: idf.py build
:: 烧录: D:\ESP32\week1_iot\flash-com4.bat
```

合入要点：

1. `cmd_bind_temp_reader(chip_temp_read)` + `cmd_task_start()` 在 Wi-Fi/NTP 就绪后调用
2. `sample_task` 循环内：`if (cmd_periodic_paused()) { vTaskDelay(...); continue; }`
3. 板端 `CONFIG_W2_INGEST_URL=http://<电脑IP>:3001/api/ingest`
4. `firmware/CMakeLists.txt` 与 `firmware/main/CMakeLists.txt` 已给出组件注册模板

## 目录

```
week2/
├── README.md
├── docs/compose/spec/remote-collect.md
├── server/
│   ├── server.js
│   ├── simulate-board.js
│   ├── public/{index.html,app.js,styles.css}
│   └── test/remote-collect.test.js
└── firmware/main/{cmd_channel.c,cmd_channel.h,app_main.c,Kconfig.projbuild}
```

课程讲解与浏览器内演示入口：`D:\ESP32\index.html`。

## 真板当堂验证（2026-09-21 · ESP32-S3-EYE @ COM4 · 709C）

| 步骤 | 证据 |
|---|---|
| 烧录 week2 指令通道固件 | `week1_iot` 合入 `cmd_channel.c`，`W1_INGEST_URL=:3001` |
| 板端 poll | 串口 `CMD: poll http://10.1.41.11:3001/api/cmd/pull?device=709C` |
| 采集一次 | `req_mumheum9_bd9cd7` → **completed**，`observation_id=93271`，`temp_c=45.6`，`request_id` 对齐 |
| 串口证据链 | `GET pull body=...request_id=...` → `PULL` → `COLLECT {...,"request_id":"...","sample_seq":1}` → `POST 200` |
| 暂停周期上报 | `POST /api/pause` + `pause_periodic:true` 后再 collect 仍 **completed**（命令通道未断） |
| 刷新不造 request | `/api/latest` `mode=stored`，requests 计数 4→4 |
| 关机/离线超时 | `device=OFFLINE` → **timeout**，无 `observation_id`，旧值不冒充完成 |

## 提交与迁移

1. 远程采集功能（服务端 + Web + 模拟器/固件）
2. 请求—设备回执—新观测记录（SQLite `requests` + `readings.request_id`）
3. 首版状态图（页面内联 SVG + 本 README）
4. 个人项目：为一个动作增加执行结果追踪（套用 request_id + 状态机）
