---
feature: button-feedback-loop
status: delivered
updated: 2026-09-30
branch: week3
commits: cf3ffdc..b0b5c55
---

# Button Feedback Loop · 按键触发与物理反馈闭环

## Report

**What was built** — 第 3 周「按键触发与物理反馈闭环」：在 week2 服务端上扩展出独立的 `help_requests` 表与 `/api/help/*` 8 个端点，实现触发 → 本地反馈 → 远端接收 → 查看者回应/取消/超时 的完整证据链。新增 `public/wearer.html`（佩戴者模拟器，本地反馈与网络解耦，含离线模式开关、beep 合成、状态屏、poll 同步）与 `public/help.html`（查看者收件箱，按证据链展示 + 四种回应 + 取消，终态禁用操作）。规则严格：佩戴者 UI 在 fetch 成功前不得渲染「远端已接收」；离线模式下本地反馈仍可点亮。

**Verification** —
- `node test/button-feedback-loop.test.js` → **39 passed, 0 failed**（含并发门闩、终态守卫、sweep 自动 expir、参数校验、poll `changed` 语义）
- `node test/remote-collect.test.js` → **28 passed, 0 failed**（Week2 回归，确认 week3 扩展未破坏原有 contract）
- E2E walk：`node server.js` → `trigger` 返回 201 / `remote_received`，`respond` 一次成功，`wearer.html` 15.6KB、`help.html` 10.0KB、`/api/health` 暴露 `help_expire_ms`
- 文件齐备：`week3/README.md`、`week3/docs/compose/spec/button-feedback-loop.md`、`week2/server/server.js` 扩展、`week2/server/public/{wearer,help}.html`、`week2/server/test/button-feedback-loop.test.js`

**Journey log** —
1. 工作区选在 `D:\ESP32` 原地 `week3` 分支（保留未提交 week2 摄像头改动，避免 worktree 丢失工作）。
2. 服务端选择「扩展 week2」（用户决策）而不是新建 week3/server，便于复用 SQLite/端口/`device_id`/`safeDev` 校验。
3. 证据链用「服务端只记能观测到的字段」原则：`local_confirmed` 仅在佩戴者客户端，服务端从不写入；`already_final` 返回而非报错，让查看者并发点按钮也能安全。
4. `respond`/`cancel` 终态守卫由 `UPDATE ... AND status='remote_received'` + `this.changes` 实现，与 week2 的 `pull` 门闩风格一致。
5. 离线模式在客户端完全屏蔽 fetch；服务端无需分支，规则简化。


## [S1] Problem

第 1、2 周工程解决的是「数据流回」与「执行结果证据」。第 3 周的问题是：**佩戴者按下求助按键后，他本人和查看信息的人分别应当获得什么样的反馈？** 工程上常见的错误是把三种「收到」混为一谈：

1. **本地已确认** — 设备自身已执行反馈动作（亮灯、屏幕、蜂鸣），即使没有网络也能成立；
2. **远端（VPS/教学接收端）已接收** — 求助事件已经落到服务端并生成 `help_request`；
3. **查看者已回应** — 一个具体的人对该请求执行了 `ack / calling / message` 等动作。

当堂规则要求：**无远端接收证据时不得显示「对方已收到」**；**断开外网后本地反馈仍然可以触发**。本周必须在服务端、佩戴者 UI、查看者收件箱上分别给出可核对的证据链，并显式支持取消与超时。

## [S2] Design

### S2.1 对照语义

| 按钮 / 动作 | 服务端行为 | 证据字段 | 谁可见 |
|---|---|---|---|
| 佩戴者**触发** | 本地 UI 立即「本地已确认」；`POST /api/help/trigger` 尝试把事件送到 VPS | 本地：UI 状态；服务端：`request_id` + `created_ms` + `received_ms` | 佩戴者（本地） + 服务端 |
| 佩戴者**取消** | `POST /api/help/cancel {cancelled_by:'wearer'}` | `cancelled_ms` + `cancelled_by='wearer'` | 双方 |
| 查看者**回应** | `POST /api/help/respond {kind, text}` | `responded_ms` + `response_kind` + `responded_by` + `response_text` | 双方 |
| 查看者**取消** | `POST /api/help/cancel {cancelled_by:'viewer'}` | `cancelled_ms` + `cancelled_by='viewer'` | 双方 |
| 教学端**超时** | 定时扫描：`remote_received` 且 `created_ms + HELP_EXPIRE_MS < now` → `expired` | `expired_ms` | 双方（中性文案） |

