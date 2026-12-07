# Week 5 发布记录：按键说话与语音播报

- **主题**：ESP32-S3-EYE 真实音频输入—文本任务—电脑语音输出
- **目标硬件**：ESP32-S3-EYE；官方 BSP 核实 I2S 麦克风 BCLK GPIO41、WS GPIO42、DIN GPIO2；BOOT/GPIO0；板上无扬声器。
- **音频来源**：板端固件 `esp32-s3-eye` 或浏览器麦克风；服务接收 16 kHz、单声道、PCM16 WAV。
- **运行位置**：ESP32 录音端；Week5 Node 服务（默认 3003）；Week4 助手（默认 3002）；Week2/3 数据服务（默认 3001）；语音合成音频由电脑浏览器播放。
- **核心安全流程**：识别后显示文本，必须人工确认才调用 Week4 任务；不自动确认；第4周仍以真实 request_id/观测证据判断采集完成。
- **状态**：queued → recognizing → awaiting_confirmation → executing → task_completed → synthesizing → ready/text_only/failed。

## 已验证

- `node week5/server/test/voice.test.js`：4组自动化测试通过。
- 页面内联 JavaScript 语法检查通过。
- 面板插件注册检查通过，已安装到当前 DSH profile，功能入口为“第5周语音实验”。
- 覆盖无声、识别失败、服务超时、重复确认拦截、TTS失败保留文字和无密钥文字降级。

## 尚未验证

- ESP-IDF 固件创建 build 目录时遇到 Windows `WinError 5`，尚未编译通过。
- 未烧录、未连接真实板、未完成真实麦克风和授权 ASR/TTS 的端到端验收。
- 第4周完整回归本轮因测试数据库 `SQLITE_READONLY` 未跑完。
- Week5 GUI 插件使用本地 profile 安装，不把 DSH 安装包或 profile 数据提交到本仓库。

## 个人项目迁移任务

推荐任务：双手操作设备时询问“查看上次数据”，听取记录时间与结果。该任务是只读操作，适合先验证语音链路；如迁移“重新采集”，必须保留人工确认和 request_id 完成证据。
