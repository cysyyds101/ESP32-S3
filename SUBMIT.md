# 第 1 周提交材料 · 构建开发板传感数据采集与 Web 展示系统

> 基础任务：传感数据采集 → 上传 → Web 展示，三段可独立验证，含「无数据与失败」状态。
> 本组在此基础上**额外接入了板载摄像头**（任务书「五、视觉感知」）：拍帧 → 上传 → 网页看图。

## 1. 系统分工

| 段 | 角色 | 代码位置 |
|---|---|---|
| 板端 | 设备使用者：Wi-Fi + NTP + 采样 + 摄像头拍帧 + HTTP POST | `firmware/` |
| 服务端 | 数据接收与入存：`/api/ingest`（JSON）+ `/api/frame`（JPEG） | `server/server.js` |
| Web | 数据查看者：轮询 latest / series / frames，fresh/stale/未更新 | `server/public/` |

```
                    ┌─ POST /api/ingest  (JSON: 温度/加速度, 1s 一次)
ESP32-S3-EYE (COM4)─┤
   device_id=709C   └─ POST /api/frame   (裸 JPEG, 5s 一帧, OV2640)
        │
        └── Wi-Fi ──► PC:3000 (本机当 VPS) ──HTTP──► 浏览器
                        ├── SQLite: readings + frames
                        └── frames/<DEV>.jpg（每设备只留最新一帧）
```

## 2. 硬件与配置（本机已验证）

- 板卡：**ESP32-S3-EYE**，串口 COM4（USB-Serial/JTAG，VID:PID = `303A:1001`）
- MAC：`94:a9:90:1c:70:9c` → **device_id = 709C**
- Wi-Fi：SSID `431`（2.4G），实测 RSSI −34 ~ −45 dBm
- 上传：`http://10.1.41.11:3000/api/ingest`（帧地址由它推导，只配一个就行）
- 传感源：**片内温度传感器**（`sensor=chip_temp`）。
  EYE 板载**没有** IMU（`esp-bsp` 里 `BSP_CAPS_IMU=0`），所以 `who_am_i:-1` 是正常的；
  外接 MPU6050 到 I²C 后会**自动优先**用它上报 `ax/ay/az/gx/gy/gz`。
- 摄像头：**板载 OV2640**，QVGA 320×240，JPEG 质量 12，XCLK 16MHz，5s 一帧。

### 摄像头引脚（取自 `esp-bsp` v6.0.0 `esp32_s3_eye.h`，不是猜的）

| 信号 | GPIO | 信号 | GPIO |
|---|---|---|---|
| XCLK | 15 | D0..D3 | 11, 9, 8, 10 |
| PCLK | 13 | D4..D7 | 12, 18, 17, 16 |
| VSYNC | 6 | SCCB SDA | 4 |
| HREF | 7 | SCCB SCL | 5 |

RST / PWDN 未接。**SCCB 走 I2C1，MPU6050 走 I2C0，两者不冲突**（`sccb_i2c_port = 1`）。

## 3. 一条真实观测对应记录（2026-09-12 现场联调）

**板端串口（节选，一次完整启动）**
```
I (3385) camera: Detected OV2640 camera
I (3485) ov2640: Set PLL: clk_2x: 0, clk_div: 0, pclk_auto: 0, pclk_div: 8
I (3555) CAM: sensor PID=0x0026 (0x26=OV2640) VER=66
I (3565) CAM: camera ready: QVGA 320x240, jpeg q=12, xclk=16MHz
I (3425) WEEK1: SAMPLE {"device_id":"709C","ts_ms":1789096233840,"sensor":"chip_temp",
                        "temp_c":43.60,"rssi":-44,"free_heap":265856,"who_am_i":-1,...}
I (3715) UP: POST 200 (lock 0ms, send 267ms)
I (4215) UP: POST frame 3532 B -> 200
```

**同一时刻的服务端**
```
GET /api/latest?device=709C
{"ok":true,"data":{"device_id":"709C","sensor":"chip_temp","temp_c":42.6,
                   "ts_ms":1789096124157,"rssi":-40,...}}

GET /api/frames
{"ok":true,"data":[{"device_id":"709C","ts_ms":1789096123867,
                    "bytes":3284,"received_ms":1789096121166,"n":58}]}
```

