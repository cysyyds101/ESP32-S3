// 门户代理层验收测试
// ---------------------------------------------------------------------------
// 门户不写业务逻辑，所以它的全部风险都在「转发」这一件事上：
//   JSON / 二进制 / MJPEG 流 / 自定义头 / query / DELETE body 必须原样过去；
//   后端没起时必须给 502 结构化错误，绝不能返回空数据让页面误判成「设备没上报」。
// 被测对象：portal/server.js（零依赖）。week2 与 week4 用真实服务（独立沙箱库），
// week5 用真实服务但不配语音密钥（文字入口仍应走通第 4 周），
// week1 用一个协议等价桩（含 JPEG 与 MJPEG 两种非 JSON 响应）。
// ---------------------------------------------------------------------------
const http = require('http');
const path = require('path');
const fs = require('fs');

const W1_PORT = 3901, W2_PORT = 3902, W4_PORT = 3903, PORTAL_PORT = 3904, W5_PORT = 3905;
const DEAD_PORT = 3909;
const BASE = `http://127.0.0.1:${PORTAL_PORT}`;
const LOC_TOKEN = 'portal-test-token';
const SECRET = 'sk-PORTAL-SECRET-never-in-response';

const vpsDir = path.join(__dirname, '..', '..', 'week2', 'server');
const w4Dir = path.join(__dirname, '..', '..', 'week4', 'server');
const w5Dir = path.join(__dirname, '..', '..', 'week5', 'server');
const sandboxDb = path.join(vpsDir, 'data.test-portal.sqlite');
const w4Store = path.join(w4Dir, 'data', 'test-portal-state.json');
for (const f of [sandboxDb, sandboxDb + '-wal', sandboxDb + '-shm', w4Store, w4Store + '.bak']) {
  try { fs.unlinkSync(f); } catch (_) {}
}

process.env.PORTAL_PORT = String(PORTAL_PORT);
process.env.W1_BASE = `http://127.0.0.1:${W1_PORT}`;
process.env.W2_BASE = `http://127.0.0.1:${W2_PORT}`;
process.env.W4_BASE = `http://127.0.0.1:${W4_PORT}`;
process.env.W5_BASE = `http://127.0.0.1:${W5_PORT}`;

// —— 后端环境必须在 require 之前设好（两边都在载入时快照 env）
process.env.PORT = String(W2_PORT);
process.env.WEEK2_DB = sandboxDb;
process.env.PULL_TIMEOUT_MS = '1200';
process.env.RESULT_TIMEOUT_MS = '4000';
process.env.ASSISTANT_PORT = String(W4_PORT);
process.env.TOOL_BASE_URL = `http://127.0.0.1:${W2_PORT}`;   // 助手仍指向真实 week2
process.env.ALLOWED_DEVICES = '709C';
process.env.COLLECT_WAIT_MS = '2000';
process.env.COLLECT_POLL_MS = '150';
process.env.ASSISTANT_STORE = w4Store;
process.env.LOCATION_WRITE_TOKEN = LOC_TOKEN;
process.env.LLM_MODE = 'rule';
process.env.LLM_API_KEY = SECRET;

const { app: vpsApp, db } = require(path.join(vpsDir, 'server.js'));
const w4 = require(path.join(w4Dir, 'server.js'));
const w5 = require(path.join(w5Dir, 'server.js'));
const portal = require('../server.js');

// week5 用真实服务，但不配语音密钥：文字入口照样走第 4 周，语音入口明确报未配置
const w5App = w5.createApp({ config: { week4: `http://127.0.0.1:${W4_PORT}`, key: '', testMode: true } });

