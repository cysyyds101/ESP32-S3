---
feature: remote-collect
status: delivered
updated: 2026-09-12
branch: week2-remote-collect
commits: (working tree · 未提交)
---

# Week2 Remote Collect · Web 远程采集指令与执行结果反馈

## Report

**What was built** — 第 2 周「远程采集指令与执行结果反馈」完整最小闭环：服务端创建 `request_id` 并跟踪 `submitted → dispatched → received → completed | failed | timeout`；板端/模拟器通过 HTTP `GET /api/cmd/pull` 领取指令、ack 后现场采样，观测携带 `request_id / sample_ts_ms / sample_seq / boot_id` 回传；服务端仅在「request_id 严格匹配 + 入库/采样时间不早于请求」时 completed，旧库值不能冒充完成，超时中性展示且 ≠ 硬件故障。Web 仪表区分「刷新已存数据」（只读库）与「采集一次最新数据」（创建请求）并展示证据链；`D:\ESP32\index.html` 课程页含讲解、状态图与浏览器内交互演示。固件提供 `cmd_channel` 模板（合入 week1 后 `idf.py build`），当堂无板时以 `simulate-board.js` 完成验证。

**Verification** —
- `node test/remote-collect.test.js` → **28 passed, 0 failed**（含旧值拒绝完成、重复 request_id、并发 pull 仅一次 dispatch、offline→timeout、fail、pause）
- E2E：`node server.js` + `node simulate-board.js 709C` → `POST /api/collect` → completed，温度相对 stored 上升，`observation.request_id` 对齐
- 文件齐备：`week2/server`、`week2/firmware/main`、`week2/docs/compose/spec/remote-collect.md`、`D:\ESP32\index.html|styles.css|app.js`

**Journey log** —
1. 工作区选在新建 `D:\ESP32\week2`（不改 week1_iot main）；指令通道定为板端轮询 HTTP。
2. 并发 pull 曾把同一 command 发给两个执行者 — 用 `UPDATE ... AND status='submitted'` + `this.changes` 门闩修复。
3. 评审指出固件桩未接线 / `cmd_bind_sensor` 签名不一致 — 已改为 `cmd_bind_temp_reader` + CMake 模板 + README 合入编译步骤。
4. 时间线 UI 在 `completed` 时不会点亮前三步 — 已按终态推导 done 标志。
5. `pause_periodic:false` 不再粘住设备标志；仪表增加「恢复周期上报」。

## [S1] Problem

第 1 周页面上的「最新值」只是 `/api/latest` 对 SQLite 的再读。学生点击「采集一次最新数据」时，**无法区分**：

1. 开发板真的执行了一次**新采样**并回传；还是
2. 页面只是重新显示了数据库里**已经存在的旧值**。

本周必须让每次远程采集都有可核对的证据链：`request_id` → 设备回执 → **带 request_id 的新观测** → 完成/失败/超时。超时不得用旧值冒充完成，也不得直接判定硬件故障。

## [S2] Design

### S2.1 对照语义（本周核心）

| 操作 | 行为 | 证据 |
|---|---|---|
| **刷新已存数据** | Web 只 `GET /api/latest` / `GET /api/requests`，**不创建** request | 无新 `request_id`；值不变则说明库中无更新 |
| **采集一次最新数据** | `POST /api/collect` 创建 request → 板端轮询领取 → 现场采样 → 带 `request_id` 回传 → 服务端完成 | 新 `request_id` + `sample_ts_ms` + `sample_seq` + 观测行 ID |

**完成条件（服务端强制）**：仅当同时满足

1. `readings.request_id` **严格等于**该 pending/acked 请求的 `request_id`；
2. 该 reading 的 `received_ms >= requests.created_ms`（服务端时钟）；
3. 若 reading 带 `sample_ts_ms > 0`，则 `sample_ts_ms >= requests.created_ms - CLOCK_SKEW_MS`（默认 5000ms）；
4. 完成 UPDATE 检查 `this.changes`，避免并发二次 completed 谎报。

不满足 → **不得**把请求标为 completed，也不得把旧 reading 关联上去。

### S2.2 目标设备与传感源

| 字段 | 值 |
|---|---|
| device_id | `709C`（ESP32-S3-EYE MAC 后 4 位）或模拟器自定 |
| 默认传感源 | `chip_temp`（EYE 无板载 IMU） |
| 可选 | 外接 MPU6050 时 `mpu6050` |
| action | 仅 `collect_once`（本周） |

### S2.3 指令通道：板端轮询（不重写底层协议）

