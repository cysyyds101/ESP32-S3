# Week3 · 按键触发与物理反馈闭环

对应任务卡：**第 3 周 按键触发与物理反馈闭环（理论 1 + 实践 3 学时）**

> 本周问题：佩戴者按下按键，自己和查看信息的人分别应获得什么反馈？

## 对照语义（必考）

| 状态 | 含义 | 证据 | 谁可见 |
|---|---|---|---|
| **本地已确认** | 按键触发，设备已执行反馈动作（灯/亮屏/蜂鸣） | 本地事件 + 反馈时间戳 | 佩戴者 |
| **远端已接收** | VPS（教学接收端）拿到求助事件 | `help_request` 入库 + `received_ms` | 佩戴者 + 查看者 |
| **查看者已回应** | 查看者对该请求执行了 `ack / calling / message` 等 | `responded_ms` + `response_kind` + `responded_by` | 佩戴者 + 查看者 |
| **已取消** | 佩戴者或查看者取消求助 | `cancelled_ms` + `cancelled_by` | 双方 |
| **已超时** | 教学接收端未收到 / 查看者未在窗口内回应 | `expired_ms`，中性文案 | 双方 |

**强制规则**：

- 断开外网 / 网络失败后 → 本地反馈 **仍然可以** 触发，UI 可显示「本地已确认」，**不得** 显示「对方已收到」。
- 佩戴者 UI 看到「远端已接收」「查看者已回应」前，必须有对应的服务端时间戳证据。
- 没有 `response_kind` 的请求，佩戴者端不得渲染为「已回应」。

## 架构

```
Wearer(Web/模拟器) ──POST /api/help/trigger──► Server(help_request received)
                                                  │
  本地反馈立即点亮/蜂鸣 ◄──────┐                │
                                              │
Viewer(Web 收件箱) ◄──GET /api/help/list──────┘
       │
       └──POST /api/help/respond ──► status=viewer_responded
       └──POST /api/help/cancel  ──► status=cancelled
Wearer ◄──GET /api/help/:id/poll─► 拿到回应/取消，更新本地反馈
```

复用 week2 服务端框架（express + sqlite3），仅新增 help 事件表与 API；不引入固件、不拨打真实求救电话。

## 运行

```bat
:: 1) 复用 week2 服务端
cd /d D:\ESP32\week2\server
node server.js

:: 2) 当堂访问（建议同一浏览器窗口切换两个标签）
http://127.0.0.1:3001/wearer.html        佩戴者模拟器（按键触发、本地反馈）
http://127.0.0.1:3001/help.html          查看者收件箱

:: 3) 验收测试
node test/button-feedback-loop.test.js

:: 4) 课程页与流程图见 week3/docs/compose/spec/button-feedback-loop.md
```

## API 一览（第 3 周新增）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/help/trigger` | `{device_id, source?}` → `{request_id, received_ms}` |
| GET  | `/api/help/list?device=&limit=` | 查看者收件箱（按 `created_ms DESC`，含所有状态） |
| GET  | `/api/help/active?device=` | 仅 `remote_received` 的未处理请求 |
| GET  | `/api/help/:id` | 单条 + 完整证据 |
| GET  | `/api/help/:id/poll?since_ms=` | 佩戴者轮询回应/取消；304/空 时 `changed=false` |
| POST | `/api/help/respond` | `{request_id, kind, text?, respond_by?}` → `viewer_responded` |
| POST | `/api/help/cancel` | `{request_id, cancelled_by}` → `cancelled` |
| POST | `/api/help/expire` | `{request_id, reason?}` → `expired`（测试/教学用） |

默认超时：`HELP_EXPIRE_MS=60000`；可经环境变量覆盖。

## 三课接口字段核对（本周首次对账）

| 字段 | Week1 | Week2 | Week3 |
|---|---|---|---|
| `device_id` | ✓ 上传观测 | ✓ 指令/观测 | ✓ 求助事件 |
| `request_id` | — | ✓ `requests.request_id` | ✓ `help_requests.request_id` |
| `action` | 隐式 upload | `collect_once` | `help_request` |
| `status` | — | submitted/dispatched/received/completed/failed/timeout | remote_received/viewer_responded/cancelled/expired |
| `created_ms` / `received_ms` | `ts_ms` / `received_ms` | `created_ms` / `received_ms` | `created_ms` / `received_ms` / `responded_ms` / `cancelled_ms` |

公共要求：字符串字段 UTF-8，`device_id` 限定 `[A-Za-z0-9_-]` 且长度 32 内，所有服务端时间戳为毫秒整数（UTC）。

## 当堂验证（首次端到端走查）

| 步骤 | 期望证据 |
|---|---|
| 佩戴者点击触发按钮 | 本地 UI 立即点亮「本地已确认」；服务端 `help_request` 入库 |
| 断网后再次触发 | 本地「本地已确认」仍亮起；UI 不得显示「远端已接收」；服务端不生成新事件 |
| 查看者点击「回应」| `status=viewer_responded`，佩戴端 `poll` 拿到 `response_kind` |
| 查看者点击「取消」| `status=cancelled`，`cancelled_by=viewer` |
| 佩戴者点击「取消」| 已送达 VPS 的请求变为 `cancelled`，查看者端列表同步 |
| 超过 `HELP_EXPIRE_MS` 无回应 | `status=expired`，两边中性提示 |

## 目录

```
week3/
├── README.md                                  本文件
└── docs/compose/spec/button-feedback-loop.md  设计规格（状态机/契约/任务清单）

week2/server/   （扩展）
├── server.js             新增 help_requests 表与 /api/help/* API
├── public/help.html      查看者收件箱
├── public/wearer.html    佩戴者模拟器
└── test/button-feedback-loop.test.js   自动化测试
```

## 个人项目（可选延伸）

- 为任意已有动作增加「双通道反馈」（本地 + 远端），套用本周 `help_request` 状态机与取消语义。
- 为佩戴者模拟器增加「心跳上报」，与 week1 的周期上报字段对齐。
