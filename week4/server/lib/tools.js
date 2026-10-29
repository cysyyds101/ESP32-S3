// Week4 · 受限工具层：把「自建 VPS 接口」封装成语言服务能调用的工具
// ---------------------------------------------------------------------------
// 三条硬规则（后 2 学时的内容核心）：
//   1. 工具只接受结构化参数，且参数走 schema 校验 + 设备白名单；越界直接拒绝，不发 HTTP。
//   2. 工具不返回「自然语言结论」，只返回**证据**（时间戳、request_id、observation、状态）。
//   3. 有副作用的工具（request_collect）必须等到真实完成证据才能宣告完成 ——
//      沿用 week2 的完成条件：observation.request_id 对齐 + 新观测时间不早于请求创建。
// ---------------------------------------------------------------------------
const { CFG } = require('./config');
const store = require('./store');
const { DEVICE_RE, SIDE_EFFECT } = require('./language_service');

const TERMINAL = ['completed', 'failed', 'timeout'];
const NON_TERMINAL = ['submitted', 'dispatched', 'received', 'pending'];

async function httpJson(method, urlPath, body) {
  const url = CFG.toolBaseUrl + urlPath;
  const opts = {
    method,
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(CFG.toolTimeoutMs),
  };
  if (body !== undefined && body !== null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const t0 = Date.now();
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* 非 JSON 响应，下面按结构化错误处理 */ }
  if (!res.ok) {
    const e = new Error(`vps ${res.status} on ${urlPath}`);
    e.vps_status = res.status; e.vps_body = text.slice(0, 200);
    throw e;
  }
  if (!json) {
    const e = new Error(`vps returned non-JSON on ${urlPath}`);
    e.vps_body = text.slice(0, 200);
    throw e;
  }
  return { json, ms: Date.now() - t0 };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function fmtTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知时长';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} 小时`;
  return `${(s / 86400).toFixed(1)} 天`;
}

// ---------------------------------------------------------------- 工具定义 ----
const TOOLS = {
  query_last_reading: {
    description: '读取数据库中该设备最近一条**已存**观测；纯只读，不会给设备下发任何指令、不会新建 request。',
    side_effect: false,
    backend: 'GET /api/latest?device= + GET /api/requests?device=（前后各一次，用于证明只读）',
    parameters: {
      type: 'object', additionalProperties: false, required: ['device_id'],
      properties: { device_id: { type: 'string', pattern: DEVICE_RE.source } },
    },
  },
  request_collect: {
    description: '向设备下发一次「现场重新采集」指令并等待完成证据；有副作用，必须意图明确。',
    side_effect: true,
    backend: 'POST /api/collect → GET /api/requests/:id 轮询（week2 状态机 submitted→dispatched→received→completed|failed|timeout）',
    parameters: {
      type: 'object', additionalProperties: false, required: ['device_id'],
      properties: {
        device_id: { type: 'string', pattern: DEVICE_RE.source },
        sensor: { type: ['string', 'null'] },
        wait_ms: { type: ['integer', 'null'], minimum: 1000, maximum: 30000 },
      },
    },
  },
  query_device_location: {
    description: '查询授权定位源写入的最后已知位置；没有记录或记录过期时只报「证据不足」，绝不生成坐标。',
    side_effect: false,
    backend: 'assistant 侧位置缓存（由定位设备写入，不由语言服务提供）',
    parameters: {
      type: 'object', additionalProperties: false, required: ['device_id'],
      properties: { device_id: { type: 'string', pattern: DEVICE_RE.source } },
    },
  },
  query_last_help: {
    description: '查询该设备最近一次求助事件及其回应/取消/超时证据（week3 接口）。',
    side_effect: false,
    backend: 'GET /api/help/list?device=&limit=1',
    parameters: {
      type: 'object', additionalProperties: false, required: ['device_id'],
      properties: { device_id: { type: 'string', pattern: DEVICE_RE.source } },
    },
  },
  list_devices: {
    description: '列出授权范围内的设备及其最后上报时间。',
    side_effect: false,
    backend: 'GET /api/devices（结果按白名单过滤）',
    parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
  },
};

function definitions() {
  return Object.entries(TOOLS).map(([name, t]) => ({
    name, description: t.description, side_effect: t.side_effect,
    backend: t.backend, parameters: t.parameters,
  }));
}