沿用 HTTP。板端独立 `cmd_task` 周期拉取，与周期上报任务解耦。

```
Web ──POST /api/collect──► Server 创建 request(status=submitted)
                              │
Board ──GET /api/cmd/pull?device=──┘  领取 → status=dispatched（并发仅 changes=1 的赢家）
Board ──POST /api/cmd/ack───────────► status=received（设备接收回执）
Board ──现场采样──► POST /api/ingest {request_id, sample_ts_ms, sample_seq, boot_id}
                              │
Server 校验完成条件 ──► status=completed + observation_id
                 否则 ──► 保持 / failed
Server 定时扫描超时 ──► status=timeout
```

**暂停周期上报**：`GET /api/cmd/pull` 响应含 `pause_periodic`。板端 `sample_task` 为 true 时跳过 ingest（命令通道仍 poll）。`POST /api/collect` 显式传入 `pause_periodic: true/false` 时会同步 `device_flags`。

**重复点击**：每次 `POST /api/collect` 生成**新的** `request_id`，并行排队；板端按 pull 顺序逐条执行。

**关机**：板端不 poll → `pull_deadline_ms` 过期 → `timeout`。旧值不能改标为本次 completed。

### S2.4 请求状态机（首版）

```
submitted ──pull──► dispatched ──ack──► received ──ingest+校验──► completed
    │                  │                  │                          ▲
    │                  │                  └──板端上报失败──────────► failed
    │                  └──超时────────────────────────────────────► timeout
    └──超时（从未被 pull）────────────────────────────────────────► timeout
```

超时文案：`超时不等于硬件故障：可能关机、Wi-Fi 弱、指令未送达或仍在执行。`

### S2.5 数据模型

`requests` + `readings` 扩展字段见实现（`request_id, sample_ts_ms, sample_seq, boot_id`）+ `device_flags.pause_periodic`。

### S2.6 HTTP 契约

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/collect` | `{device_id, sensor?, pause_periodic?}` → `request_id` |
| GET | `/api/cmd/pull?device=` | 板端领取；`{ok, command\|null, pause_periodic}` |
| POST | `/api/cmd/ack` | 设备接收回执 |
| POST | `/api/cmd/result` | 板端失败回执 |
| POST | `/api/ingest` | 可选 `request_id, sample_ts_ms, sample_seq, boot_id` |
| GET | `/api/latest` | `mode=stored` + 该设备最近 `last_request_id` |
| GET | `/api/requests` / `/api/requests/:id` | 请求列表 / 单条+观测 |
| POST | `/api/pause` | `{device_id, paused}` |
| GET | `/api/health` | 超时与完成规则说明 |

默认：`PULL_TIMEOUT_MS=8000`，`RESULT_TIMEOUT_MS=12000`，`CLOCK_SKEW_MS=5000`。

### S2.7–S2.9 Web / 板端 / 课程页

见 `week2/server/public/`、`week2/server/simulate-board.js`、`week2/firmware/`、`D:\ESP32\index.html`。

## [S3] Out of Scope

- 不重写底层通信协议（无 MQTT/WebSocket）
- 不做 TLS/mTLS、签名 token
- 不做多指令类型（仅 `collect_once`）
- 不部署正式 VPS；不迁移 week1 历史库
- 硬件不在位时以模拟器为权威验证路径

## Tasks

- [x] T1: Scaffold week2 server + public + package + git branch — acceptance: `npm install` 成功，`node server.js` 监听 3001 (covers: S2)
- [x] T2: Server requests/commands API + completion rules + timeout sweeper — acceptance: 28 项测试通过 (covers: S2.1 S2.3 S2.4 S2.5 S2.6)
- [x] T3: Web dashboard 刷新 vs 采集 + 状态时间线 + 证据卡 — acceptance: 两按钮、时间线、request_id 证据、状态图 (covers: S2.7 S2.4)
- [x] T4: simulate-board 指令轮询/ack/采集/暂停/离线/失败 — acceptance: E2E completed + 测试 timeout/fail 路径 (covers: S2.3 S2.8)
- [x] T5: firmware cmd_channel + CMake 模板 + README 合入编译步骤 — acceptance: 源码/头文件/CMake 就绪；无硬件以模拟器为准 (covers: S2.3 S2.8)
- [x] T6: D:\ESP32 课程页 index.html/styles.css/app.js — acceptance: 可打开，含讲解、状态图、交互演示 (covers: S2.9 S2.1)
- [x] T7: README + 当堂验证 + 状态图 — acceptance: README/课程页覆盖运行、验证、超时语义 (covers: S2.4 S2.9)
