# Week3 固件 · 三周合一（采样 + 指令通道 + 按键求助）

本目录是 week1 固件的**三周合一版本**：在 week1 主流程上集成 week2 指令通道与 week3 按键求助，使用 ESP32-S3-EYE 板载 BOOT 键（GPIO0）触发。

## 功能对照

| 周 | 能力 | 触发 / 证据 |
|---|---|---|
| Week1 | 周期采集 + 摄像头帧上传 | 由 `CONFIG_W1_SAMPLE_MS` / `CONFIG_W1_CAM_INTERVAL_MS` 驱动 |
| Week2 | 远程采集指令通道（collect_once / pull / ack） | 由 week2 服务端派发，板端 `cmd_channel` 领取执行 |
| Week3 | 按键触发求助（POST /api/help/trigger） | BOOT 键（GPIO0）按下 → 本地反馈串口日志 → 远端触发 |

## 联网路径

USB-C 仅做串口打印（monitor）；板子走 Wi-Fi 接入 `10.1.41.11` 网络，服务端监听 3001。

- **电脑 IP**：`10.1.41.11`（网线接入）
- **服务端**：`node D:\ESP32\week2\server\server.js`（监听 3001，包含 week3 `/api/help/*` 端点）
- **仪表**：`http://10.1.41.11:3001/wearer.html` / `help.html` / `?device=709C`
- **固件 `CONFIG_W1_INGEST_URL`**：`http://10.1.41.11:3001/api/ingest`

## 编译

用你熟悉的 idf.py 包装器即可，例如（Windows）：

```bat
:: 切到 week3 固件根
cd /d D:\ESP32\week3\firmware

:: 设置 IDF 环境（用你电脑上已下好的 esp-idf 6.0.3）
call D:\ESP32\esp\6.0.3\esp-idf\export.bat

:: 指定板型（ESP32-S3）与编译目标
idf.py set-target esp32s3

:: 配置菜单：可改 Wi-Fi SSID/PWD、BOOT 键 GPIO、服务端地址、摄像头分辨率
idf.py menuconfig
#   Top → Week1 IoT          (Wi-Fi / I2C / 摄像头 / INGSET_URL)
#   Top → Week3 Help Button  (BOOT 键 GPIO；默认 0 = ESP32-S3-EYE 板载)

:: 编译
idf.py build
```

如果直接跑 `idf.py` 不可用，可以参考 `D:\ESP32\week1_iot\` 下已有的 `idf_run.py` / `flash-com4.bat`。

## 烧录 / 监控

```bat
:: 烧录（替换 COM4 为你的实际端口）
idf.py -p COM4 flash

:: 监控串口日志
idf.py -p COM4 monitor
```

## 当堂验证

1. 串口日志里能看到 `WIFI: connected: device_id=… 10.1.41.xxx`，`NTP ready: <ts>`。
2. 浏览器打开 `http://10.1.41.11:3001/?device=<板子的 MAC 后 4 位>` 看到 week1/2 数据流与摄像头帧。
3. 按一下 ESP32-S3-EYE 的 BOOT 键（GPIO0）→ 串口立刻打印：

   ```
   HELP >>> HELP pressed -- local_confirmed
   HELP [FEEDBACK] local_confirmed ts=xxxx
   CMD trigger POST ... 200
   HELP remote_received request_id=help_xxxxx_yyyyy received_ms=xxxxxx
   HELP [FEEDBACK] remote_received rid=help_xxxxx_yyyyy ts=xxxx
   ```

4. 在另一浏览器打开 `http://10.1.41.11:3001/help.html?device=<same>`，看到刚触发的求助，点「知道了」→ 佩戴者端 `poll` 拿到回应，串口打印 `viewer_responded`。
5. 断网（拔网线或禁用 10.1.41.0/24 Wi-Fi）再按 BOOT → 串口只到 `local_confirmed`，不得出现 `remote_received`。

## 关键文件

```
week3/firmware/
├── CMakeLists.txt                          # 顶层项目文件（指向 main/）
├── partitions.csv                          # 与 week1 相同的分区表
├── sdkconfig.defaults                      # 默认配置（Wi-Fi/URL/按键 GPIO）
└── main/
    ├── Kconfig.projbuild                   # 配置菜单（Week1 IoT / Week3 Help Button）
    ├── CMakeLists.txt                      # idf_component_register(...)
    ├── app_main.c                          # 集成 week1 采样 + week2 指令 + week3 按键
    ├── wifi_sta.{c,h}                      # Wi-Fi STA
    ├── ntp_time.{c,h}                      # SNTP 时间
    ├── uploader.{c,h}                      # HTTP POST（JSON 长连接 / JPEG 短连接）
    ├── chip_temp.{c,h}                     # 片内温度
    ├── imu_mpu6050.{c,h}                   # 外接 IMU
    ├── camera_eye.{c,h}                    # 板载摄像头
    ├── cmd_channel.{c,h}                   # Week2 指令通道
    ├── help_button.{c,h}                   # Week3 按键求助
    └── idf_component.yml                   # 托管组件（espressif/esp32-camera）
```

## 未做（留给后续）

- 板端接收查看者回应（需加一个 `poll /api/help/:id` 任务）
- 本地灯/蜂鸣器反馈（在 `help_feedback_log` 里加 gpio_set_level / ledc_set_freq）
- 触摸按键、震动反馈、屏幕显示
