# 第 7 周 · 按需获取一张环境图像（端侧课）设计

日期：2026-12-09　范围：`week7/`（新目录与服务）、`week3/firmware`（固件增删）、`portal`（第 7 周专栏）

## 意图与为什么

用户请求"看环境"时，系统必须能回答两个问题：**这次采集到底成没成**、**采到的是哪一刻的画面**。
本周要做的不是"能拿到一张图"，而是让"拿到图"这件事可核对：请求、图像记录、采集时间三者绑定；
上次成功的图像绝不能被当成本次成功；失败要有明确状态而不是沉默。

课程原文要求在"既有任务与存储服务"里增加按需图像采集。实现上选择独立服务（见"方案取舍"），
与原文有出入，提交说明里需要解释一句。

## 目标

- 一个独立的 `week7/` 目录与服务（端口 3007），可以单独提交、单独演示。
- 请求 → 图像记录 → 采集时间三者绑定；完成判定只认绑定本次 `request_id` 的图像。
- 四态反馈：采集中 / 采集成功 / 镜头遮挡或画面不可用 / 采集失败。
- 只在请求或教学事件触发后取图；固件不再周期取帧。
- 最少保留：每设备最近 3 张 + 30 分钟过期清理（只清图像，失败记录另设上限）。
- 采集权限（令牌 + 审计）与失败记录可查、可导出。
- 门户第 7 周专栏；第 1 周"取一帧"改走按需请求，并且不再把磁盘上的旧图当作当前画面。

## 非目标

- 不实现视觉基线或标签模型（模型课提供）；只留标签写回接口。
- 不给第 4 周助手加"看图"工具。
- 不做回放备用路径（真实按需采集本周可行）；记录里留 `source` 字段以便以后标回放。
- 不做用户鉴权体系（沿用课堂可信内网 + 令牌的原型模式）。
- 不做图像长期归档。
- 不保留第 5 周的板端语音路径：它是另一套独立固件（`week5/firmware`，需 PSRAM，且从未编译烧录成功），
  与本周固件互斥；单板情况下继续用电脑麦克风。

## 反目标（做到这些也算失败）

- 用上一张成功的图回答本次请求。
- 把"HTTP 200"或"设备已回执"当成"采集成功"。
- 图像无限期留在磁盘。
- 改动破坏已验收的第 1～5 周口径（尤其第 2 周请求列表与第 4 周只读校验的计数）。

## 约束（已核实的现状）

- 固件只从 week2 的 `/api/cmd/pull` 领指令；week2 的 `/api/collect` 与 pull 都硬编码 `action='collect_once'`；
  完成判定靠 `/api/ingest` 绑定观测（`observationQualifies`，含 `CLOCK_SKEW_MS=5000` 容差）。
- 固件现在周期取帧并 POST 到 week2 `/api/frame`，week2 只留"每设备最新一帧"。
- 门户第 1 周"取一帧"先读 week1（:3000）再回退 week2，两边都只按"文件是否存在"返回：
  week1 的 `frames/709C.jpg` 是 2026-09-21 的旧图，week2 的那张是周期取帧留下的 —— **页面现在会把三个月前的图当当前画面显示**。
- 门户没有 MJPEG 界面（只有测试用 `/w1/api/mjpeg` 代理）；MJPEG 的真实消费者是 week2 自带面板，
  它在内存帧缺失时会持续循环磁盘上的旧图 —— 本周不改 week2，这一条作为已知问题记录。
- 板载摄像头 OV2640 已验证可出帧，当前配置 QQVGA 160×120、`CAMERA_FB_IN_DRAM`、**未开 PSRAM**。
- `espressif/esp_jpeg` 1.3.1 已随相机组件引入（头文件 `jpeg_decoder.h`），但它只输出 RGB888 / RGB565，没有灰度输出。
- 板子在 Wi-Fi `431`、IP `10.1.41.165`；本机 3001 与新端口 3007 的入站均已验证可达（200）。
- week4 用的是零依赖 JSON 存储（原子写 + `.bak`），可复用同一模式，避免 `npm install`。
- 只有一块板：第 7 周固件是现有 week3 固件的超集（去掉周期取帧 + 新增取图通道），需要重新编译并烧录。

## 方案取舍

| 方案 | 做法 | 取舍 |
|---|---|---|
| A | week2 内加 `capture_image` 动作 + `images` 表 | capture 请求会混进 week2 `requests`，污染第 2 周请求列表与第 4 周只读校验计数；week2 完成语义要新增分支；改动已验收服务 |
| B1 | week7 管图像与判定，指令仍走 week2（week2 改 3 处） | 同上，独立性不彻底 |
| **B2（选定）** | week7 自管指令通道 + 图像 + 判定 + 授权 + 保留；week2 零改动；固件新增一条指向 week7 的取图轮询 | 代价：固件多一条轮询、两条指令通道要讲清、与作业原文有出入 |
| C | 给 `frames` 表加 `request_id` 列 | `frames` 是"每设备一行最新帧"语义，没有历史，满足不了"上次 vs 本次"核对，也做不了最少保留 |