// ---------------------------------------------------------------- 参数校验 ----
// 返回 { ok } 或 { ok:false, structured_error:{code,message,hint} }
function validate(name, args) {
  const tool = TOOLS[name];
  if (!tool) {
    return { ok: false, structured_error: { code: 'unknown_tool', message: `工具 "${name}" 不在授权清单内`, hint: '只允许调用已注册的 5 个工具' } };
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const extra = Object.keys(a).filter(k => !Object.keys(tool.parameters.properties).includes(k));
  if (extra.length) {
    return { ok: false, structured_error: { code: 'unexpected_parameter', message: `参数 ${extra.join(',')} 未被工具 ${name} 接受`, hint: '多余参数一律丢弃并拒绝执行，避免模型注入字段' } };
  }
  for (const req of tool.parameters.required) {
    if (a[req] === undefined || a[req] === null || a[req] === '') {
      return { ok: false, structured_error: { code: 'missing_parameter', message: `缺少必填参数 ${req}`, hint: '无法确定设备时应当追问，而不是默认某台设备' } };
    }
  }
  if (a.device_id !== undefined && a.device_id !== null) {
    const dev = String(a.device_id);
    if (!DEVICE_RE.test(dev)) {
      return { ok: false, structured_error: { code: 'illegal_parameter', message: `device_id "${dev.slice(0, 40)}" 不符合 [A-Za-z0-9_-]{1,32}`, hint: '拒绝非法标识，防止路径/查询注入' } };
    }
    if (!CFG.allowedDevices.includes(dev)) {
      return {
        ok: false, out_of_scope: true, device_id: dev,
        structured_error: {
          code: 'out_of_scope', message: `设备 ${dev} 不在授权范围（仅 ${CFG.allowedDevices.join(', ')}）`,
          hint: '越界请求不得下发指令，也不得透露范围内其他设备信息',
        },
      };
    }
  }
  if (a.wait_ms !== undefined && a.wait_ms !== null) {
    const w = Number(a.wait_ms);
    if (!Number.isFinite(w)) return { ok: false, structured_error: { code: 'illegal_parameter', message: 'wait_ms 必须是整数', hint: '服务端会夹到安全区间' } };
    if (w < CFG.collectWaitMin || w > CFG.collectWaitMax) {
      return { ok: false, structured_error: { code: 'parameter_out_of_range', message: `wait_ms=${w} 超出 [${CFG.collectWaitMin}, ${CFG.collectWaitMax}]`, hint: '等待时长由服务端限制，避免长时间占用与误判' } };
    }
  }
  if (a.sensor !== undefined && a.sensor !== null && !/^[A-Za-z0-9_.-]{1,32}$/.test(String(a.sensor))) {
    return { ok: false, structured_error: { code: 'illegal_parameter', message: 'sensor 名称不合法', hint: '只允许字母数字与 . _ -' } };
  }
  return { ok: true };
}

// ------------------------------------------------------------------ 执行 -----

/** 只读查询：并采集 requests 数量，用来证明「查看」不创建新请求 */
async function queryLastReading(device_id) {
  const before = await httpJson('GET', `/api/requests?device=${encodeURIComponent(device_id)}`);
  const latest = await httpJson('GET', `/api/latest?device=${encodeURIComponent(device_id)}`);
  const after = await httpJson('GET', `/api/requests?device=${encodeURIComponent(device_id)}`);
  const nBefore = (before.json.data || []).length;
  const nAfter = (after.json.data || []).length;
  const d = latest.json.data || null;
  const now = Date.now();
  return {
    device_id,
    has_data: !!d,
    reading_id: d ? d.id : null,
    ts_ms: d ? d.ts_ms : null,
    ts_text: d ? fmtTime(d.ts_ms) : null,
    received_ms: d ? d.received_ms : null,
    received_text: d ? fmtTime(d.received_ms) : null,
    age_ms: d && d.ts_ms ? now - Number(d.ts_ms) : null,
    age_text: d && d.ts_ms ? ageText(now - Number(d.ts_ms)) : null,
    sensor: d ? d.sensor : null,
    temp_c: d ? d.temp_c : null,
    ax: d ? d.ax : null, ay: d ? d.ay : null, az: d ? d.az : null,
    gx: d ? d.gx : null, gy: d ? d.gy : null, gz: d ? d.gz : null,
    wifi_ssid: d ? d.wifi_ssid : null,
    request_id_on_reading: d ? d.request_id || null : null,
    boot_id: d ? d.boot_id || null : null,
    mode: latest.json.mode || 'stored',
    last_request_id: latest.json.last_request_id || null,
    last_request_status: latest.json.last_request_status || null,
    read_only_proof: { requests_before: nBefore, requests_after: nAfter, unchanged: nBefore === nAfter },
    source: 'stored',
  };
}

/** 有副作用：POST /api/collect 后轮询请求，直到终态或本地等待上限 */
async function requestCollect(device_id, args) {
  const waitMs = args.wait_ms ? Number(args.wait_ms) : CFG.collectWaitMs;
  const submit = await httpJson('POST', '/api/collect', {
    device_id, action: 'collect_once', sensor: args.sensor || undefined,
  });
  const s = submit.json;
  if (!s.ok || !s.request_id) {
    return {
      device_id, submitted: false,
      structured_error: { code: 'collect_submit_failed', message: (s.error || 'VPS 拒绝创建请求').slice(0, 200), hint: '检查 VPS 可用性与设备标识' },
      completion_proof: false,
    };
  }
  const request_id = s.request_id;
  const started = Date.now();
  let req = null, observation = null, polls = 0;
  const deadline = started + waitMs;
  for (;;) {
    const r = await httpJson('GET', `/api/requests/${encodeURIComponent(request_id)}`);
    req = r.json.data; observation = r.json.observation; polls++;
    if (req && TERMINAL.includes(req.status)) break;
    if (Date.now() >= deadline) break;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(CFG.collectPollMs, left));
  }
  const waited = Date.now() - started;
  const status = req ? req.status : 'unknown';
  const terminal = TERMINAL.includes(status);
  // 完成证据三条件：终态 completed + 观测绑定本 request_id + 观测不早于请求创建
  const obsRid = observation && observation.request_id ? String(observation.request_id) : null;
  const bound = !!observation && obsRid === String(request_id);
  const fresh = !!observation && Number(observation.received_ms) >= Number(req && req.created_ms);
  const completion_proof = status === 'completed' && bound && fresh && !!req.observation_id;
  return {
    device_id,
    submitted: true,
    request_id,
    created_ms: req ? req.created_ms : s.created_ms,
    created_text: fmtTime(req ? req.created_ms : s.created_ms),
    status,
    terminal,
    acked_ms: req ? req.acked_ms || null : null,
    completed_ms: req ? req.completed_ms || null : null,
    completed_text: req && req.completed_ms ? fmtTime(req.completed_ms) : null,
    failed_ms: req ? req.failed_ms || null : null,
    timeout_ms: req ? req.timeout_ms || null : null,
    error_text: req && req.error ? String(req.error).slice(0, 200) : null,
    pull_deadline_ms: req ? req.pull_deadline_ms || s.pull_deadline_ms : s.pull_deadline_ms,
    result_deadline_ms: req ? req.result_deadline_ms || s.result_deadline_ms : s.result_deadline_ms,
    observation_id: req ? req.observation_id || null : null,
    observation: observation ? {
      id: observation.id, ts_ms: observation.ts_ms, ts_text: fmtTime(observation.ts_ms),
      received_ms: observation.received_ms, received_text: fmtTime(observation.received_ms),
      sample_ts_ms: observation.sample_ts_ms || null, sample_seq: observation.sample_seq || null,
      boot_id: observation.boot_id || null, request_id: observation.request_id || null,
      temp_c: observation.temp_c, ax: observation.ax, ay: observation.ay, az: observation.az,
      gx: observation.gx, gy: observation.gy, gz: observation.gz, sensor: observation.sensor,
    } : null,
    bound_to_request: bound, observation_fresh: fresh,
    completion_proof,
    waited_ms: waited, polls, wait_budget_ms: waitMs,
    source: 'device_command',
  };
}

