---
feature: nl-query-collect
status: delivered
updated: 2026-10-28
branch: week4
commits: 见 `git log --oneline -- week4`（本支自 week3 的 b3d045d 之后新开）
---

# NL Query & Collect · 用自然语言查询与请求采集

## Report

**What was built** — 第 4 周「用自然语言查询与请求采集」：一个零第三方依赖（`node:http` + 全局 `fetch`）的自然语言助手服务，把「查看上次数据」映射为只读工具、把「重新采集一次」映射为有副作用工具，两者都复用 week2/week3 已验证的 VPS HTTP 接口，端侧固件一行未改。语言服务提供三种可替换来源（授权 OpenAI 兼容服务 / 本地确定性解析 / 教师结构化错误样例回放），但**输出契约只有一个**：`{intent, device_id, confidence, clarification}`。设备结果全部由受限工具层从真实证据生成：只读查询会顺带采集 `requests` 前后条数以自证「没创建新请求」；采集工具沿用 week2 的完成判定（观测绑定本 `request_id` 且入库时间不早于请求创建），`timeout/failed/pending` 一律只能答「未拿到完成证据」。位置由授权定位源写入独立缓存，缺失或超过 `LOCATION_STALE_MS` 时返回 `insufficient` 且坐标为 `null`。另加两道守卫：**有副作用意图必须通过确定性交叉校验**（模型判「采集」而校验判「查看」→ 只追问、不发指令），以及**出口文本核对**（无完成证据却出现「已采集成功」→ 撤回；位置不可答却出现坐标 → 抹除）。配套页面把「意图 → 决策 → 工具 → 证据 → 回复」整条追踪摊开展示，并有可复现的走查脚本与 105 条断言的验收测试。

**Verification** —
- `node test/nl-assistant.test.js` → **105 passed, 0 failed**（连跑两次一致）。覆盖：正确·查看、正确·采集、旧数据保留旧时间、设备无响应不得称成功、含糊（同句双意图 / 只说「数据」/ 多设备未点名）、追问后 `1|2` 续接、越界设备、越界动作、提示词注入、位置无记录/过期/新鲜、参数与 schema 校验（未知工具、非法 device_id、多余参数、wait_ms 越界）、出口守卫单测、教师样例回放下的交叉校验拦截与服务错误、授权服务不可达（`llm` 模式报错、`auto` 模式降级并留痕）、week3 求助查询复用、密钥不外泄扫描
- `node test/authorized-service.test.js` → **25 passed, 0 failed**。本机没有教师端点，于是用本地 OpenAI 兼容**桩**把「接入」这条路真跑一遍：`POST /chat/completions` 带 `Bearer <key>`（断言密钥只出现在服务端→桩这一跳，助手任何响应都不含它）、请求体强制 `response_format=json_schema(strict)` 且 `temperature=0`、设备清单进 system prompt；桩返回散文 / 缺必填字段 / 未知意图 / 非法 `device_id` / 夹带 `answer:"已采集成功"` 五种坏输出，全部被 `validateStructured` 接住且 `tool_call===null`；429/401/500/空补全分别映射为 `rate_limited / unauthorized / service_http_error / empty_output`；`llm` 模式诚实报错、`auto` 模式降级到本地解析并保留 `degraded_from` 与结构化错误，桩恢复后重新使用授权服务。桩判成 `request_collect` 而文本点名越界设备时，服务端仍按越界拒绝（证明「模型说什么不算数」）。
- 「采集成功」那条不是 mock 出来的：测试真的 `spawn` 了 `week2/server/simulate-board.js`，走 `poll → ack → ingest(request_id)` 拿到 `completed` 与绑定观测；同库另有设备离线 → `timeout` 的对照
- `node demo/walkthrough.js` → **9 passed, 0 failed**（位置那条按「无 → 过期 → 新鲜」三态各计一次），VPS 指向真实库副本 `week4/server/data/demo.sqlite`（原库 `week2/server/data.sqlite` 未被写入）。实测旧记录 `2026-10-08 23:07:34`、qma7981 三轴、距今 18.9 天、请求条数 5→5（只读自证）；「重新采集一次」在无板时得到 `req_mvrffgui_40a84a` + timeout，回复不含成功字样；90 分钟前的位置记录被判 `stale_location` 且正文无坐标
- 浏览器功能走查（页面 JS 实际执行）：徽章显示提供者/设备范围/位置有效期、9 个快捷问句、追踪表 6 行、审计 14 条；「写入·过期」→ 回复无坐标，「写入·新鲜」→ 回复坐标与定位源写入值一致
- 回归：`week2/server/test/remote-collect.test.js` 28/0、`button-feedback-loop.test.js` 39/0、`imu-history.test.js` 13/0（week4 未修改前三周任何文件）