选 B2 的理由：使用者要第 7 周独立成目录/服务，便于单独提交与演示；week2 零改动能保证前几周已验收的口径不被污染。

## 决定的部分

### 1) week7 服务

零依赖 `node:http`，端口 3007。环境变量：`W7_PORT`、`W7_TOKEN`、`W7_STORE`、`W7_IMAGE_DIR`。
**`W7_TOKEN` 未设置时服务拒绝启动**（不允许"没配就全放行"）。

存储：JSON（原子写 + `.bak`），图像文件 `data/images/<request_id>.jpg`。

记录结构：

- `capture_requests`：`request_id`、`device_id`、`source`（`request` / `teaching_event` / `replay`）、`actor`、
  `status`（`capturing` / `captured` / `unusable` / `failed`）、`created_ms`、`dispatched_ms`、`acked_ms`、
  `finished_ms`、`reason`、`image_id`
- `images`：`image_id`、`request_id`、`device_id`、`captured_ms`、`received_ms`、`bytes`、`sha256`、
  `mean_luma`、`var_luma`、`verdict`（`usable` / `occluded` / `unusable`）、`verdict_reason`、`source`、`labels`
- `audit`：`ts_ms`、`actor`、`source`、`device_id`、`allowed`、`reason`、`request_id`

接口与令牌：

- 写操作必须带 `x-capture-token` 且匹配 `W7_TOKEN`：`POST /api/capture`、`POST /api/image/:request_id/labels`。
  缺失或错误返回 401，并写 `audit(allowed=false, reason)`。
- 读操作不要求令牌（课堂可信内网原型），这样门户可以用 `<img src>` 直接显示图像：
  `GET /api/capture/:request_id`、`GET /api/image/:request_id`（`no-store`）、`GET /api/captures?device=`、`GET /api/audit`。
- 设备侧不要求令牌，但必须带 `device` 且与请求匹配、且只能完成自己领到的请求：
  `GET /api/cmd/pull?device=`、`POST /api/cmd/ack`、
  `POST /api/image?request_id=..&device=..&captured_ms=..&mean_luma=..&var_luma=..`（裸 JPEG）、`POST /api/cmd/result`。
- `GET /api/config`、`GET /api/health`（门户探活用）。

状态机：

- `capturing`：已创建 / 已下发 / 已回执，但还没有收到绑定本次请求的图
- `captured`：收到图，且 `request_id` 与 `device` 匹配、`captured_ms >= created_ms - 5000`（沿用 week2 的时钟容差）、
  `verdict = usable`
- `unusable`：收到图，但判定为遮挡或画面不可用
- `failed`：设备未领取超时、固件取帧失败、上报失败、图像格式非法

硬规则：

- 没有绑定本次 `request_id` 的图时，图像字段必须是 `null` 并给出 `reason`；**任何情况下都不回退到上一张成功的图**。
- **迟到与重复**：请求一旦进入 `failed`（含超时），迟到的图像一律 409 拒绝、字节丢弃、记审计，**不允许把 failed 翻成 captured**；
  同一 `request_id` 重复上传且 `sha256` 相同 → 200 幂等无操作；`sha256` 不同 → 409。
  未知 `request_id` 的上传 → 409 + 审计，不落盘。
- **排队**：每设备同时只允许 1 个在途请求，其余排队（最多 3 个，超出返回 429）。
  领取超时 10 秒（固件每 2 秒轮询），结果超时 15 秒。

判定（服务端执行，固件只报指标）：`mean_luma` 或 `var_luma` 低于阈值 → `occluded`；
JPEG 头非法 / 字节过小 / 指标缺失 → `unusable`；否则 `usable`。阈值走环境变量，默认值在实现时定并写进 README。

保留：图像按"每设备最多 3 张 + 超过 30 分钟"清理（删文件与图像记录）；
`capture_requests` 与 `audit` 不随图像清理，但各自封顶（最近 200 条请求、最近 500 条审计），
保证失败记录仍可查、存储又不无限增长。清理在写入后与读取前各跑一次。

教学事件：同一个 `POST /api/capture`，`source=teaching_event`。

### 2) 固件（week3 固件的超集，需重新编译并烧录）

- 删除周期取帧任务，不再周期取图。
- 新增取图通道（建议 `w7_image.c/.h`）：每 2 秒 `GET {W7_BASE}/api/cmd/pull?device=` → 领到 capture 指令 →
  `POST /api/cmd/ack` → `camera_eye_capture` → 用 `esp_jpeg` 解码成 **RGB565**（160×120 约 38 KB，留在内部 RAM）算亮度均值与方差
  （解码失败则只报字节数、指标留空，由服务端按 `unusable` 处理）→ 带 `request_id`、`device`、`captured_ms` POST 图像 →
  失败则 `POST /api/cmd/result`。
