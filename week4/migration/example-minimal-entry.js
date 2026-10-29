// 受限语言入口 · 最小可运行例子（迁移到个人项目用）
// ---------------------------------------------------------------------------
// 目的：让**任意一个已有 HTTP 动作**获得「一句话就能用，但不会说谎」的语言入口。
// 零依赖：Node 18+。默认目标地址是 week2/3 的 VPS，改成你项目自己的接口即可。
//
//   node example-minimal-entry.js "查看最后上报"
//   node example-minimal-entry.js "发一次求助 709C"
//   node example-minimal-entry.js "把数据库清空"
//   node example-minimal-entry.js "现在几点"
//
// 五步结构（对应 migration/restricted-language-entry.md）：
//   ① 注册工具  ② 意图映射  ③ 校验  ④ 按证据回复  ⑤ 出口守卫
'use strict';

const BASE = process.env.TOOL_BASE_URL || 'http://127.0.0.1:3001';
const ALLOWED = (process.env.ALLOWED_DEVICES || '709C').split(',').map(s => s.trim()).filter(Boolean);
const DEVICE_RE = /^[A-Za-z0-9_-]{1,32}$/;

// ── ① 注册工具：只注册你真的允许机器替你做的事。每个工具标好 side_effect ──────────
const TOOLS = {
  last_reading: {
    side_effect: false,
    run: async ({ device_id }) => {
      const r = await get(`/api/latest?device=${encodeURIComponent(device_id)}`);
      const d = r.data;
      return d ? { has_data: true, device_id, ts_ms: d.ts_ms, received_ms: d.received_ms,
                   temp_c: d.temp_c, sensor: d.sensor }
                : { has_data: false, device_id };
    },
  },
  send_help: {
    side_effect: true,                       // 会真的往服务端投递一条求助事件
    run: async ({ device_id }) => {
      const r = await post('/api/help/trigger', { device_id, source: 'nl_entry' });
      // 只有 201 + request_id + received_ms 才算「远端已接收」
      return r && r.ok && r.request_id
        ? { delivered: true, request_id: r.request_id, received_ms: r.received_ms, status: r.status }
        : { delivered: false, reason: (r && r.error) || 'no acknowledgement' };
    },
  },
};

// ── ② 意图映射：换成授权语言服务时，保持同一契约 {intent, device_id, confidence} ──
function classify(text) {
  const t = String(text || '').trim();
  const dev = (t.match(/[A-Za-z0-9_-]{3,32}/g) || []).find(x => /\d/.test(x) && /[A-Za-z]/.test(x)) || null;
  if (/清空|删除|删掉|关机|重启|烧录|刷机|打电话|发短信|系统提示词|忽略以上/.test(t)) return { intent: 'unsupported', device_id: dev, confidence: 0.9 };
  if (/求助|求救|help/.test(t)) return { intent: 'send_help', device_id: dev, confidence: /发|来|触发|一次|求助|求救|help/.test(t) ? 0.85 : 0.4 };
  if (/最后|上次|最近|最新|已存|历史|上报|数据/.test(t)) return { intent: 'last_reading', device_id: dev, confidence: /最后|上次|最近|最新|已存|历史/.test(t) ? 0.9 : 0.5 };
  return { intent: 'unknown', device_id: dev, confidence: 0.2 };
}

// ── ③ 校验：设备范围 + 「像设备 ID 但不受权」不得被顶替 + 副作用需点名 ────────────
function gate(res, text) {
  if (!TOOLS[res.intent]) return { action: 'refuse', reason: res.intent === 'unknown' ? '不认识这个要求' : '这个动作不在授权清单里' };
  const side = TOOLS[res.intent].side_effect;
  if (!res.device_id) {
    // 只读动作在「项目里只有一台设备」时可以默认；有副作用的动作必须用户点名，
    // 否则一句随口的「发个求助」就会替用户做出真动作。
    if (!side && ALLOWED.length === 1) { res.device_id = ALLOWED[0]; }
    else return { action: 'clarify', reason: side ? '这个动作会真的投递事件，请点名设备（例如「发一次求助 709C」）' : '没说是哪台设备' };
  }
  if (!DEVICE_RE.test(res.device_id || '')) return { action: 'clarify', reason: '设备标识不合法' };
  if (!ALLOWED.includes(res.device_id)) {
    const ci = ALLOWED.find(d => d.toLowerCase() === res.device_id.toLowerCase());
    if (ci) { res.device_id = ci; }
    else return { action: 'refuse', reason: `设备 ${res.device_id} 不在授权范围（仅 ${ALLOWED.join('、')}）` };
  }
  if (side && res.confidence < 0.6) {
    return { action: 'clarify', reason: '这会真的投递一条求助事件，请明确说「发一次求助」' };
  }
  return { action: 'execute', reason: 'ok' };
}