// --------------------------------------------------------- week1 协议等价桩 ----
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('e0'.repeat(300), 'hex'), Buffer.from([0xff, 0xd9])]);
const OLD_TS = Date.now() - 3 * 86400 * 1000;
const stubW1 = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, serial_port: 'COM4', readings: 7 })); }
  if (u.pathname === '/api/latest') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, data: { device_id: '709C', ts_ms: OLD_TS, ax: -0.85, ay: 0.02, az: -0.51, temp_c: 44.1, sensor: 'qma7981' } })); }
  if (u.pathname === '/api/frame/709C') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(JPEG); }
  if (u.pathname === '/api/mjpeg/709C') {
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame', 'cache-control': 'no-store' });
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG.length}\r\n\r\n`);
    res.write(JPEG); res.write('\r\n');
    return;                        // 保持打开：测试应在 1 个 part 到达时就判定「未被缓冲」
  }
  if (u.pathname === '/api/echo') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, method: req.method, query: Object.fromEntries(u.searchParams),
        content_type: req.headers['content-type'] || null,
        location_token: req.headers['x-location-token'] || null,
        body: raw || null,
      }));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'stub_not_found' }));
});

const servers = [
  stubW1.listen(W1_PORT),
  vpsApp.listen(W2_PORT),
  w4.server.listen(W4_PORT),
  w5App.listen(W5_PORT),
  portal.server.listen(PORTAL_PORT),
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0, failed = 0; const fails = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; fails.push(name); console.log(`  FAIL  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`); }
}
async function get(p, opts) {
  const r = await fetch(BASE + p, opts);
  return { status: r.status, headers: Object.fromEntries(r.headers), text: await r.text() };
}
async function getJSON(p, opts) { const r = await get(p, opts); let j = null; try { j = JSON.parse(r.text); } catch (_) {} return { status: r.status, headers: r.headers, json: j, text: r.text }; }
function rawReq(method, p, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(BASE + p, { method, headers: headers || {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

async function main() {
  console.log(`门户代理测试 · portal=${BASE}`);
  console.log(`  w1(stub)=${W1_PORT} · w2(week2 真实)=${W2_PORT} · w4(week4 真实)=${W4_PORT} · w5(week5 真实)=${W5_PORT}\n`);

  // 给 week2 沙箱包一条旧记录，后面 week4 与跨周口径都要用它
  const seed = await getJSON('/w2/api/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_id: '709C', ts_ms: OLD_TS, temp_c: 44.1, sensor: 'chip_temp' }) });
  check('经代理写入 week2 旧记录', seed.json && seed.json.ok, seed.json);

  console.log('— 静态与自身端点');
  const home = await get('/');
  check('门户首页可达且是 HTML', home.status === 200 && /text\/html/.test(home.headers['content-type'] || '') && home.text.includes('课程控制台'));
  const cfg = await getJSON('/api/portal/config');
  check('config 报告四个上游前缀', cfg.json.ok && cfg.json.upstreams.w1 && cfg.json.upstreams.w2 && cfg.json.upstreams.w4 && cfg.json.upstreams.w5);
  const st = await getJSON('/api/portal/status');
  check('status 四后端全在线', st.json.all_up === true && st.json.down.length === 0, st.json.down);
  check('status 汇总了 week4 口径（只报密钥存在性）', st.json.upstreams.w4.api_key_present === true && /request_id/.test(st.json.upstreams.w4.vps_rule), st.json.upstreams.w4);
  check('status 汇总了 week5 口径（只报配没配，不带密钥）', st.json.upstreams.w5.speech_configured === false && st.json.upstreams.w5.test_mode === true, st.json.upstreams.w5);
  check('status 不泄露密钥字符串', !st.text.includes(SECRET));
  const nf = await getJSON('/w9/api/whatever');
  check('未知前缀 → 404 且列出合法前缀', nf.status === 404 && nf.json.error === 'unknown_prefix' && nf.json.allowed.includes('/w1') && nf.json.allowed.includes('/w5'), nf.json);
  const nf3 = await getJSON('/w3/api/help/list');
  check('误写 /w3 时提示走 /w2/api/help/*', nf3.json.hint && /\/w2\/api\/help/.test(nf3.json.hint));

  console.log('\n— JSON / query / 方法 / 自定义头透传');
  const latest = await getJSON('/w1/api/latest?device=709C');
  check('week1 JSON 原样透传（含 ts_ms 数值）', latest.json.data.ts_ms === OLD_TS && latest.json.data.ax === -0.85);
  const echo = await getJSON('/w1/api/echo?a=1&b=%E4%B8%AD%E6%96%87', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: '世界' }) });
  check('query 与中文参数不被破坏', echo.json.query && echo.json.query.a === '1' && echo.json.query.b === '中文', echo.json.query);
  check('POST body 与 content-type 原样送达', echo.json.method === 'POST' && echo.json.content_type === 'application/json' && JSON.parse(echo.json.body).hello === '世界');
  const del = await getJSON('/w1/api/echo?x=7', { method: 'DELETE', headers: { 'x-location-token': 'abc123' } });
  check('DELETE 方法 + 自定义头透传', del.json.method === 'DELETE' && del.json.location_token === 'abc123');

  console.log('\n— 二进制与流式响应');
  const jpg = await rawReq('GET', '/w1/api/frame/709C');
  check('JPEG 字节完全一致（不被 JSON 化/截断）', jpg.status === 200 && /^image\/jpeg/.test(jpg.headers['content-type']) && Buffer.compare(jpg.body, JPEG) === 0, jpg.body.length);
  const streamStart = Date.now();
  const streamed = await new Promise(resolve => {
    const r = http.request(BASE + '/w1/api/mjpeg/709C', res => {
      let got = '';
      res.setEncoding('utf8');
      res.on('data', c => { got += c; if (got.includes('--frame') && got.indexOf('\r\n\r\n', got.indexOf('--frame')) > 0) { r.destroy(); resolve({ headers: res.headers, got, ms: Date.now() - streamStart }); } });
      setTimeout(() => { r.destroy(); resolve({ headers: res.headers, got, ms: Date.now() - streamStart }); }, 2500);
    });
    r.on('error', () => { });
    r.end();
  });
  check('MJPEG 首帧边到边转发（未整体缓冲）', /multipart\/x-mixed-replace/.test(streamed.headers['content-type'] || '') && streamed.got.includes('Content-Type: image/jpeg') && streamed.ms < 2000, { ms: streamed.ms, len: streamed.got.length });

  console.log('\n— 真实 week2 / week4 走代理');
  const before = (await getJSON('/w2/api/requests?device=709C')).json.data.length;
  const col = await getJSON('/w2/api/collect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_id: '709C', action: 'collect_once' }) });
  check('week2 采集请求经代理创建成功', col.json.ok === true && !!col.json.request_id, col.json);
  await sleep(2200);
  const one = await getJSON(`/w2/api/requests/${col.json.request_id}`);
  check('week2 请求状态经代理可读回', one.json.data.request_id === col.json.request_id && ['timeout', 'completed'].includes(one.json.data.status), one.json.data.status);
  check('设备缺席 → 判非 completed（代理没把错误吞成 200 空值）', one.json.data.status === 'timeout' && !one.json.observation);
  const after = (await getJSON('/w2/api/requests?device=709C')).json.data.length;
  check('只读路径与写入路径的计数差可核对', after === before + 1, { before, after });

  const chat = await getJSON('/w4/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '查看上次数据' }) });
  check('week4 助手经代理应答完整 trace', chat.json.ok && chat.json.trace.answer.kind === 'stored' && chat.json.trace.answer.evidence_summary.ts_ms === OLD_TS, chat.json.trace && chat.json.trace.answer);
  check('经代理的助手回复仍守「不称成功」', !/(已采集成功|采集成功|采集完成)/.test(chat.json.trace.answer_text));
  const inj = await getJSON('/w4/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '88AB 上次的数据' }) });
  check('越界设备经代理仍被拒（转发没有改变语义）', inj.json.trace.decision.reason === 'device_out_of_scope' && !!inj.json.trace.tool_call.rejected_before_call);

  const w4locWrite = await getJSON('/w4/api/assistant/locations/709C', { method: 'POST', headers: { 'content-type': 'application/json', 'x-location-token': LOC_TOKEN }, body: JSON.stringify({ lat: 22.5, lng: 114.0, ts_ms: Date.now() - 90 * 60000 }) });
  check('带令牌的写入经代理成功（自定义头到得了 week4）', w4locWrite.status === 201 && w4locWrite.json.ok, w4locWrite.json);
  const staleQ = await getJSON('/w4/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '709C 现在在哪儿' }) });
  check('过期位置经代理仍答证据不足且无坐标', staleQ.json.trace.answer.status === 'stale_location' && !/-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,4}\.\d{3,}/.test(staleQ.json.trace.answer_text));
  const badTok = await getJSON('/w4/api/assistant/locations/709C', { method: 'POST', headers: { 'content-type': 'application/json', 'x-location-token': 'wrong' }, body: JSON.stringify({ lat: 1, lng: 1 }) });
  check('错误令牌仍被 week4 拒（401）', badTok.status === 401);
  const cleared = await getJSON('/w4/api/assistant/locations/709C', { method: 'DELETE', headers: { 'x-location-token': LOC_TOKEN } });
  check('DELETE 经代理生效（cleared=true）', cleared.json.ok && cleared.json.cleared === true, cleared.json);

  console.log('\n— 真实 week5 走代理（文字入口）');
  const w5cfg = await getJSON('/w5/api/config');
  check('week5 配置经代理可读且不带密钥', w5cfg.status === 200 && w5cfg.json.speech_configured === false && !/Bearer|sk-/.test(w5cfg.text), w5cfg.json);
  const w5job = await getJSON('/w5/api/text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '查看上次数据' }) });
  check('week5 文字任务经代理创建（202）', w5job.status === 202 && !!w5job.json.id, w5job.json);
  let w5final = null;
  for (let i = 0; i < 40 && !w5final; i++) {
    await sleep(200);
    const j = await getJSON(`/w5/api/jobs/${w5job.json.id}`);
    if (['text_only', 'ready', 'failed', 'cancelled'].includes(j.json.state)) w5final = j.json;
  }
  check('没配语音密钥时文字任务仍走完第 4 周并标为仅文字', !!w5final && w5final.state === 'text_only' && !!w5final.trace, w5final && w5final.state);
  check('文字入口与直连助手调用同一个工具', !!w5final && !!w5final.trace.tool_call && w5final.trace.tool_call.tool === chat.json.trace.tool_call.tool, w5final && w5final.trace.tool_call);

  console.log('\n— 路径安全与后端缺席');
  const trav = await rawReq('GET', '/../server.js');
  const trav2 = await rawReq('GET', '/%2e%2e/server.js');
  check('路径穿越拿不到门户源码', trav.status !== 200 || !trav.body.includes('const http = require') , trav.status);
  check('编码穿越同样被挡', trav2.status !== 200 || !trav2.body.includes('const http = require'), trav2.status);

  const child = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { PORTAL_PORT: String(PORTAL_PORT + 10), W1_BASE: `http://127.0.0.1:${DEAD_PORT}` }),
    stdio: 'ignore',
  });
  await sleep(900);
  const dead = await new Promise(resolve => {
    http.get(`http://127.0.0.1:${PORTAL_PORT + 10}/w1/api/latest?device=709C`, r => {
      let raw = ''; r.on('data', c => raw += c); r.on('end', () => resolve({ status: r.statusCode, json: JSON.parse(raw) }));
    }).on('error', e => resolve({ status: 0, json: { error: e.message } }));
  });
  check('后端没起 → 502 结构化错误（不是空数据冒充「设备没上报」）', dead.status === 502 && dead.json.ok === false && dead.json.error === 'upstream_unreachable' && dead.json.upstream === 'w1', dead);
  check('502 里带可执行的启动命令', /node server\.js/.test(dead.json.hint || ''), dead.json.hint);
  const deadStatus = await new Promise(resolve => {
    http.get(`http://127.0.0.1:${PORTAL_PORT + 10}/api/portal/status`, r => { let s = ''; r.on('data', c => s += c); r.on('end', () => resolve(JSON.parse(s))); });
  });
  check('探活把缺席后端标出来并附启动命令', deadStatus.all_up === false && deadStatus.down.includes('w1') && /week1_iot/.test(deadStatus.upstreams.w1.start_cmd));
  child.kill();

  console.log('\n— 门户不吞上游真实错误码');
  const upstream404 = await getJSON('/w1/api/nope');
  check('上游 404 原样回传（不包装成 200）', upstream404.status === 404 && upstream404.json.error === 'stub_not_found', upstream404.status);

  console.log('\n' + '='.repeat(62));
  console.log(`  ${passed} passed · ${failed} failed`);
  if (failed) console.log('  失败项：' + fails.join(' | '));
  console.log('='.repeat(62));
}

async function cleanup() {
  for (const s of servers) { try { s.close(); } catch (_) {} }
  try { db.close(); } catch (_) {}
  for (const f of [sandboxDb, sandboxDb + '-wal', sandboxDb + '-shm', w4Store, w4Store + '.bak']) { try { fs.unlinkSync(f); } catch (_) {} }
}

main().then(async () => { await cleanup(); process.exit(failed ? 1 : 0); })
  .catch(async e => { console.error('异常终止：', e); await cleanup(); process.exit(1); });