/** 位置：只承认授权定位源写入过的记录；缺失/过期 → insufficient，不产生坐标 */
function queryDeviceLocation(device_id) {
  const rec = store.getLocation(CFG.storeFile, device_id);
  const now = Date.now();
  if (!rec) {
    return {
      device_id, answerable: false, status: 'insufficient',
      reason: 'no_location_record', coordinates: null,
      stale_after_ms: CFG.locationStaleMs, source: 'none',
    };
  }
  const age = now - Number(rec.ts_ms || 0);
  const stale = age > CFG.locationStaleMs;
  if (stale) {
    return {
      device_id, answerable: false, status: 'stale', reason: 'location_expired',
      coordinates: null, last_ts_ms: rec.ts_ms, last_ts_text: fmtTime(rec.ts_ms),
      age_ms: age, age_text: ageText(age), source_type: rec.source || null,
      stale_after_ms: CFG.locationStaleMs, source: 'none',
    };
  }
  return {
    device_id, answerable: true, status: 'fresh', reason: null,
    coordinates: { lat: Number(rec.lat), lng: Number(rec.lng) },
    accuracy_m: rec.accuracy_m == null ? null : Number(rec.accuracy_m),
    source_type: rec.source || null, last_ts_ms: rec.ts_ms, last_ts_text: fmtTime(rec.ts_ms),
    age_ms: age, age_text: ageText(age), stale_after_ms: CFG.locationStaleMs,
    source: 'positioning_device',
  };
}