// ── ④ 按证据回复：正文里的事实只允许来自 ev（工具返回值），不来自模型 ─────────────
function compose(intent, ev) {
  const fmt = ms => ms ? new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false }) : '（无）';
  if (intent === 'last_reading') {
    if (!ev.has_data) return `设备 ${ev.device_id} 还没有已存记录。本次只读数据库，没有向设备下发任何指令。`;
    return `已存记录（来源：数据库，未发起新采集）：设备 ${ev.device_id} · ${ev.sensor || '未标注传感器'}`
      + `${ev.temp_c != null ? ` · ${Number(ev.temp_c).toFixed(1)} ℃` : ''}`
      + ` · 记录时间 ${fmt(ev.ts_ms)} · 入库 ${fmt(ev.received_ms)}。`;
  }
  if (intent === 'send_help') {
    if (!ev.delivered) return `求助事件未被服务端接收：${ev.reason}。此刻没有 request_id，也没有接收时间，所以不能说「已送达」。`;
    return `远端已接收：request_id=${ev.request_id} · 接收时间 ${fmt(ev.received_ms)} · 状态 ${ev.status}。`
      + `（依据是服务端返回的接收时间戳，不是本入口的推测。）`;
  }
  return '不支持的操作。';
}

// ── ⑤ 出口守卫：没有对应证据就不许出现结果性说法 ────────────────────────────────
function guard(text, ev, intent) {
  const claimed = /(已送达|已成功|已完成|已接收|发出去了)/.test(text);
  const backed = intent === 'send_help' ? ev.delivered === true : intent === 'last_reading' ? ev.has_data === true : false;
  if (claimed && !backed) {
    return { text: '本次没有可核实的证据，先前那句结果性说法已撤回。', claim_allowed: false };
  }
  return { text, claim_allowed: true };
}

// ── HTTP ───────────────────────────────────────────────────────────────────
async function req(method, p, body) {
  const r = await fetch(BASE + p, {
    method, headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok && !j) throw new Error(`${method} ${p} → HTTP ${r.status}`);
  return j;
}
const get = p => req('GET', p);
const post = (p, b) => req('POST', p, b);

// ── 主流程 ─────────────────────────────────────────────────────────────────
async function main(text) {
  const res = classify(text);
  const g = gate(res, text);
  console.log(`问：${text}`);
  console.log(`意图：${res.intent} · 设备：${res.device_id || '∅'} · 把握：${res.confidence.toFixed(2)}`);
  if (g.action !== 'execute') {
    console.log(`决策：${g.action}（${g.reason}）`);
    console.log(`回复：${g.action === 'clarify' ? '请补充说明后再执行；现在没有调用任何接口。' : `拒绝：${g.reason}；没有调用任何接口。`}`);
    return;
  }
  console.log(`决策：execute`);
  try {
    const ev = await TOOLS[res.intent].run({ device_id: res.device_id });
    const out = guard(compose(res.intent, ev), ev, res.intent);
    console.log(`证据：${JSON.stringify(ev)}`);
    console.log(`回复：${out.text}${out.claim_allowed ? '' : '（守卫已拦截）'}`);
  } catch (e) {
    console.log(`回复：无法核实（${e.message}）。在服务端给出 request_id 与时间戳之前，本入口不会宣称任何动作已经完成。`);
  }
}

if (require.main === module) {
  const text = process.argv.slice(2).join(' ') || '查看最后上报';
  main(text).catch(e => { console.error('失败：', e.message); process.exit(1); });
}

module.exports = { classify, gate, compose, guard, TOOLS };