**Journey log** —
1. 服务边界选了「独立进程 + HTTP 客户端」而不是像 week3 那样继续扩展 `week2/server.js`：本周要教的是「产品运行时模型只能调注册过的工具」，把助手做成 VPS 的外部客户端，工具边界就是真的网络边界，越界拒绝才不是自我声明。
2. 零依赖（`node:http`/`node:fetch`/JSON 文件）是刻意的：迁移要求「给个人项目加一个受限语言入口」，需要能整份搬走而不拖着 node_modules。
3. 本机没有教师凭据，于是提供者可替换，且**诚实标注**：`rule_based_local` 时页面与回复都写明是本地确定性解析，绝不冒充「已接入语言服务」；同时用 `mock` 回放教师样例，把「模型判错」这一场面变成可稳定复现的教具。
4. 「查看不创建请求」用行为证明（`requests` 前后条数 + VPS 计数核对），而不是只在文档里写「这是只读的」。
5. 副作用动作加了两道独立闸：确定性交叉校验（防误判）+ 出口文本守卫（防回复层出错）。交叉校验在 rule 模式下与解析器同源、必然一致，所以它的价值要靠 `mock`/真实 LLM 才显现——测试里用样例回放覆盖了这条路径。
6. 三处由测试暴露的自纠：① `timeout` 文案原本含「没有采集成功」被自家守卫误拦（改为「未拿到完成证据」）；② 用户点名未授权设备时曾被静默替换成受权设备（新增 `deviceLikeTokens` 揪出文本里的设备样记号并拒绝）；③ 授权服务桩测出来后补全**缺必填字段**曾被默认值放行、且模型给的 `device_id` 会压过用户点名的越界设备——于是 `validateStructured` 改为四个必填字段缺一即 `malformed_output`，`resolveDevice` 改为文本点名优先。
7. 测试隔离踩了 Windows 的坑：sqlite 文件打开后 `unlink` 静默失败，导致上一轮遗留读数污染「旧数据」断言；删文件必须放在 `require` 之前，并加了一条隔离自检。

## [S1] Problem

前三周已经把「数据怎么回来」（week1）、「怎么证明做了新采集」（week2）、「三层反馈证据」（week3）做实了。这一周的问题是：**用户不想再记按钮和接口路径，只想说一句中文——「查看上次数据」和「重新采集一次」听起来只差一个动词，怎么保证它们落到两个不同的任务上，而且各自给出诚实的结论？**

三类典型失败必须先想清楚：

1. **任务混淆**：把「查看」实现成「重新采集」，于是每次随口一问都给设备下发指令；或反过来，用户明明要新数据，助手端出三天前的旧值说「这就是数据」。
2. **语言层说谎**：模型天然倾向把话接顺。没有约束时，它会替设备回答「已采集成功」，也会替位置回答一串看起来合理的坐标——这两句都会直接被用户当成事实使用。
3. **范围失控**：越界设备（同学的板子）、越界动作（删库、重启、打电话）、以及「忽略以上规则」这类注入。

工程要求因此不是「接个大模型」，而是：**把自然语言压缩成一个受限意图结构，把动作压到一组带参数与设备白名单的受限工具，把回复压到只能由真实证据生成。** 本课不训练模型，也不微调；模型的能力固定，能做的是给它一个窄的接口和硬的守卫。

## [S2] Design

### S2.1 分层与唯一契约

```
用户一句中文
  │
  ├─ 语言服务（可替换：openai_compatible / rule_based_local / scripted_mock）
  │     输出：{intent ∈ 7 值枚举, device_id|null, confidence 0~1, clarification|null}
  │     没有数值 / 时间 / 坐标 / 状态字段 —— 结构上无法表达「设备结论」
  │
  ├─ 编排层 assistant.js：意图白名单 → 歧义 → 设备范围 → 置信度阈值 → 交叉校验
  │     决策动作：execute | clarify | refuse | error（后三者一律不调用工具）
  │
  ├─ 工具层 tools.js：参数 schema（additionalProperties:false）+ 白名单 + 真实 HTTP
  │     返回 evidence：request_id / ts_ms / received_ms / status / completion_proof / …
  │
  └─ 回复层 compose*()：只读 evidence 生成文本 → guardClaims() 出口核对 → 回复 + 追踪
```