**帧文件本体校验**（下载回来逐字节看）
```
size      : 3289
SOI       : ffd8ff -> OK        （JPEG 起始标记）
EOI       : ffd9   -> OK        （JPEG 结束标记）
SOF0      : 320x240, components=3
```

三处同源：串口 `SAMPLE` / `POST frame N B -> 200` 与 `/api/latest`、`/api/frames`、页面
「温度 ℃」「摄像头」两栏对得上。停采 >15s 页面显示「未更新」，旧记录仍在库中。

## 4. 个人修改说明

**基础任务部分**
1. **NVS 初始化**：`wifi_sta.c` 在 `esp_wifi_init()` 前补 `nvs_flash_init()`，修复
   `ESP_ERR_NVS_NOT_INITIALIZED` 崩溃循环。
2. **片内温度回退**：新增 `chip_temp.{c,h}`；IMU 不可用时上报 `sensor=chip_temp` 与 `temp_c`，
   加速度字段为 null，页面显示 `—`。
3. **服务端 / Web**：入库 `sensor` 字段；页面展示传感源。

**摄像头接入部分（本组扩展）**
4. **`camera_eye.{c,h}`**：基于 `espressif/esp32-camera` 2.1.7 驱动板载 OV2640。
   选它而不是 BSP 默认的 `esp_video`，因为它 CMakeLists 里有
   `if (idf_version VERSION_GREATER_EQUAL "6.0")` 分支、明确支持 IDF v6，
   而 `esp_video` 会拖进 `esp_cam_sensor/esp_h264/esp_ipa/usb_host_uvc` 一整套。
   本工程没开 PSRAM，所以帧缓冲放 DRAM、`fb_count=1`。
5. **上传通道分离**：摄像头一帧几 KB，塞不进 64KB 的 JSON ingest，所以新开
   `POST /api/frame`（`express.raw` 收裸 JPEG，校验 `FF D8 FF` 魔数，先写 `.tmp` 再
   `rename` 保证不会读到半张图）。**每设备只保留最新一帧** → 磁盘占用是 O(设备数)，不随时间涨。
6. **前端摄像头面板**：`/api/frames` 轮询 2s，只有 `ts_ms` 变了才换 `<img>.src`
   （浏览器保留旧帧，不闪白），并按 12s / 40s 阈值判 fresh / stale / 未更新。
7. **失败不 panic**：摄像头初始化失败就删掉 camera_task，网页那一栏停在「未更新」，
   串口打印原因 —— 正好演示任务书要的失败态。
8. **IMU 自动扫描默认关掉**：EYE 上 41/42 是 I2S、47/48 是 LCD、40/38/39 是 SD 卡，
   逐个试引脚会干扰外设。改成只在 `menuconfig` 配的那一对上探测。

**性能修复（量出来的，不是猜的）**
9. **Wi-Fi 省电**：IDF v6 默认 `WIFI_PS_MIN_MODEM`（见 `esp_wifi.h`
   "Default power save type is WIFI_PS_MIN_MODEM"），STA 会在 DTIM beacon 之间休眠，
   每次 HTTP 建连都要等 beacon 周期。服务端实测只要 12ms，板端却要 ~1s。
   → `esp_wifi_start()` 后调 `esp_wifi_set_ps(WIFI_PS_NONE)`。
   **注意 IDF v6 已删掉 `CONFIG_ESP_WIFI_PS` 这个 Kconfig 选项**，只能运行时调 API。
10. **JSON 上报复用长连接**：`esp_http_client` 的 `keep_alive_enable` 默认是 false，
    所以每秒一次的 POST 都在重新握手。改成复用同一个 client，省掉握手 RTT。
11. **CPU 160MHz → 240MHz**：HTTP 与 JPEG 拷贝快一截，USB 供电无功耗顾虑。
12. **TX 互斥锁**：采样任务与摄像头任务共用 Wi-Fi，加锁串行化。
    实测（`esp_timer` 埋点）`lock` 几乎恒为 0ms，说明它只是兜底、不是瓶颈；
    瓶颈是连接建立，已由第 9、10 条解决。