- **不开 PSRAM、不改分辨率**：保持现有 QQVGA 160×120 与 `CAMERA_FB_IN_DRAM`，不动已验证的相机配置。
- **NTP 未同步时不取图**：直接 `POST /api/cmd/result` 报失败，不上传 `captured_ms=-1` 的图。
- 新 Kconfig：`CONFIG_W7_BASE_URL`，默认 `http://123.58.43.162/esp32-device/w7`（与板子上报地址同一台 VPS、同一套前缀规则）；
  本机演示时改成 `http://10.1.41.11:3007`。**改了地址必须重新编译并烧录**，见"部署形态"。
- 保持不变：周期传感上报、week2 的 `collect_once` 指令通道、BOOT 按键求助。

### 3) 门户

- `portal/server.js` 增加 `/w7` 前缀 → :3007，探活与 status 汇总；
  **`PASS_REQ_HEADERS` 必须加入 `x-capture-token`**，否则门户发起的请求会被剥掉令牌而 401。
- 第 7 周专栏：令牌 + 设备 →「请求一张环境图像」；显示四态、采集时刻、接收时刻、判定与原因、图像、
  失败记录、审计记录；提供教学事件入口。
- 第 1 周"取一帧"改为调用 week7 按需请求；**去掉对 `/w1/api/frame` 与 `/w2/api/frame` 的读取**，
  不再把磁盘上的旧图当作当前画面（不删除 week1/week2 的数据文件，保持 week2 零改动）。
- `portal/test/portal.test.js` 同步更新：五个上游、week7 桩、令牌透传断言。

### 4) 启动、文档与测试

- `portal/start-all.bat` 增加 week7 窗口；写 `week7/README.md`（含与作业原文出入的说明、当堂验收表、
  个人项目的触发条件与停止条件、已知问题）。
- `week7/test/week7.test.js`（node 直接执行）：用假设备走 pull → ack → image → 完成；
  断言四态、旧图不算本次、遮挡判定、超时失败、迟到图像被拒、重复上传幂等、令牌拒绝写审计、
  保留策略删旧图、教学事件 `source`、排队与 429。

## 留给构建者

- 判定阈值的具体数值。
- JSON 存储的字段细节与并发写锁。
- 门户第 7 周专栏的具体排版（沿用现有卡片风格，避免长字符串上屏）。
- `esp_jpeg` 解码的具体调用与缓冲分配细节。

## 已知问题（本周不修）

- week2 自带面板在没有新帧时会持续循环磁盘上的旧图。
- week1 / week2 磁盘上仍留着旧帧文件；门户不再显示它们，但数据未删。

## 部署形态（已定）

最终形态：week1 / week2 / week4 / week5 / week7 与门户都跑在 VPS 上，板子通过
`http://123.58.43.162/esp32-device/<周>/...` 访问。week7 需要与 week2 同类的反向代理前缀：
`/esp32-device/w7/` → `http://127.0.0.1:3007/`。

两套地址二选一，改 `CONFIG_W7_BASE_URL` 后必须重新编译并烧录：

| 场景 | `CONFIG_W7_BASE_URL` | 数据落在哪 |
|---|---|---|
| VPS（最终形态） | `http://123.58.43.162/esp32-device/w7` | VPS 上的服务与门户 |
| 本机（课堂演示） | `http://10.1.41.11:3007` | 本机服务与门户；此时板子不往 VPS 上报 |

注意：板子当前烧录的固件指向本机 3001，而 `sdkconfig` 现在指向 VPS —— 下一次编译烧录会切到 VPS，
本机门户将收不到数据。

## 需要你在 VPS 上做的事（我给命令，不代做）

- 反向代理加一段 location，把 `/esp32-device/w7/` 转到 `127.0.0.1:3007`（与 week2 现有那条同样式；
  要放行 POST 裸 JPEG 的请求体）。
- 在 VPS 上启动 week7（`node server.js`，端口 3007，`W7_TOKEN` 必须设置）。
- 门户部署到 VPS 后，`UPSTREAMS` 仍指向 `127.0.0.1:3000/3001/3002/3003/3007`，不需要改。

## 仍需确认（不阻塞本周开发）

- 门户在 VPS 上以什么形式暴露（独立端口 / 域名根路径 / 带前缀）。若挂在前缀下，门户的静态资源与
  `/w1` 等同源代理路径需要 base path 支持；本周先按根路径做，等确认后再补。
- 板子到 VPS 上 week7 的连通性要在烧录后实测（反代是否限制请求体大小、是否放行该路径）。
- 与作业原文"在既有任务与存储服务中增加"有出入，提交时需解释：week7 复用既有摄像头驱动与上传能力，
  但请求与图像记录自成一体，以不改动已验收服务。
