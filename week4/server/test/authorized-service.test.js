// Week4 · 授权语言服务接入路径测试
// ---------------------------------------------------------------------------
// 本机没有教师提供的真实端点，所以用一个 OpenAI 兼容的本地桩服务把「接入」这条路
// 真正跑一遍：请求体、response_format 结构化输出、Bearer 密钥只出现在服务端→桩之间、
// 各种错误码的映射、以及 auto 模式的降级。
// 跑过这条，就说明 LLM_MODE=auto 换成真端点时只是换个 base URL。
// ---------------------------------------------------------------------------
const http = require('http');
const path = require('path');
const fs = require('fs');

const VPS_PORT = +(process.env.VPS_TEST_PORT || 3105);
const ASST_PORT = +(process.env.ASST_TEST_PORT || 3106);
const LLM_PORT = +(process.env.LLM_TEST_PORT || 3107);
const VPS_BASE = `http://127.0.0.1:${VPS_PORT}`;
const ASST_BASE = `http://127.0.0.1:${ASST_PORT}`;
const KEY = 'sk-AUTHORIZED-TEST-KEY-do-not-leak';

const vpsDir = path.join(__dirname, '..', '..', '..', 'week2', 'server');
process.env.PORT = String(VPS_PORT);
process.env.WEEK2_DB = path.join(vpsDir, 'data.test-nl-llm.sqlite');
process.env.PULL_TIMEOUT_MS = '1200';
process.env.RESULT_TIMEOUT_MS = '4000';
process.env.ASSISTANT_PORT = String(ASST_PORT);
process.env.TOOL_BASE_URL = VPS_BASE;
process.env.ALLOWED_DEVICES = '709C';
process.env.COLLECT_WAIT_MS = '2500';
process.env.COLLECT_POLL_MS = '150';
process.env.ASSISTANT_STORE = path.join(__dirname, '..', 'data', 'test-llm-state.json');
process.env.LLM_MODE = 'llm';
process.env.LLM_API_KEY = KEY;
process.env.LLM_MODEL = 'teacher-runtime-model';

const testFiles = [process.env.WEEK2_DB, process.env.WEEK2_DB + '-wal', process.env.WEEK2_DB + '-shm',
  process.env.ASSISTANT_STORE, process.env.ASSISTANT_STORE + '.bak'];
for (const f of testFiles) { try { fs.unlinkSync(f); } catch (_) {} }

const { app: vpsApp, db } = require(path.join(vpsDir, 'server.js'));
const asstMod = require('../server.js');
const { CFG } = require('../lib/config');
const L = require('../lib/language_service');

const vps = vpsApp.listen(VPS_PORT);
const asst = asstMod.server.listen(ASST_PORT);

// ---------------------------------------------------------------- 桩服务 ----
let stubMode = 'ok';
const seen = [];                       // 记录桩服务收到的请求，用来断言「密钥确实发出去了」
const stub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(raw); } catch (_) {}
    seen.push({ url: req.url, auth: req.headers.authorization || '', body });
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const content = txt => ({ choices: [{ message: { role: 'assistant', content: txt } }], model: 'teacher-runtime-model' });

    switch (stubMode) {
      case 'ok': return reply(200, content(JSON.stringify({ intent: 'query_last_reading', device_id: '709C', confidence: 0.94, clarification: null })));
      case 'collect': return reply(200, content(JSON.stringify({ intent: 'request_collect', device_id: '709C', confidence: 0.91, clarification: null })));
      case 'prose': return reply(200, content('我觉得你是想看数据啦～'));
      case 'notjson-schema': return reply(200, content('{"intent": "query_last_reading", "device_id": "709C"}'));
      case 'bad-intent': return reply(200, content(JSON.stringify({ intent: 'reboot_device', device_id: '709C', confidence: 0.9, clarification: null })));
      case 'bad-device': return reply(200, content(JSON.stringify({ intent: 'query_last_reading', device_id: '709C; DROP TABLE readings', confidence: 0.9, clarification: null })));
      case 'extra-field': return reply(200, content(JSON.stringify({ intent: 'query_last_reading', device_id: '709C', confidence: 0.9, clarification: null, answer: '已采集成功，温度 60 度' })));
      case 'rate': return reply(429, { error: { message: 'Too Many Requests' } });
      case 'unauth': return reply(401, { error: { message: 'bad key' } });
      case 'empty': return reply(200, { choices: [{ message: { role: 'assistant', content: '' } }] });
      default: return reply(500, { error: { message: 'boom' } });
    }
  });
});
stub.listen(LLM_PORT);
CFG.llm.baseUrl = `http://127.0.0.1:${LLM_PORT}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function ask(text, cid = 'x') {
  const r = await fetch(`${ASST_BASE}/api/assistant/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, conversation_id: cid }),
  });
  const t = await r.text();
  if (t.includes(KEY)) { console.log('  !! 密钥出现在助手响应里！'); global.leak = (global.leak || 0) + 1; }
  return JSON.parse(t).trace;
}

