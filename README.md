# Week 1 · ESP32-S3 传感数据采集与 Web 展示

对应周任务卡：**第 1 周 构建开发板传感数据采集与 Web 展示系统（理论 2 + 实践 2 学时）**

> 本周问题：怎样把开发板的一项真实传感数据采集出来，送到自己的 VPS / Web 平台并验证？

本工程给出「**板端 + 服务端 + Web**」三段独立可验证的最小实现。

> ### 当前运行方式：用你自己的电脑当服务器
> 没有 VPS，所以**这台 Windows 电脑就是服务端**（角色与 VPS 完全等价）。
> - 电脑局域网 IP：**`10.1.41.11`**（DHCP 可能变，以启动横幅打印的为准）
> - 板端上传地址：`http://10.1.41.11:3000/api/ingest`
> - 首次使用请右键 `server\allow-firewall.bat` → **以管理员身份运行**（放行防火墙，做一次即可）
> - 完整说明见 [§七 用你自己的电脑当服务器](#七用你自己的电脑当服务器当前采用)

```
[ESP32-S3-EYE + 片内温度] ──Wi-Fi/HTTP POST──► [本机/VPS · Node + SQLite] ◄──HTTP── [浏览器]
                              device_id=709C + ts_ms + temp_c
```

> **本板实测（2026-09-10）**  
> - 板卡：ESP32-S3-EYE @ COM4（USB-Serial/JTAG，VID 303A）  
> - MAC：`94:a9:90:1c:70:9c` → **device_id = `709C`**  
> - 传感源：EYE **无板载 MPU6050**，自动回退到 **片内温度传感器**（`sensor=chip_temp`）  
> - 若外接 MPU6050（SDA/SCL 按 menuconfig），会优先走 IMU 路径  
> - 仪表入口：`http://10.1.41.11:3000/?device=709C`

## 目录结构

```
week1_iot/
├── README.md                      ← 你正在读
├── SUBMIT.md                      ← 提交材料
├── firmware/                      ← ESP-IDF v6.0.3 工程
│   ├── CMakeLists.txt
│   ├── sdkconfig.defaults
│   ├── partitions.csv
│   └── main/
│       ├── CMakeLists.txt
│       ├── idf_component.yml      ← 托管组件：espressif/esp32-camera
│       ├── Kconfig.projbuild     ← menuconfig 选项
│       ├── app_main.c
│       ├── imu_mpu6050.{c,h}
│       ├── chip_temp.{c,h}       ← 片内温度兜底（EYE 无板载 IMU）
│       ├── camera_eye.{c,h}      ← 板载 OV2640 拍帧
│       ├── wifi_sta.{c,h}
│       ├── ntp_time.{c,h}
│       └── uploader.{c,h}        ← JSON 长连接 + JPEG 帧上传
└── server/                        ← VPS / 本地均能跑的 Node 服务
    ├── package.json
    ├── server.js
    ├── frames/                    ← 每设备只留最新一帧 <DEV>.jpg
    └── public/
        ├── index.html
        └── app.js
```

## 三段分工（按任务卡）

| 段 | 对应学时 | 角色 | 工作 |
|---|---|---|---|
| 板端 | 前 2 | 设备使用者 | 配网 + NTP + 读 MPU6050 + 周期采样 + 上传 |
| 服务端 | 后 2 | 数据接收与入存者 | Express 接 `/api/ingest`，SQLite 入库；查 `/api/latest`、`/api/series`、`/api/devices` |
| Web | 后 2 | 数据查看者 | HTML + JS，1s 轮询最新值；5s 刷一次表；fresh/stale/未更新 |

### 选择它的理由

- **MPU6050**：I²C，WHO_AM_I=0x68 自检；单位明确（m/s² / dps / ℃），便于核对“单位与时间”。
- **device_id = STA MAC 后 4 位**：多组共用同一 VPS 时互不串扰。
- **NTP**：板端上传的 ts_ms 永远是真实 epoch ms，不依赖服务端时间。
- **HTTP（先）+ HTTPS（后续周）**：当堂演示足够，第 2 周可加反向代理或 mTLS。
- **SQLite**：单文件方便 `sqlite3 data.sqlite` 直接核对原始记录。

## 一、ESP-IDF v6.0.3 环境激活

> **不要**用 `install.sh` / `export.sh`。这台机器上它们会把 `IDF_PATH` 改写成
> `/d/ESP32...` 再被 CMake 还原成 `D:\d\ESP32...`，必然找不到路径。
>
> 更关键的是：ESP-IDF v6 检测到 `MSYSTEM` 环境变量就报
> `ERROR: MSys/Mingw is not supported` 并拒绝运行，而 Git Bash 每次都会重新注入它，
> `unset MSYSTEM` / `env -u MSYSTEM` 都无效。
>
> **已验证的做法**：用 `D:\ESP32\.workbuddy-ai\idf_run.py` 包一层——先进入 Python、
> 从 `os.environ` 里删掉 `MSYSTEM`、补上 `ESP_IDF_VERSION` / `IDF_PYTHON_ENV_PATH` /
> 工具链 PATH，再 `runpy` 执行真正的 IDF 脚本。

### 1.1 一键方式（推荐，双击即可）

| 脚本 | 作用 |
|---|---|
| `D:\ESP32\week1_iot\build.bat` | 编译固件 |
| `D:\ESP32\week1_iot\flash.bat` | **自动扫描串口** → 烧录 → 打开串口监视（退出：`Ctrl + ]`） |
| `D:\ESP32\week1_iot\flash-com4.bat` | 固定烧到 COM4（端口确定时用这个，省去扫描） |
| `D:\ESP32\week1_iot\detect-port.py` | 只打印板子所在的 COM 号，找不到时列出全部串口并给出排查提示 |

`flash.bat` 的串口识别规则：Espressif 原生 USB（VID `303A`）> CH340/CP210x/FTDI 桥接 >
描述里带 USB/JTAG/Serial 的；**主板自带的 COM1/COM2（`ACPI\PNP0501`）一律跳过**。

### 1.2 命令行方式

```bash
VENV="/c/Users/user/.espressif/python_env/idf6.0_py3.13_env/Scripts/python.exe"
IDF="D:/ESP32/esp/6.0.3/esp-idf/tools/idf.py"
RUN="D:/ESP32/.workbuddy-ai/idf_run.py"

cd "D:/ESP32/week1_iot/firmware"
"$VENV" "$RUN" "$IDF" set-target esp32s3
"$VENV" "$RUN" "$IDF" build
"$VENV" "$RUN" "$IDF" -p COM4 flash monitor
```

### 1.3 环境踩坑记录（本机已全部解决）

| 现象 | 原因 | 解法 |
|---|---|---|
| `ERROR: MSys/Mingw is not supported` | Git Bash 注入 `MSYSTEM` | 用 `idf_run.py`（Python 内删除该变量） |
| `espidf.constraints.v6.0.txt doesn't exist` | 手工建 venv 跳过了 install 脚本 | 从 `https://dl.espressif.com/dl/esp-idf/espidf.constraints.v6.0.txt` 下载到 `C:\Users\user\.espressif\` |
| `cryptography ... was not met. Installed version: 50.0.1` | 装依赖时没带约束文件 | `pip install -r requirements.core.txt -c espidf.constraints.v6.0.txt` |
| `TypeError: expected string or bytes-like object, got 'NoneType'` | 缺 `ESP_IDF_VERSION` | `idf_run.py` 自动从 `idf_tools.get_python_env_path()` 推导 |
| `"cmake" must be available on the PATH` | 没跑 `export.sh` | `idf_run.py` 自动调用 `idf_tools.py export` 注入工具链 PATH |
| GitHub 下载被掐断 | 代理直连 github 失败 | `IDF_GITHUB_ASSETS=dl.espressif.com/github_assets`（**不要带 `https://`**） |
| `Component 'esp_sntp' ... unknown name` | v6 删掉了独立的 `esp_sntp` 组件 | 改用 `#include "esp_netif_sntp.h"` + `esp_netif_sntp_init()`，`CMakeLists` 里去掉 `esp_sntp` |
| `driver/gpio.h: No such file` | v6 把 GPIO 拆成 `esp_driver_gpio` | `REQUIRES` 加 `esp_driver_gpio` / `esp_driver_i2c`（只写 `driver` 不够） |
| `'struct <anonymous>' has no member named 'clk_speed_hz'` | 旧 I²C 驱动 `driver/i2c.h` 在 v6 已 EOL（v7 会删） | 迁移到 `driver/i2c_master.h`：`i2c_new_master_bus` + `i2c_master_bus_add_device` + `i2c_master_transmit_receive` |
| `ESP_ROM_ELF_DIR environment variable is not defined` | 没跑 `export.sh` | `idf_run.py` 自动从 `idf_tools.py export` 注入 |
| `ESP_ERR_NVS_NOT_INITIALIZED` @ `esp_wifi_init` | Wi-Fi 驱动依赖 NVS，但工程未调用 `nvs_flash_init()` | 在 `wifi_sta_init()` 里先 `nvs_flash_init()`（坏页则 erase 后重试） |
| EYE 板载无 MPU6050，IMU 一直 fail | ESP32-S3-EYE 规格表无 IMU | 固件自动回退片内温度传感器 `chip_temp` |

### 1.4 本项目针对 ESP-IDF v6 做的三处 API 迁移

| 位置 | v5 写法 | v6 写法（本项目已改） |
|---|---|---|
| `main/CMakeLists.txt` | `REQUIRES ... esp_sntp` | 去掉 `esp_sntp`，补 `esp_driver_gpio`、`esp_driver_i2c` |
| `main/ntp_time.c` | `esp_sntp_setoperatingmode()` / `esp_sntp_init()` | `esp_netif_sntp_init(&cfg)`，`cfg` 用 `ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(2, ESP_SNTP_SERVER_LIST("pool.ntp.org","ntp.aliyun.com"))` |
| `main/imu_mpu6050.c` | `i2c_param_config()` / `i2c_driver_install()` | `i2c_new_master_bus()` / `i2c_master_bus_add_device()` / `i2c_master_transmit_receive()` |

## 二、烧录板端

```bash
idf.py set-target esp32s3
idf.py menuconfig     # Top → Week1 IoT → 填 SSID/PWD、SDA/SCL、INGEST_URL
idf.py build flash monitor
```

**menuconfig 关键字段**

| 字段 | 默认值 | 怎么填 |
|---|---|---|
| `W1_WIFI_SSID` / `W1_WIFI_PASSWORD` | 空 | 你的 Wi-Fi |
| `W1_I2C_SDA_GPIO` / `W1_I2C_SCL_GPIO` | 38 / 39 | ESP32-S3 USB Dongle / EYE 时按实际改；DevKitC 可用 8/9 |
| `W1_INGEST_URL` | `http://127.0.0.1:3000/api/ingest` | 本地：上值；VPS：替换为 `http://YOUR_VPS_IP:3000/api/ingest` |
| `W1_SAMPLE_MS` | 1000 | 节流可用 2000 |

板端日志期望：
```
I (12) WIFI: device_id=A4C5
I (43) WIFI: got ip 192.168.x.x
I (45) IMU:  WHO_AM_I=0x68 OK
I (90) NTP:  TIME_READY now=...
I (91) WEEK1: NTP ready: 1xxxxxxxx
I (92) WEEK1: SAMPLE {"device_id":"A4C5","ts_ms":...,"az":9.806,...}
I (93) UP:   POST 200
```

静止平放时 `az ≈ 9.81 m/s²`、温度 ≈ 室温。这是与单位/时间一致的第一处观察。

### 2.1 板子还没到位？先把服务端 + 浏览器跑通

`server\simulate-board.js` 会冒充一块板子，按**完全相同的 JSON** 往 `/api/ingest` POST，
让你在拿到硬件之前就能验证第 2、3 段（服务端入库 + 浏览器展示）和"数据是不是真的在动"：

```bash
cd D:\ESP32\week1_iot\server
node simulate-board.js A4C5 1000          # device_id=A4C5，1 秒一条
node simulate-board.js BEEF 500           # 换一个 device_id，验证多组隔离
```

数据特征（方便肉眼判断不是写死的）：静止平放 `az≈9.81`；
**每 20 条模拟一次"被拿起/倾斜"**（`az` 从 9.8 掉到 ~2.9 再回弹）；温度在 26°C 附近漂移。
然后打开 `http://127.0.0.1:3000/?device=A4C5` 就能看到曲线在动。

> 真板烧好之后**停掉模拟器**，否则两个 `A4C5` 会往同一张表里混数据。

## 三、起服（本地 / VPS）

```bash
cd server
npm install
PORT=3000 node server.js
```

输出 `week1 server :3000`。

打开浏览器：

- 全部设备：`http://127.0.0.1:3000/`
- 本组：   `http://127.0.0.1:3000/?device=A4C5`

页面要点：

- 顶部 4 张卡：`ax / ay / az`（m/s²），温度（℃）
- 状态徽章：`<3s → fresh`，`<15s → stale`，`>15s → 未更新`
- 下方表格：最近 50 条 + 当时 `ts_ms` 与状态

## 四、当堂验证（三段对照）

| 步骤 | 板端（idf.py monitor） | 服务端（VPS/本机） | 浏览器 |
|---|---|---|---|
| ① 物理就绪 | `WHO_AM_I=0x68 OK` | — | — |
| ② 时间就绪 | `TIME_READY now=...` | — | — |
| ③ 链路就绪 | `POST 200` | `curl -X POST .../api/ingest` → `{"ok":true}` | — |
| ④ 数据正确 | 静止时 `az≈9.81` | `sqlite3 server/data.sqlite 'SELECT device_id,ts_ms,ax,ay,az,temp_c FROM readings ORDER BY id DESC LIMIT 5;'` | 数值随倾斜变化；停采 >3s 显示 `stale`，>15s 显示 `未更新` |

通过这一步可以核对"数据来自本组设备、页面未写死数值"。`device_id` 用 `?device=` 锁定即"只看本组"。

## 五、故障对照（讲嵌入开发排错用）

| 现象 | 大概率位置 | 排错动作 |
|---|---|---|
| `WHO_AM_I != 0x68` | 板端硬件 / I²C | 检查 SDA/SCL、上拉电阻；MPU6050 AD0=0→0x68、=1→0x69 |
| `NTP sync fail` | 网络出口 | 看 DNS、UDP 123 是否放行；先降级确认 SNTP 服务器可达 |
| `POST err` / `code!=200` | 网络 / 服务端 | `curl POST` 直连验证；`esp_netif_get_ip_info` 是否拿到 IP |
| 浏览器“无数据” | 入库端 | `sqlite3 ... 'SELECT * FROM readings ORDER BY id DESC LIMIT 1'`；看 service 端进程是否在跑 |
| 浏览器“未更新” | 上传循环挂了 | 看 monitor 日志；`ts_ms` 不变 → 板端任务死了 → 重启 |
| 多组数据混淆 | device_id | URL 加 `?device=ABCD`；后端按 device 字段过滤 |

## 六、提交与迁移

按任务卡，要交：

1. 板端 `firmware/`、服务端 `server/`、Web `server/public/`
2. 一条真实观测的对应记录（SQLite 行 ID + monitor 同一时间窗的日志）
3. 个人修改与运行说明（README 的 menuconfig 表就是入口）
4. **个人项目需要呈现的一项设备数据**（参考下方）

## 个人项目需要呈现的一项设备数据：片内温度 temp_c (℃)

- **选取**：ESP32-S3 **片内温度传感器**。EYE 无板载 IMU，片内温度无需接线、单位明确（℃）、数值随芯片负载/环境变化，能一眼看出是真采样而非写死。
- **页面入口**：`http://10.1.41.11:3000/?device=709C`，顶部「温度 ℃」卡片 + 「传感源：chip_temp」。
- **验证脚本**：
  ```bash
  curl -s "http://10.1.41.11:3000/api/latest?device=709C"
  ```
- **停采行为**：断电/拔 USB 后页面 15s 内变 `未更新`，但 SQLite 老记录保留。

### 一条真实观测（可贴提交）

| 字段 | 值 |
|---|---|
| device_id | `709C` |
| sensor | `chip_temp` |
| temp_c | `38.6` ~ `41.6` ℃（随运行升温后回落） |
| SQLite | `server/data.sqlite` → `SELECT * FROM readings WHERE device_id='709C' ORDER BY id DESC LIMIT 5` |
| 板端日志 | `WEEK1: SAMPLE {"device_id":"709C",...,"sensor":"chip_temp","temp_c":38.60}` + `UP: POST 200` |
| 页面 | `http://10.1.41.11:3000/?device=709C` 状态徽章 `fresh` |

## 七、用你自己的电脑当服务器（当前采用）

没有 VPS 时，**这台 Windows 电脑就是服务器**。角色与 VPS 完全等价：板端 POST 过来 → SQLite 入库 → 浏览器看。

### 7.1 一键启动

双击 `server\start-server.bat`，或在终端里：

```bash
cd "D:\ESP32\week1_iot\server"
node server.js
```

启动后会自动打印（IP 因 DHCP 常变，以打印出来的为准）：

```
  Week1 IoT server running   (this PC is the server)
  Local     : http://127.0.0.1:3000/
  LAN       : http://10.1.41.11:3000/     <- 板子用这个
  Board POSTs to : http://10.1.41.11:3000/api/ingest
  Dashboard      : http://10.1.41.11:3000/?device=A4C5
```

### 7.2 关键：板子不能填 127.0.0.1

`127.0.0.1` 指的是**板子自己**。板端 `W1_INGEST_URL` 必须填**电脑的局域网 IP**：

```
CONFIG_W1_INGEST_URL="http://10.1.41.11:3000/api/ingest"
```

`sdkconfig.defaults` 里已预置为 `10.1.41.11`。如果电脑 IP 变了，用 `idf.py menuconfig` 改，或直接改这个文件的默认值后重新 build。

### 7.3 关键：放行 Windows 防火墙（做一次即可）

Windows 默认拦掉入站连接，**不放行板子永远连不上**。右键 `server\allow-firewall.bat` → **以管理员身份运行**，看到 `[OK]` 即可。

等价命令（管理员终端）：

```bat
netsh advfirewall firewall add rule name="Week1-IoT-3000" dir=in action=allow protocol=TCP localport=3000 profile=any
```

### 7.4 板子连不上电脑时，按这个顺序排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `POST` 返回 `code=0` / 超时 | 防火墙没放行 | 跑一次 `allow-firewall.bat`（管理员） |
| 电脑能 `curl` 通，板子不通 | 板子和电脑不在同一网络 | 两者接同一个路由器 / 同一个热点 |
| 校园网 / 企业网下怎么都不通 | **AP 隔离**（客户端之间互相隔离） | **手机开热点，电脑和板子都连这个热点** — 这是最可靠的一招 |
| 昨天能通今天不通 | 电脑 IP 变了（DHCP） | 重看启动横幅的 `LAN` 行，更新板端 `W1_INGEST_URL` |
| 服务在跑但页面空白 | 端口被别的程序占了 | 换端口：`PORT=4000 node server.js`，同步改板端 URL |
| 板子死活搜不到 Wi-Fi、一直 `WIFI: disconnected` | **ESP32-S3 硬件只支持 2.4 GHz**，5 GHz 的 SSID（如 `XXX_5G`）它根本看不见 | 连 2.4 GHz 那一个（没有 `_5G` 后缀的），或把路由器 2.4G/5G 拆成不同 SSID |

> **关于"改频段"**：频段不是代码里能设置的。ESP32-S3 的射频前端只有 2.4 GHz
> （802.11 b/g/n），`sdkconfig` 里也没有 2.4G/5G 开关。所以"改频段"= 让板子去连
> **2.4 GHz 的 SSID**。本项目当前填的是 `CONFIG_W1_WIFI_SSID="431"`（2.4G），
> 之前那个 `431_5G` 是 5G，板子扫不到，属于硬件限制而非配置问题。

### 7.5 以后有了 VPS 再迁移

这套代码不用改，直接搬：

```bash
scp -r server/ user@vps:/srv/week1/
ssh user@vps "cd /srv/week1 && npm i --omit=dev && pm2 start server.js --name week1"
```

只改板端 `W1_INGEST_URL` 指向 VPS 地址即可。在 VPS 到位前，提交说明里保留一句：**"已在本机（局域网）验证三段链路 · 待部署 VPS"**。

## 八、摄像头接入（板载 OV2640）

对应任务书「五、视觉感知」的前半段：**拍帧 → 上传 → 网页看图**。
（目标检测 / esp-dl 模型部署属于进阶，本周未做。）

### 8.1 硬件与引脚

板卡是 **ESP32-S3-EYE**，板载 OV2640。引脚取自 `esp-bsp` v6.0.0 的
`bsp/esp32_s3_eye/include/bsp/esp32_s3_eye.h`（**不要自己猜**）：

| 信号 | GPIO | 信号 | GPIO |
|---|---|---|---|
| XCLK | 15 | D0..D3 | 11, 9, 8, 10 |
| PCLK | 13 | D4..D7 | 12, 18, 17, 16 |
| VSYNC | 6 | SCCB SDA | 4 |
| HREF | 7 | SCCB SCL | 5 |

RST / PWDN 未接。**SCCB 走 I2C1**（`sccb_i2c_port = 1`），
和外接 MPU6050 用的 I2C0 不冲突。

> ⚠️ EYE 上 41/42 是 I2S、47/48 是 LCD、40/38/39 是 SD 卡。
> 所以 IMU 自动扫描默认关掉（`CONFIG_W1_IMU_AUTOSCAN=n`），
> 否则会去干扰这些外设。

### 8.2 用了什么组件

`main/idf_component.yml` 声明托管组件：

```yaml
dependencies:
  idf: ">=5.1"
  espressif/esp32-camera: "^2.1.7"
```

选 `esp32-camera` 而不是 BSP v6 默认的 `esp_video`，原因：
前者 CMakeLists 里有 `if (idf_version VERSION_GREATER_EQUAL "6.0")` 分支，
明确支持 IDF v6；后者会拖进 `esp_cam_sensor` / `esp_h264` / `esp_ipa` /
`usb_host_uvc` 一整套，太重。

本工程**没开 PSRAM**，所以帧缓冲放 DRAM、`fb_count = 1`。

### 8.3 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/frame?device=X&ts_ms=N` | body 是裸 JPEG，校验 `FF D8 FF` 魔数 |
| GET | `/api/frame/:device` | 取该设备最新一帧 |
| GET | `/api/frames` | 所有设备最新帧元信息 |

写入用「先写 `.tmp` 再 `rename`」，保证网页不会读到半张图。
**每设备只保留最新一帧**，磁盘占用是 O(设备数)，不随时间增长。

### 8.4 调参（menuconfig → Top → Week1 IoT）

| 选项 | 默认 | 说明 |
|---|---|---|
| `W1_CAM_ENABLE` | y | 关掉则完全不建摄像头任务 |
| `W1_CAM_SIZE` | QVGA 320×240 | 可选 QQVGA / VGA |
| `W1_CAM_JPEG_QUALITY` | 12 | 数字越小越清晰、帧越大 |
| `W1_CAM_INTERVAL_MS` | 5000 | 拍帧周期 |

### 8.5 性能：为什么一开始每次上报要 1 秒

服务端 `curl` 实测只要 12ms，板端却要 ~1s。用 `esp_timer` 埋点量下来是两件事：

1. **Wi-Fi 省电没关**。IDF v6 默认 `WIFI_PS_MIN_MODEM`
   （`esp_wifi.h` 原文："Default power save type is WIFI_PS_MIN_MODEM"），
   STA 会在 DTIM beacon 之间休眠，每次建连都要等 beacon 周期。
   → `wifi_sta.c` 里 `esp_wifi_start()` 之后调 `esp_wifi_set_ps(WIFI_PS_NONE)`。
   **注意：IDF v6 已删掉 `CONFIG_ESP_WIFI_PS` 这个 Kconfig 选项**，
   写进 sdkconfig 是无效符号，只能运行时调 API。
2. **每次 POST 都新建 TCP 连接**。`esp_http_client` 的 `keep_alive_enable`
   默认是 `false`，于是每秒一次的 JSON 上报都在重新握手（2~3 个 RTT）。
   → 改成复用同一个 client 长连接。

另外把 CPU 从 160MHz 提到 240MHz。

实测对比（COM4，RSSI −34 ~ −45）：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| JSON POST 耗时 | ~1000ms | **~90ms 中位** |
| 采样周期 | 被拖到 1.1s+ | **991ms 均值**（配置 1000ms） |
| 帧间隔 | ~10s | **4970 ~ 5000ms**（配置 5000ms） |
| `ESP_ERR_HTTP_EAGAIN` | 偶发 | 0 |

### 8.5.1 周期要按「整轮」算，不能直接 delay

上面两个周期数一开始都是偏大的：配置 1000ms 实测 ~1100ms、配置 5000ms 实测 ~5850ms。
原因是 `vTaskDelay()` 写在采集 + 上传**之后**，所以实际周期 =
`delay + 一轮的耗时`。

```c
// 错的：周期会多出一次 POST 的耗时
do_work();
vTaskDelay(pdMS_TO_TICKS(INTERVAL_MS));

// 对的：记录本轮起点，只补剩下的时间
int64_t t_round = esp_timer_get_time();
do_work();
int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
int wait_ms = INTERVAL_MS - used_ms;
if (wait_ms < 0) wait_ms = 0;   // 网络卡顿时本轮超时，不补睡，立刻进下一轮
vTaskDelay(pdMS_TO_TICKS(wait_ms));
```

`sample_task` 和 `camera_task` 都改成了这个写法，实测周期就贴住配置值了。

> 顺带一个反直觉的结论：采样任务和摄像头任务共用 Wi-Fi 的那把互斥锁
> **不是瓶颈** —— 埋点显示 `lock` 几乎恒为 0ms。加锁只是兜底。

### 8.6 摄像头画面是模糊的？

如果画面是一片均匀的模糊渐变、看不到任何景物，那**不是故障**：
传感器、JPEG 编码、上传、网页显示整条链路都正常（帧能通过 `FF D8 FF` / `FF D9`
魔数和 `SOF0 320x240` 校验），只是**镜头被挡住或正对空白桌面**。
把镜头对着有明暗对比的物体（手、窗、桌面文字）再刷新即可。

### 8.7 稳定性：摄像头跑一会儿就不出图了

**症状**：板子跑 1~2 分钟后，网页「累计帧数」停住不动，但**温度还在更新**
（说明板子活着、Wi-Fi 也正常，只有摄像头那一路死了）。

**根因**：`fb_count = 1` + 帧缓冲放在 DRAM。应用取走唯一那块缓冲后，
DMA 无处可写、驱动停机；`camera_eye_release()` 之后要重启 DMA 并重新等 VSYNC 同步，
**偶尔同步不上，`esp_camera_fb_get()` 就永久阻塞**（它内部是
`xQueueReceive(..., portMAX_DELAY)`，没有超时参数，出不来）。
因为卡的不是锁，采样任务完全不受影响 —— 这也解释了为什么采样一直在走。

**修复**：
1. **`fb_count = 2`（双缓冲）** —— 关键修复。DMA 流水线一直不停，
   既不会卡死，也省掉了重启 DMA 的开销。代价是多 15KB 内部 RAM
   （串口日志能看到**两行** `Allocating 15360 Byte frame buffer`）。
2. **失败自愈**：采集连错 3 次就 `esp_camera_deinit()` + 重新 `init`。
   这只救得了「会返回错误码」的失败；真卡在 `fb_get` 里出不来只能复位板子，
   所以第 1 条才是根治。

### 8.8 `ts_ms = -1` 的坑（三处都要防）

板端 `ntp_time_now_ms()` 在 SNTP 同步前返回 **-1**。而 `app_main` 等 NTP 只等 10 秒
（20 × 500ms），慢启动时会等到超时就直接起任务 —— 串口能看到
`WEEK1: NTP ready: -1`，此时摄像头照样出帧。**JSON 那条路本来就有
`if (ts <= 0) skip` 守卫，摄像头那条一开始漏了**，于是发出去一帧 `ts_ms = -1`。

后果有两个，都在网页上看得见：
- 新鲜度算成 `Date.now() - (-1)` ≈ **17 亿秒**，面板显示「未更新 · 1789096...s」；
- 它还被当缓存串用（`?t=-1`），值永远不变 → **浏览器不会重新拉图**。

服务端也漏了一层：`const ts = +req.query.ts_ms || Date.now()` ——
**`-1` 是 truthy**，`-1 || Date.now()` 得到 `-1`，脏数据就这么进库了。

三处都补上了：

| 位置 | 改动 |
|---|---|
| `app_main.c` `camera_task` | NTP 未同步时跳过上传，和 JSON 路径一致 |
| `app.js` `refreshCamera` | `ts_ms > 0` 才用它，否则回退 `received_ms` |
| `server.js` | `Number.isFinite(x) && x > 0` 才算合法，`/api/ingest` 直接 400 |

实测（独立起在 3001 端口验证，不影响正在跑的服务端）：合法 `ts_ms` 回归 200 且原样存下；
`ts_ms=-1` 打 ingest 得到 **400**，打 frame 得到 200 但库里落的是**服务端时间**。

## 九、版本对齐

- ESP-IDF v6.0.3（`$IDF_PATH/tools/cmake/project.cmake` 由 ESP-IDF 自身提供）
- Node.js 22（推荐 managed 22.22.2；含 npm 用来装 `express / sqlite3`）
- 浏览器：Chrome / Edge 任意近 5 年版本
- 托管组件：`espressif/esp32-camera` 2.1.7、`espressif/esp_jpeg` 1.3.1

## 十、已知边界 & 下一步

- **视觉感知进阶**：目标检测（`esp-who` 的 `object_detect`）、`esp-dl` 部署
  MobileNetV2、`.espdl` 模型量化 —— 后续周内容。
- **TLS / mTLS**：演示用 HTTP，下周补上。
- **掉线缓存**：当前是 fire-and-forget；可以加 NVS 缓存最近 N 条，恢复后回放。
- **安全**：现在 `device_id` 直接信板端，下周加签名 token。
- **多组共享**：当前靠 `?device=ABCD` 过滤；服务端再加 token 中间件。