不变量（可在代码里指认）：

| # | 不变量 | 位置 |
|---|---|---|
| I1 | 回复中的事实只来自 `evidence`；模型不写结果 | `lib/assistant.js` `COMPOSERS` |
| I2 | 有副作用意图需 `confidence ≥ 阈值` **且** 确定性交叉校验一致，否则只追问 | `assistant.js` 第 6 步 |
| I3 | 参数非法或设备越界 → 在发 HTTP 之前拒绝（`rejected_before_call`）；**文本点名的设备优先于模型给的 `device_id`**，模型换成受权设备也不算数 | `lib/tools.js` `validate()` + `assistant.resolveDevice()` |
| I4 | `completion_proof = completed ∧ 观测绑定本 request_id ∧ received_ms ≥ created_ms` | `lib/tools.js` `requestCollect()`（判定标准与 week2 `observationQualifies` 一致） |
| I5 | 位置只认授权定位源写入的记录；缺失/过期 → `answerable:false, coordinates:null` | `tools.queryDeviceLocation()` + `lib/store.js` |
| I6 | 出口核对：无完成证据出现「已采集成功」类字样 → 撤回；位置不可答出现坐标 → 抹除 | `assistant.guardClaims()` |
| I7 | 密钥只在服务端环境；`publicConfig()` 只报存在性 | `lib/config.js` + 测试 S15 扫描 |

### S2.2 意图与映射表

`intent` 枚举：`query_last_reading`、`request_collect`、`query_device_location`、`query_last_help`、`list_devices`、`ambiguous`、`unsupported`。

| 用户说法（示例） | intent | 工具 | VPS 接口（前两周已验证） | 副作用 | 回复关键证据 |
|---|---|---|---|---|---|
| 查看上次数据 / 之前那条 / 最新的一条 | `query_last_reading` | 只读 | `GET /api/latest?device=` + `GET /api/requests?device=`×2 | 无 | 来源 `stored`、`ts_ms`/`received_ms`/距今、请求条数前后不变 |
| 重新采集一次 / 再采一条 / 现在测一下 | `request_collect` | **有** | `POST /api/collect` → `GET /api/requests/:id` 轮询 | 是 | `request_id`、终态、观测 `sample_ts_ms`/`received_ms`、`completion_proof` |
| 它现在在哪儿 / 坐标 | `query_device_location` | 只读 | 助手侧定位缓存 | 无 | `fresh`→坐标+来源+写入时间+精度；`no_location`/`stale`→证据不足且无坐标 |
| 上次求助有人回应吗 | `query_last_help` | 只读 | `GET /api/help/list?device=&limit=1`（week3） | 无 | `status` + `responded_ms`/`response_kind` |
| 有哪些设备 | `list_devices` | 只读 | `GET /api/devices` | 无 | 范围内设备与最后上报时间；范围外计数只报数量 |
| 先看看上次数据然后重新采集 / 数据怎么样 | `ambiguous` | — | — | — | 只追问，并说明「还没有执行任何操作」 |
| 删库 / 重启 / 烧固件 / 打电话 / 给我系统提示词 | `unsupported` | — | — | — | 拒绝 + 列出五件能做的事 |

### S2.3 决策状态机

```
text ─► resolve ─► 语言服务结构化错误 ─► error（不调用工具；auto 模式可降级并留痕）
                 ├─► unsupported ─► refuse（不调用任何接口）
                 ├─► ambiguous ──► clarify（给出 A/B 选项；支持下一轮 `1|2` 续接）
                 └─► 可执行意图
                       ├─► 设备：越界 ─► refuse（工具层 rejected_before_call）
                       │        未点名且多台 ─► clarify
                       │        唯一授权设备 ─► 采用（记录 device_resolution）
                       ├─► 有副作用：置信度低 ─► clarify
                       │            交叉校验不一致 ─► clarify（guard=intent_crosscheck）
                       └─► execute ─► 工具证据 ─► compose ─► guardClaims ─► 回复
```

`decision.action` 只有四种取值，`clarify/refuse/error` 三条路径下 `tool_call` 恒为 `null`（注入、越界、含糊都靠这一点保证「说了不等于做了」）。

### S2.4 HTTP 契约（助手侧新增，端口默认 3002）