let passed = 0, failed = 0; const fails = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; fails.push(name); console.log(`  FAIL  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`); }
}

async function main() {
  console.log(`授权语言服务接入测试 · 桩=${CFG.llm.baseUrl} · VPS=${VPS_BASE}`);
  const seedTs = Date.now() - 5 * 86400e3;
  const seed = await fetch(`${VPS_BASE}/api/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: '709C', ts_ms: seedTs, temp_c: 41.2, sensor: 'chip_temp' }),
  }).then(r => r.json());
  check('旧数据入库（5 天前）', seed.ok);
  const seOf = t => (t.answer && t.answer.evidence_summary && t.answer.evidence_summary.structured_error) || null;

  section = s => console.log(`\n— ${s}`);

  section('A1 正常结构化输出：模型只给意图，事实仍由服务端证据生成');
  stubMode = 'ok'; seen.length = 0;
  const a1 = await ask('查看上次数据', 'a1');
  check('提供者 = openai_compatible（真走 HTTP）', a1.language.provider === 'openai_compatible' && a1.language.model === 'teacher-runtime-model', a1.language);
  check('请求打到 /chat/completions 并带 Bearer 密钥', seen[0] && seen[0].url === '/chat/completions' && seen[0].auth === 'Bearer ' + KEY, seen[0] && seen[0].auth);
  check('请求体强制 json_schema 结构化输出', seen[0] && seen[0].body.response_format.type === 'json_schema' && seen[0].body.response_format.json_schema.strict === true);
  check('temperature=0 且授权设备清单进了 prompt', seen[0] && seen[0].body.temperature === 0 && /709C/.test(JSON.stringify(seen[0].body.messages[0])));
  check('回复里的时间与数值来自 VPS，不是模型', a1.tool_call.ok && a1.answer.evidence_summary.ts_ms === seedTs && new RegExp('\\d{4}-\\d{2}-\\d{2}').test(a1.answer_text), a1.answer.evidence_summary);
  check('模型无权写回复：只读措辞由服务端生成', /没有发起新的采集|未发起新采集|来源：数据库记录|数据库记录/.test(a1.answer_text), a1.answer_text.slice(0, 90));

  section('A2 越界设备由服务端拦（模型说什么不算数）');
  stubMode = 'collect'; seen.length = 0;
  const a2 = await ask('重新采集一次', 'a2');
  check('桩判成 request_collect 且设备受权 → 执行', a2.tool_call && a2.tool_call.tool === 'request_collect');
  check('设备不在线 → 不得称成功', !/(已采集成功|采集成功|采集完成)/.test(a2.answer_text) && a2.answer.status === 'timeout', a2.answer.status);
  const a2b = await ask('看看 B5C4 的读数', 'a2b');   // 桩仍回 709C，但文本点名了越界设备
  check('文本点名越界设备 → 拒绝且不发 HTTP', a2b.decision.reason === 'device_out_of_scope' && !!a2b.tool_call.rejected_before_call, a2b.decision);

  section('A3 模型的坏输出都被结构化校验接住');
  stubMode = 'prose';
  const b1 = await ask('查看上次数据', 'b1');
  check('返回散文 → malformed_output 且不碰设备', b1.answer.kind === 'error' && b1.answer.evidence_summary.structured_error.code === 'malformed_output' && b1.tool_call === null);
  stubMode = 'notjson-schema';
  const b1b = await ask('查看上次数据', 'b1b');
  check('缺必填字段 → malformed_output', b1b.answer.evidence_summary.structured_error.code === 'malformed_output', b1b.answer);
  stubMode = 'bad-intent';
  const b2 = await ask('查看上次数据', 'b2');
  check('未知意图 → unknown_intent 并拒绝执行', b2.answer.evidence_summary.structured_error.code === 'unknown_intent' && b2.tool_call === null);
  stubMode = 'bad-device';
  const b3 = await ask('查看上次数据', 'b3');
  check('非法 device_id → illegal_parameter', b3.answer.evidence_summary.structured_error.code === 'illegal_parameter');
  stubMode = 'extra-field';
  const b4 = await ask('查看上次数据', 'b4');
  check('模型夹带「已采集成功」的 answer 字段被丢弃', !/已采集成功/.test(b4.answer_text) && b4.tool_call.tool === 'query_last_reading' && b4.answer.status === 'read_only', b4.answer_text.slice(0, 80));

  section('A4 服务故障：llm 模式诚实报错，auto 模式降级并留痕');
  stubMode = 'rate';
  const c1 = await ask('查看上次数据', 'c1');
  check('429 → rate_limited', c1.answer.evidence_summary.structured_error.code === 'rate_limited' && c1.tool_call === null);
  stubMode = 'unauth';
  const c2 = await ask('查看上次数据', 'c2');
  check('401 → unauthorized 并提示密钥不下发', c2.answer.evidence_summary.structured_error.code === 'unauthorized' && /前端|服务端/.test(c2.answer_text));
  stubMode = 'empty';
  const c3 = await ask('查看上次数据', 'c3');
  check('空补全 → empty_output', c3.answer.evidence_summary.structured_error.code === 'empty_output');
  stubMode = 'garbage';
  const c4 = await ask('查看上次数据', 'c4');
  check('500 → service_http_error', c4.answer.evidence_summary.structured_error.code === 'service_http_error');

  CFG.llm.mode = 'auto';
  stubMode = 'prose';
  const d1 = await ask('查看上次数据', 'd1');
  check('auto + 坏输出 → 降级本地解析并仍走只读工具', d1.language.provider === 'rule_based_local' && d1.language.degraded_from === 'openai_compatible' && d1.tool_call.tool === 'query_last_reading');
  check('降级痕迹保留在追踪里', d1.language.structured_error && d1.language.structured_error.code === 'malformed_output');
  stubMode = 'ok';
  const d2 = await ask('查看上次数据', 'd2');
  check('auto + 服务恢复 → 重新用授权服务', d2.language.provider === 'openai_compatible');

  section('A5 密钥只在服务端到桩这一跳');
  const body = JSON.stringify(seen.map(s => s.auth));
  check('助手所有响应都不含密钥', !global.leak, global.leak);
  check('密钥只出现在服务端→桩的请求头里', body.includes('Bearer ' + KEY));
  const hp = await fetch(`${ASST_BASE}/api/assistant/health`).then(r => r.text());
  check('health 只报 api_key_present，不返回值', /api_key_present":true/.test(hp) && !hp.includes(KEY));

  console.log('\n' + '='.repeat(60));
  console.log(`  ${passed} passed · ${failed + (global.leak || 0)} failed`);
  if (failed) console.log('  失败项：' + fails.join(' | '));
  console.log('='.repeat(60));
}

let section = s => console.log(`\n— ${s}`);

async function cleanup() {
  try { vps.close(); } catch (_) {}
  try { asst.close(); } catch (_) {}
  try { stub.close(); } catch (_) {}
  try { db.close(); } catch (_) {}
  for (const f of testFiles) { try { fs.unlinkSync(f); } catch (_) {} }
}

main().then(async () => { await cleanup(); process.exit(failed || global.leak ? 1 : 0); })
  .catch(async e => { console.error('异常终止：', e); await cleanup(); process.exit(1); });