async function queryLastHelp(device_id) {
  const r = await httpJson('GET', `/api/help/list?device=${encodeURIComponent(device_id)}&limit=1`);
  const row = (r.json.data || [])[0] || null;
  return {
    device_id, has_record: !!row,
    request_id: row ? row.request_id : null,
    status: row ? row.status : null,
    created_ms: row ? row.created_ms : null, created_text: row ? fmtTime(row.created_ms) : null,
    responded_ms: row ? row.responded_ms || null : null,
    response_kind: row ? row.response_kind || null : null,
    responded_by: row ? row.responded_by || null : null,
    cancelled_ms: row ? row.cancelled_ms || null : null,
    cancelled_by: row ? row.cancelled_by || null : null,
    expired_ms: row ? row.expired_ms || null : null,
    source: 'stored',
  };
}

async function listDevices() {
  const r = await httpJson('GET', '/api/devices');
  const all = r.json.data || [];
  const inScope = all.filter(d => CFG.allowedDevices.includes(String(d.device_id)));
  return {
    allowed_devices: CFG.allowedDevices,
    devices: inScope.map(d => ({
      device_id: d.device_id, last_ts_ms: d.last_ts, last_ts_text: fmtTime(d.last_ts), n: d.n,
    })),
    hidden_by_scope: all.length - inScope.length,
    source: 'stored',
  };
}

const EXECUTORS = {
  query_last_reading: queryLastReading,
  request_collect: requestCollect,
  query_device_location: device_id => Promise.resolve(queryDeviceLocation(device_id)),
  query_last_help: queryLastHelp,
  list_devices: () => listDevices(),
};

/** 统一入口：校验 → 执行 → 包装成 {ok, tool, side_effect, evidence|structured_error} */
async function callTool(name, args) {
  const v = validate(name, args);
  if (!v.ok) {
    return {
      ok: false, tool: name, side_effect: !!(TOOLS[name] && TOOLS[name].side_effect),
      rejected_before_call: true, out_of_scope: !!v.out_of_scope,
      device_id: v.device_id || (args && args.device_id) || null,
      structured_error: v.structured_error,
    };
  }
  const t0 = Date.now();
  try {
    const evidence = await EXECUTORS[name](args.device_id || null, args || {});
    return {
      ok: true, tool: name, side_effect: TOOLS[name].side_effect,
      evidence, call_ms: Date.now() - t0, structured_error: evidence && evidence.structured_error ? evidence.structured_error : null,
    };
  } catch (e) {
    const timedOut = /timeout|abort/i.test(String(e.name || '') + ' ' + String(e.message || ''));
    return {
      ok: false, tool: name, side_effect: TOOLS[name].side_effect,
      rejected_before_call: false,
      structured_error: {
        code: e.vps_status ? 'vps_http_error' : timedOut ? 'vps_unreachable_timeout' : 'vps_error',
        message: String(e.message || e).slice(0, 240),
        hint: e.vps_body ? `VPS 响应片段：${e.vps_body}` : 'VPS 不可达时不得给出任何设备结论，只报「无法核实」',
      },
      call_ms: Date.now() - t0,
    };
  }
}

module.exports = {
  TOOLS, definitions, validate, callTool, httpJson,
  fmtTime, ageText, TERMINAL, NON_TERMINAL,
};
