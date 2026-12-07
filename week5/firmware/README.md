# Week5 独立语音固件（ESP32-S3-EYE）

按运行后 BOOT 点击开始/停止录音，将板载麦克风真实音频转成 16 kHz / mono / PCM16 WAV，上传到电脑 3003 服务。此工程仅语音输入，不带 LCD、扬声器播放或 week3 采集功能。

**烧录会替换同板 week3 程序。** 单板要保留 week3 请使用浏览器麦克风；否则用第二块板运行本工程。详见[硬件与运行边界](../docs/hardware.md)。

## 环境与工程

- ESP-IDF **5.2+**，目标 `esp32s3`，ESP32-S3-EYE 板载 octal PSRAM。
- 只依赖 ESP-IDF 内置组件，无 `idf_component.yml`，无需下载 BSP/外部音频库。
- [顶层 CMake](CMakeLists.txt)、[组件定义](main/CMakeLists.txt)、[应用源码](main/app_main.c)、[配置菜单](main/Kconfig.projbuild)、[默认配置](sdkconfig.defaults)、[分区表](partitions.csv)。
- 引脚以[官方 BSP 原始头文件](https://raw.githubusercontent.com/espressif/esp-bsp/master/bsp/esp32_s3_eye/include/bsp/esp32_s3_eye.h)核实：BCLK41、WS42、DIN2、BOOT0，无扬声器，GPIO3 不使用。

## 编译和烧录（Windows CMD / ESP-IDF 命令提示符）

```bat
:: 若已有 ESP-IDF 命令提示符，可跳过 export。路径换成本机安装位置。
call D:\ESP32\esp\6.0.3\esp-idf\export.bat
cd /d D:\ESP32\week5\firmware
idf.py set-target esp32s3
idf.py menuconfig
:: Week5 Voice: 填 Wi-Fi SSID/密码和 http://电脑局域网IP:3003（无末尾斜杠）
idf.py build
:: 以下会替换同一板上的 week3 程序；确认后再执行，COM4 改为实际端口
idf.py -p COM4 flash monitor
```

其他平台在对应 ESP-IDF shell 中执行相同 `idf.py` 命令。首次 `set-target` 会重新生成配置；修改 Wi-Fi/URL 后再次 build。保留 `sdkconfig.defaults` 的 PSRAM 配置，默认凭据只是占位，不含课堂网络密码。

## 操作与协议

1. 正常上电，**不要按住 BOOT 复位/上电**。看到 `[idle]` 后点 BOOT，开始录音；再点停止，最长 10 秒自动停止。
2. 30 ms 去抖。录音、上传、等待识别不可并发；上传/轮询期间忽略按钮，回到 idle 后再开始下一段。
3. WAV 在 PSRAM 缓冲，上限 320044 字节；I2S 32-bit 双槽选择左槽高16位转单声道。诊断选项可切右槽，但需硬件证据，不应盲改引脚。
4. `POST /api/voice?source=esp32-s3-eye`，`Content-Type: audio/wav`。收到 **202 + id** 后固件 `GET /api/jobs/:id` 显示顶层 `state`。
5. 到 `awaiting_confirmation` 停止固件轮询，请去电脑浏览器列表核对识别文本，正确时再确认，才执行任务；固件**不会**自动调用 confirm。当前页面不能编辑识别任务，若识别有误请勿确认，改走文字入口提交完整任务。浏览器继续轮询后续任务/合成状态并点击播放。
6. `ready / text_only / failed` 也结束固件轮询。JSON 含服务错误信息，串口限制最多4095字节，过长会提示浏览器查看，不溢出缓冲。
7. 断网后台重连，启动/上传前等待连接最多30秒。请求超时15秒，轮询默认预算120秒；当前阻塞网络操作可能略超过预算。POST 不自动重发，超时先检查浏览器避免重复请求。
8. 无声近零信号、过短录音、I2S错误、内存失败、非202响应、非法JSON/任务id、网络与任务超时都打印明确反馈。`peak` 不是VAD，不代表识别成功。

声音在**电脑浏览器**输出：ESP32-S3-EYE 无板载扬声器，本工程不实现板端 TTS 播放。文字入口一直由浏览器/服务提供，固件故障不禁用它。

## 验证记录

- 已读取既有 week3 固件说明和配置，核实同板烧录替换风险；已读取官方 BSP 头文件核实引脚。
- 找到本机工具链：`D:\ESP32\esp\6.0.3\esp-idf`，实际版本 `ESP-IDF v6.0.3-dirty`，Python `3.11.15`。
- 实际尝试 `export.ps1`：其生成的临时激活脚本被本机签名执行策略拒绝；没有修改全局执行策略。
- 实际使用官方 `export.bat` 成功激活并运行 `idf.py --version`，随后尝试 `idf.py build`，在创建 `D:\ESP32\week5\firmware\build` 时出现 `PermissionError: [WinError 5]`。这是配置/编译开始前的 Windows 写入权限限制；**截至本记录未完成编译，未验证 IDF5.2 编译兼容性**。
- **未烧录、未上板、未录制真实板载音频、未验证端到端识别/播放**。没有把计划中的硬件验收写成已通过。
- 后续如另一次编译成功，必须按实际日志更新本节，再上板完成[硬件验收表](../docs/hardware.md#6-当堂硬件验收与提交记录)。不要以“代码生成完成”替代编译/实测结论。
