# ESP32 课程工程根目录

| 路径 | 说明 |
|---|---|
| `portal/` | **课程控制台**（:3010）：一页四栏，第 1～4 周功能同源直连，含跨周自检；前三周服务与页面未改动 |
| `index.html` + `styles.css` + `app.js` | **第 2 周课程页**（浏览器直接打开）：问题讲解、状态图、交互演示、连接 week2 服务 |
| `week1_iot/` | 第 1 周：传感采集 → 上传 → Web 展示（device_id=709C） |
| `week2/` | 第 2 周：远程采集指令与执行结果反馈 |
| `week3/` | 第 3 周：按键触发与物理反馈闭环（本地/远端/查看者三层证据，服务端在 week2 上扩展） |
| `week4/` | 第 4 周：用自然语言查询与请求采集（受限工具 + 证据化回复，助手服务独立进程 3002） |

## 课程控制台快速开始

```bat
cd /d D:\ESP32\portal
start-all.bat            :: 起 week1/week2/week4 + 门户，并打开 http://127.0.0.1:3010/
```

- 想只跑一周照旧：各周目录里 `node server.js` 即可，门户不是前置条件
- 当堂演示不想写真实库：`set DEMO_COPY=1 && start-all.bat`
- 代理层测试：`node test\portal.test.js`（31 条断言）

## 第 2 周快速开始

```bat
cd /d D:\ESP32\week2\server
node server.js
node simulate-board.js 709C
```

- 仪表：http://127.0.0.1:3001/?device=709C
- 课程页：打开 `D:\ESP32\index.html`
- 测试：`node test/remote-collect.test.js`

## 第 4 周快速开始

```bat
cd /d D:\ESP32\week2\server && node server.js          :: VPS（前三周接口，未改动）
cd /d D:\ESP32\week4\server && node server.js          :: 自然语言助手（零依赖，:3002）
node demo\walkthrough.js                               :: 当堂验证走查
node test\nl-assistant.test.js                         :: 105 条验收断言
```

- 助手页：http://127.0.0.1:3002/
- 说明：`week4/README.md` · 理论讲稿 `week4/docs/theory/dev-assistant-vs-product-runtime.md`
- 没有授权语言服务凭据时，助手会诚实改用服务端确定性解析（页面徽章会写清楚）

## 本周问题

点击「采集一次最新数据」时，用 **request_id + 设备回执 + 绑定的新观测** 证明开发板做了新采集；旧库值不能冒充完成；超时 ≠ 硬件故障。

第 4 周接着问：**「查看上次数据」和「重新采集一次」怎样映射成两个不同任务？** 答：只读工具 `GET /api/latest`（旧时间保持不变、不新增请求）对 有副作用工具 `POST /api/collect` + 等新证据；语言服务只输出意图与参数，回复里的时间、数值、状态一律来自服务端证据——没有完成证据就不说「已采集成功」，没有位置或位置过期就不给坐标。