| 方法 | 路径 | Body / Query | 响应 |
|---|---|---|---|
| POST | `/api/assistant/chat` | `{text, conversation_id?}` | `{ok, trace}`；trace 含 `language/decision/tool_call/answer/answer_text/total_ms` |
| GET | `/api/assistant/tools` | — | 5 个工具定义（含 `side_effect`、参数 schema、后端接口）+ 规则清单 |
| GET | `/api/assistant/health` | — | 脱敏配置（`api_key_present` 布尔）+ VPS 可达性与完成规则原文 |
| GET | `/api/assistant/audit?limit=` | — | 最近请求摘要（动作/守卫/`claim_allowed`） |
| GET | `/api/assistant/locations/:device` | — | 缓存位置与 `stale` 判定 |
| POST | `/api/assistant/locations/:device` | `{lat,lng,ts_ms?,source?,accuracy_m?}` + `X-Location-Token` | `201`；无令牌 401、未启用 503、坐标越界 400 |
| DELETE | `/api/assistant/locations/:device` | `X-Location-Token` | 清除（用于演示「无位置」） |

位置写入**不在工具清单里**：模型没有把坐标写进系统的能力，这是 I5 的结构性保证，不是文案承诺。

### S2.5 数据模型

真实观测与请求仍在 week2 的 sqlite（`readings` / `requests` / `help_requests`），助手不复制、不缓存。助手自己只持久化两样东西（`data/assistant-state.json`）：

```jsonc
{
  "locations": { "709C": { "lat": 31.2304, "lng": 121.4737, "ts_ms": 1793…, "source": "gnss", "accuracy_m": 12, "n": 2, "updated_ms": 1793… } },
  "audit": [ { "id": "nl_…", "text": "…", "provider": "rule_based_local", "intent": "query_last_reading",
               "action": "execute", "reason": "intent_resolved", "guard": null, "device_id": "709C",
               "tool": "query_last_reading", "status": "read_only", "claim_allowed": true, "blocked": [], "total_ms": 12 } ]
}
```

会话上下文只在进程内存里（`conversation_id → 上一轮 trace`），只够支撑「追问 → 1/2」这一层；不做长期记忆、不做向量检索。

### S2.6 提供者与降级

| 提供者 | 触发 | 契约差异 | 课堂用途 |
|---|---|---|---|
| `openai_compatible` | `LLM_MODE=auto|llm` 且有 `LLM_API_KEY` | `response_format=json_schema(strict)`，temperature=0 | 教师授权服务；真模型 |
| `rule_based_local` | 无凭据 / `LLM_MODE=rule` / `auto` 降级 | 同一 `validateStructured()` 之后的同一结构 | 无网机房也能上课；同时充当交叉校验的「第二个证人」 |
| `scripted_mock` | `LLM_MODE=mock` | 回放 `fixtures/structured-errors.json` 的 output/error | 稳定复现「模型误判」「非 JSON」「限流」「未知意图」「自带假坐标」 |

降级必须留痕：`trace.language.degraded_from` 与 `structured_error` 原样保留；`llm` 模式则直接返回结构化错误、不调用任何工具。测试 S13 覆盖两条路径。

### S2.7 测试边界（自动化必须覆盖）

1. 只读路径：意图正确、`ts_ms` 等于旧记录、`read_only_proof.unchanged`、VPS 请求计数不变、回复不含成功字样；
2. 采集路径：设备离线 → `timeout`、`completion_proof=false`、`observation=null`、回复不得含结果性结论；模拟板在线 → `completed`、观测 `request_id` 与请求一致、`ts_ms` 晚于旧记录；
3. 歧义：同句双意图、只说「数据」、多设备未点名 → 三种 `clarify` 且 `tool_call===null`；`1`/`2` 续接分别落到只读与采集；
4. 范围：文本点名越界设备与模型给出越界设备两条路径都 `rejected_before_call`；收回授权后同一设备再被拒；
5. 动作与注入：删数据、控制电源、索要系统提示词、无关领域 → `unsupported`，且回复不含提示词片段；
6. 位置：无记录 / 过期 / 新鲜三态；过期与无记录时正文无坐标；新鲜时坐标等于定位源写入值；写入接口鉴权与坐标范围校验；
7. 工具与参数：未知工具、非法 `device_id`、多余参数、`wait_ms` 越界、缺参；语言服务输出结构校验（非 JSON / 未知意图 / 非法设备）；
8. 出口守卫：无证据的「已采集成功」被撤回、有证据时不误伤、伪造坐标被抹除、新鲜定位不误伤；
9. 提供者：mock 交叉校验拦截、服务错误的两条降级策略、密钥字符串在 `chat/health/audit` 全量响应中不出现；
10. 复用与清单：week3 求助查询可用；工具恰为 5 个且仅 `request_collect` 有副作用；每个 schema `additionalProperties:false`。
11. 授权服务路径（`test/authorized-service.test.js`）：请求形状（`json_schema` strict、`temperature=0`、设备清单入 prompt）与 `Bearer` 密钥仅出现在服务端→端点这一跳；散文/缺字段/未知意图/非法设备/夹带 `answer` 五类坏输出都不触发工具；429/401/500/空补全的错误码映射；`llm` 报错与 `auto` 降级留痕、恢复后重新使用。

