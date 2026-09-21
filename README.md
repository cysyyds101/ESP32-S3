# ESP32 课程工程根目录

| 路径 | 说明 |
|---|---|
| `index.html` + `styles.css` + `app.js` | **第 2 周课程页**（浏览器直接打开）：问题讲解、状态图、交互演示、连接 week2 服务 |
| `week1_iot/` | 第 1 周：传感采集 → 上传 → Web 展示（device_id=709C） |
| `week2/` | 第 2 周：远程采集指令与执行结果反馈 |

## 第 2 周快速开始

```bat
cd /d D:\ESP32\week2\server
node server.js
node simulate-board.js 709C
```

- 仪表：http://127.0.0.1:3001/?device=709C
- 课程页：打开 `D:\ESP32\index.html`
- 测试：`node test/remote-collect.test.js`

## 本周问题

点击「采集一次最新数据」时，用 **request_id + 设备回执 + 绑定的新观测** 证明开发板做了新采集；旧库值不能冒充完成；超时 ≠ 硬件故障。