13. **摄像头双缓冲 `fb_count=2`**：一开始用 `fb_count=1`，跑 1~2 分钟后
    **摄像头那一路会彻底卡死**（网页帧数停住，但温度还在更新）。
    原因是应用取走唯一那块 DRAM 缓冲后 DMA 停机，释放后重启 DMA
    偶尔无法重新同步 VSYNC，`esp_camera_fb_get()` 内部是
    `xQueueReceive(..., portMAX_DELAY)` 没有超时，于是永久阻塞。
    → 改成 2 块缓冲，DMA 流水线不停。另外加了「采集连错 3 次就
    `deinit` + 重新 `init`」的自愈分支兜底。
14. **`ts_ms = -1` 三处防护**：SNTP 同步前 `ntp_time_now_ms()` 返回 -1，
    而 `app_main` 等 NTP 只等 10 秒，慢启动时会超时后直接起任务
    （串口可见 `WEEK1: NTP ready: -1`）。JSON 那条路有 `if (ts <= 0) skip`，
    **摄像头那条漏了**，于是发出一帧 `ts_ms = -1`：
    网页新鲜度会算成 17 亿秒、而且 `?t=-1` 这个缓存串永远不变导致**图不刷新**。
    服务端 `+req.query.ts_ms || Date.now()` 也挡不住（**-1 是 truthy**）。
    → 固件侧加 NTP 守卫；前端 `ts_ms > 0` 才用它、否则回退 `received_ms`；
    服务端改成 `Number.isFinite(x) && x > 0` 才算合法，`/api/ingest` 直接 400。
15. **周期按整轮算**：`vTaskDelay()` 原本写在采集 + 上传之后，导致实际周期 =
    `delay + 一轮耗时` —— 配置 1000ms 实测 ~1100ms、配置 5000ms 实测 ~5850ms。
    → 改成记录本轮起点、只补剩余时间（`wait_ms` 为负则不补睡）。
    实测采样 991ms 均值、帧间隔 4970~5000ms，都贴住了配置值。

## 5. 运行说明

```bat
:: 1) 起服务端（本机当 VPS）
cd /d D:\ESP32\week1_iot\server
node server.js

:: 2) 编译烧录（双击或）
D:\ESP32\week1_iot\flash-com4.bat

:: 3) 浏览器
http://10.1.41.11:3000/?device=709C
```

首次若板子连不上电脑：管理员运行 `server\allow-firewall.bat`；校园网 AP 隔离时改用手机热点。

## 6. 摄像头画面说明

当前抓到的画面是一片**模糊渐变**（无可见景物）—— 传感器、JPEG 编码、上传、网页显示
整条链路都正常，只是**镜头被挡住或正对空白桌面**。把板子镜头对着有明暗对比的物体
（手、窗、桌面文字）再刷新，画面即可看出内容。

## 7. 当堂验证结论（2026-09-12）

| 步骤 | 结果 |
|---|---|
| ① 烧录 COM4 | esptool 成功，MAC `94:a9:90:1c:70:9c` → `709C` |
| ② 板端采样 | `SAMPLE ... sensor=chip_temp temp_c=43.6~44.6`，约 1s 一条 |
| ③ 上传 | `UP: POST 200`；摄像头 `POST frame 4xxx B -> 200` 约 5s 一帧 |
| ④ 服务端 | `/api/latest` / `/api/frames` 与串口同源；device `709C` 库内 >9600 条 |
| ⑤ Web | `http://10.1.41.11:3000/?device=709C` HTTP 200，含链路状态与摄像头面板 |
| ⑥ Git | `week1_iot` 已 `git init`，提交 `e9f9a0f` |
| ⑦ 停采演示 | 拔 USB 或停 board 后 >15s 页面「未更新」，旧记录保留（演示时现场操作） |
| ⑧ 外接 IMU | 未识别（`ESP_ERR_INVALID_RESPONSE`），**片内温度已满足「一项真实传感」** |

**本组呈现数据**：片内温度 `temp_c`（℃）+ 扩展摄像头帧（OV2640 JPEG）。

## 8. 待补

- **任务书「五、视觉感知」进阶**（目标检测/模型部署）属后续周：`esp-who` / `esp-dl`。
- **正式 VPS**：当前以本机 `10.1.41.11:3000` 充当 VPS；拿到账号后
  `scp -r server/ user@vps:/srv/week1/`，改板端 `W1_INGEST_URL` 即可。
- 外接 MPU6050 接线未通，姿态/IMU 曲线在页面上为占位（`无 IMU`）。