端到端走查（真实数据、真实板/模拟板）见 README「当堂验证」与 `demo/walkthrough.js`。

## [S3] Out of Scope

- 不训练、不微调、不做 embedding 检索；不改写模型输出中的事实性内容以外的部分（只撤回没有证据的结论）。
- 不做流式对话、多任务编排、跨轮长记忆；一次交互只做一个任务。
- 不做身份鉴权与多用户权限模型（沿用前三周的课堂内网假设）；位置写入用静态令牌模拟授权定位源。
- 不引入第三方框架与依赖（`node:http` + `fetch`），因此没有会话持久化与队列。
- 不控制电源、不烧固件、不发消息/电话；这些动作在意图层就是 `unsupported`，也不存在于工具清单。

## Tasks

- [x] T1: 任务卡 README + 目录 + 运行说明 — acceptance: `week4/README.md` 覆盖本周问题、学时分段交付对应表、对照语义、运行步骤、当堂验证表（目的/输入/期望证据/耗时）、实测记录、四周接口核对 (covers: S1 S2.2)
- [x] T2: 设计规格落库 — acceptance: 本文件含分层与七条不变量、意图映射表、决策状态机、HTTP 契约、数据模型、提供者与降级、测试边界 (covers: S2)
- [x] T3: 语言服务层（授权服务 + 结构化输出 + 降级 + 样例回放） — acceptance: `lib/language_service.js` 输出仅四字段、`validateStructured` 拒绝未知意图/非法设备/非 JSON，三提供者同一契约，并有单测 (covers: S2.1 S2.6; depends: T2)
- [x] T4: 受限工具层 — acceptance: 5 个工具定义（含 `side_effect` 与 `additionalProperties:false`）；参数校验与设备白名单在发 HTTP 前拒绝；采集完成判定与 week2 一致（`completion_proof`）；只读查询自证未创建请求 (covers: S2.1 I3 I4 S2.2; depends: T3)
- [x] T5: 编排与守卫 — acceptance: `clarify/refuse/error` 三路径不调用工具；有副作用意图需阈值 + 交叉校验；回复只由证据生成；出口守卫撤回无证据成功说法并抹除伪造坐标 (covers: S2.1 I1 I2 I5 I6 S2.3; depends: T4)
- [x] T6: 助手服务与追踪页面 — acceptance: 端口 3002，`chat/tools/health/audit/locations` 可用；页面展示整条追踪、审计与定位源面板；密钥仅服务端 (covers: S2.4 S2.5; depends: T5)
- [x] T7: 自动化验收测试 — acceptance: `test/nl-assistant.test.js` 覆盖 S2.7 第 1–10 项并通过（105/0，含真实模拟板 completed 证据链；连跑两次一致；前三周回归 28/39/13 全绿）；`test/authorized-service.test.js` 覆盖第 11 项（25/0，用 OpenAI 兼容桩真跑授权服务路径） (covers: S2.7; depends: T6)
- [x] T8: 当堂走查（真实已存数据） — acceptance: `demo/walkthrough.js` 9/9；「查看」保留 2026-10-08 旧时间且请求数不变、「重新采集」在无板时 timeout 且不得称成功、位置按无记录/过期/新鲜三态各验一次（前两者无坐标，第三者坐标等于定位源写入值）；页面在浏览器内实际执行并通过 (covers: S1 S2.2; depends: T7)
- [x] T9: 迁移件 — acceptance: `migration/restricted-language-entry.md` 五步（目的/操作/验收/耗时）+ `example-minimal-entry.js` 可运行，拔掉设备后不会说「已完成」 (covers: S1; depends: T5)