### S2.2 状态机

服务端状态：

```
remote_received ──respond──► viewer_responded
       ├──cancel(wearer/viewer)──► cancelled
       └──超时扫描──────────────► expired
```

- 终态集合：`{viewer_responded, cancelled, expired}`；一旦进入终态，不再接受其他动作，对应 API 返回 `already_final` 并保持证据不变。
- 同一 `request_id` 上的响应/取消由 `UPDATE ... AND status='remote_received'` + `this.changes` 门闩保护，避免并发抢答。

佩戴者客户端状态（浏览器模拟器内维护）：

```
idle ──press──► triggered ──本地反馈──► local_confirmed
                          │
                          ├──POST 成功────► remote_received
                          │                     ├──viewer_responded (poll)
                          │                     ├──cancelled (poll / 佩戴者按钮)
                          │                     └──expired (poll)
                          │
                          └──POST 失败──► local_confirmed_only（仅本地可见）
```

客户端强制：`local_confirmed` 永远在 `remote_received` 之前展示；服务端返回前 UI 不得渲染「远端已接收」「查看者已回应」。

### S2.3 数据模型

```sql
CREATE TABLE help_requests(
  request_id       TEXT PRIMARY KEY,
  device_id        TEXT NOT NULL,
  source           TEXT NOT NULL,           -- 'button' | 'touch' | 'web_sim'
  action           TEXT NOT NULL DEFAULT 'help_request',
  status           TEXT NOT NULL,           -- remote_received | viewer_responded | cancelled | expired
  created_ms       INTEGER NOT NULL,
  cancelled_ms     INTEGER,
  cancelled_by     TEXT,
  responded_ms     INTEGER,
  responded_by     TEXT,
  response_kind    TEXT,                    -- 'ack' | 'calling' | 'message' | 'help'
  response_text    TEXT,
  expired_ms       INTEGER,
  expire_deadline_ms INTEGER                -- created_ms + HELP_EXPIRE_MS
);
CREATE INDEX IF NOT EXISTS idx_help_dev_status ON help_requests(device_id, status, created_ms DESC);
CREATE INDEX IF NOT EXISTS idx_help_created ON help_requests(created_ms DESC);
```

字段命名与 week1/week2 的 `request_id` / `device_id` / `created_ms` 严格对齐，便于本周「三课接口核对」。

### S2.4 HTTP 契约

| 方法 | 路径 | Body / Query | 响应 |
|---|---|---|---|
| POST | `/api/help/trigger` | `{device_id, source?}` | `201 {ok:true, request_id, received_ms}` |
| GET  | `/api/help/list?device=&limit=&status=` | — | `200 {ok:true, data:[...]}` |
| GET  | `/api/help/active?device=` | — | 仅 `status='remote_received'` |
| GET  | `/api/help/:id` | — | `200 {ok:true, data:{...}}` 或 `404` |
| GET  | `/api/help/:id/poll?since_ms=` | — | `200 {ok:true, changed:bool, data:{...}}` |
| POST | `/api/help/respond` | `{request_id, kind, text?, respond_by?}` | `200 {ok:true, changed:N, status}` |
| POST | `/api/help/cancel` | `{request_id, cancelled_by}` | `200 {ok:true, changed:N, status}` |
| POST | `/api/help/expire` | `{request_id, reason?}` | 教学/测试用；生产由定时扫描触发 |

`kind` 合法值：`ack` / `calling` / `message` / `help`。非法值返回 `400 unsupported_kind`。

`cancel_on_final` 或 `respond_on_final`（对已终态请求再操作）返回 `200 {changed:0, status:'already_final'}`，不修改证据。

超时扫描：每 1s 执行一次 `UPDATE help_requests SET status='expired', expired_ms=? WHERE status='remote_received' AND expire_deadline_ms <= ?`，使用 `this.changes` 累计。

### S2.5 佩戴者模拟器（`public/wearer.html` + `public/wearer.js`）

职责：

- 大号「Help」按钮（对应按键/触摸事件），点击即触发本地反馈 + POST trigger；
- 本地反馈三件套（屏幕文字 + 亮灯动画 + 蜂鸣声）用 CSS/音频合成实现，**无论网络是否可达都会先点亮**；
- 状态区严格分四档：`本地已确认` / `远端已接收` / `查看者已回应` / `已取消（含发起方）`；
- 「离线模式」开关：禁用一切 fetch，仅演示本地反馈路径，验证规则「断开外网后本地仍能确认」；
- 定时 `poll` 当前 request，拿到回应 / 取消 / 超时立即更新 UI；
- 取消按钮：对远端已接收的请求调取消 API，对仅本地触发的请求清空本地状态。

### S2.6 查看者收件箱（`public/help.html` + `public/help.js`）

职责：

- 定时轮询 `/api/help/list?device=&limit=40`，按 `created_ms DESC` 展示；
- 每条展示证据链：`创建 → 已送达 → 已回应/取消/超时`；
- 对 `remote_received` 请求渲染四个回应按钮（`ack / calling / message / help`）+ 取消按钮；
- 对 `viewer_responded / cancelled / expired` 请求仅展示证据，禁用操作；
- 「消息」回应按钮点击后弹出输入框，提交后携带 `response_text`。

### S2.7 三课接口字段核对

| 字段 | Week1 | Week2 | Week3 |
|---|---|---|---|
| `device_id` | `readings.device_id` | `requests.device_id` / `readings.device_id` | `help_requests.device_id` |
| `request_id` | — | `requests.request_id` | `help_requests.request_id` |
| `action` | 隐式上传 | `collect_once` | `help_request` |
| `status` | — | submitted/dispatched/received/completed/failed/timeout | remote_received/viewer_responded/cancelled/expired |
| `created_ms` / `*_ms` 时间戳 | `ts_ms` / `received_ms` | `created_ms` 等 | `created_ms` / `cancelled_ms` / `responded_ms` / `expired_ms` |

所有时间戳为 UTC 毫秒整数；所有字符串字段 UTF-8；`device_id` 校验正则 `[A-Za-z0-9_-]{1,32}`。

### S2.8 测试边界

自动化测试至少覆盖：

1. trigger 入库 + 唯一 `request_id`；
2. respond 与 cancel 的 `this.changes` 门闩（同一请求并发 respond 只让一个成功，第二个 `changed=0`）；
3. 终态再操作 → `already_final`；
4. 超时扫描：构造 `expired_ms` 已过的请求后，扫描将其置为 `expired`；
5. list / active 过滤：`active` 只含 `remote_received`；
6. `/api/help/:id/poll?since_ms=` 在 `since_ms < responded_ms / cancelled_ms` 时返回 `changed:true`，否则返回 `changed:false`；
7. 非法 `kind` / 缺 `device_id` / 缺 `request_id` 的参数校验返回 400。

端到端走查在 README「当堂验证」节列出。

## [S3] Out of Scope

- 不引入真实固件（按键硬件、屏幕驱动、蜂鸣硬件电路）；
- 不发送真实求救电话/短信/邮件；
- 不部署正式 VPS；本地 `127.0.0.1:3001` 模拟 VPS；
- 不做 TLS / 签名 token / 多用户身份；`respond_by` 仅为 UI 输入字符串；
- 不做跨课程的请求合并或统一收件箱（留给后续周）。

## Tasks

- [x] T1: week3/ 任务卡 README + 目录 + 运行说明 — acceptance: `week3/README.md` 覆盖问题、对照语义表、架构、运行、测试与三课接口核对表 (covers: S1 S2.7)
- [x] T2: 设计文档落库 — acceptance: `week3/docs/compose/spec/button-feedback-loop.md` 含状态机、API 契约、数据模型、测试边界 (covers: S2)
- [x] T3: 服务端新增 help_requests 表与 API — acceptance: trigger/list/active/id/poll/respond/cancel/expire 8 个端点可用，参数校验与终态语义完备 (covers: S2.3 S2.4; depends: T2)
- [x] T4: 查看者收件箱页面 — acceptance: `public/help.html` 渲染证据链，可回应/取消，禁用非法操作 (covers: S2.6 S2.4; depends: T3)
- [x] T5: 佩戴者模拟器页面 — acceptance: `public/wearer.html` 实现本地反馈立即点亮 + 离线模式 + poll 同步 (covers: S2.5 S2.2; depends: T3)
- [x] T6: 自动化测试 — acceptance: `test/button-feedback-loop.test.js` 覆盖 S2.8 全部用例并通过 (covers: S2.4 S2.8; depends: T3)
- [x] T7: 当堂端到端走查 + 交付 — acceptance: 按 README 验证表 6 步走通，README 与 spec 同步交付 (covers: S2.5 S2.6 S2.7; depends: T4 T5 T6)
