// Week3 · 按键触发与物理反馈闭环验收测试
// 覆盖：触发/列表/active/id/poll/回应/取消/超时/终态守卫/参数校验
const path = require('path');
const fs = require('fs');
const http = require('http');

const PORT = +(process.env.TEST_PORT || 3102);
const BASE = `http://127.0.0.1:${PORT}`;

// 用短超时加速 sweep 校验
process.env.PORT = String(PORT);
process.env.HELP_EXPIRE_MS = '800';
process.env.PULL_TIMEOUT_MS = '8000';
process.env.RESULT_TIMEOUT_MS = '8000';

// 使用独立测试库：靠 server.js 的 WEEK2_DB 环境变量隔离，**绝不触碰真实库 data.sqlite**。
// 旧实现把真实库 rename 成 data.sqlite.bak-test、跑完再 rename 回来，
// 进程被杀或还原时文件被占用就会让测试库顶替真实库。
const serverDir = path.join(__dirname, '..');
const testData = path.join(serverDir, 'data.test-button.sqlite');
const testDataFiles = [testData, testData + '-journal', testData + '-wal', testData + '-shm'];
for (const f of testDataFiles) {
  try { fs.unlinkSync(f); } catch (_) {}
}
process.env.WEEK2_DB = testData;

const { app, db } = require('../server.js');
const server = app.listen(PORT);

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + urlPath, {
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, res => {
      let out = '';
      res.on('data', d => out += d);
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(out); } catch (_) { j = { raw: out }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail || ''}`); }
}

async function cleanup() {
  try { server.close(); } catch (_) {}
  // 只清理测试库；真实库 data.sqlite 全程没被碰过。
  // 先关 sqlite 连接，否则 Windows 下文件被占用，unlink 会静默失败留下垃圾文件。
  try { db.close(); } catch (_) {}
  for (const f of testDataFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

async function main() {
  console.log('Week3 button-feedback-loop tests @', BASE);

  // ── 1) 触发入库 + 唯一 request_id ──────────────────────
  const t1 = await req('POST', '/api/help/trigger', { device_id: 'TESTW3', source: 'button' });
  check('trigger 201', t1.status === 201);
  check('trigger 返回 request_id', typeof t1.body.request_id === 'string' && t1.body.request_id.startsWith('help_'));
  check('trigger state=remote_received', t1.body.status === 'remote_received');
  check('trigger received_ms', typeof t1.body.received_ms === 'number' && t1.body.received_ms > 0);
  const rid = t1.body.request_id;

  const t2 = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  check('多次触发 request_id 唯一', t2.body.request_id && t2.body.request_id !== rid);
  const rid2 = t2.body.request_id;

  // ── 2) 触发参数校验 ────────────────────────────────
  const badDev = await req('POST', '/api/help/trigger', {});
  check('trigger 缺 device_id -> 400', badDev.status === 400);
  const badSrc = await req('POST', '/api/help/trigger', { device_id: 'TESTW3', source: 'bad source!' });
  check('trigger 非法 source -> 400', badSrc.status === 400);

  // ── 3) list / active 过滤 ─────────────────────────────
  const list = await req('GET', '/api/help/list?device=TESTW3');
  check('list 含两条远端接收', list.body.ok && Array.isArray(list.body.data) && list.body.data.length === 2);
  const active = await req('GET', '/api/help/active?device=TESTW3');
  check('active 仅 remote_received', active.body.ok && active.body.data.every(x => x.status === 'remote_received'));

  const listBadStatus = await req('GET', '/api/help/list?device=TESTW3&status=bogus');
  check('list status 非法 -> 400', listBadStatus.status === 400);

  // ── 4) id + poll 语义 ───────────────────────────────
  const idR = await req('GET', '/api/help/' + rid);
  check('GET /api/help/:id 命中', idR.body.ok && idR.body.data.request_id === rid);
  const missing = await req('GET', '/api/help/not-exist');
  check('GET /api/help/:id 缺失 -> 404', missing.status === 404);

  const pollBefore = await req('GET', `/api/help/${rid}/poll?since_ms=0`);
  check('poll since_ms=0 命中 unchanged', pollBefore.body.ok && pollBefore.body.changed === false);

  // ── 5) respond 校验 + 并发门闩 ──────────────────────
  const badKind = await req('POST', '/api/help/respond', { request_id: rid, kind: 'shout' });
  check('respond 非法 kind -> 400', badKind.status === 400);
  const badRid = await req('POST', '/api/help/respond', { kind: 'ack' });
  check('respond 缺 request_id -> 400', badRid.status === 400);

  // 并发 respond：两次同时，只让一次通过
  const [rA, rB] = await Promise.all([
    req('POST', '/api/help/respond', { request_id: rid, kind: 'ack', respond_by: 'viewerA' }),
    req('POST', '/api/help/respond', { request_id: rid, kind: 'calling', respond_by: 'viewerB' })
  ]);
  const changed = [rA, rB].filter(x => x.body.changed === 1).length;
  const final = [rA, rB].filter(x => x.body.status === 'already_final').length;
  check('respond 并发门闩：恰一次 changed', changed === 1, `changed=${changed} final=${final}`);
  check('respond 并发门闩：另一次 already_final', final === 1);

  // 终态重复 respond
  const afterFinal = await req('POST', '/api/help/respond', { request_id: rid, kind: 'message', text: 'hi' });
  check('终态 respond -> already_final', afterFinal.body.status === 'already_final');

  // 检查数据
  const after = await req('GET', '/api/help/' + rid);
  check('respond 写入证据', after.body.data.status === 'viewer_responded'
    && after.body.data.response_kind === 'ack'
    && typeof after.body.data.responded_ms === 'number');

  // 消息回应
  const msgReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const ridMsg = msgReq.body.request_id;
  const msgR = await req('POST', '/api/help/respond', {
    request_id: ridMsg, kind: 'message', text: '收到，5 分钟后到', respond_by: 'instructor'
  });
  check('respond message 含文本', msgR.body.changed === 1);
  const msgRow = await req('GET', '/api/help/' + ridMsg);
  check('响应文本保留', msgRow.body.data.response_text === '收到，5 分钟后到');

  // ── 6) cancel 校验 + 双方 ─────────────────────────
  const cancelReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const ridCancel = cancelReq.body.request_id;
  const badBy = await req('POST', '/api/help/cancel', { request_id: ridCancel, cancelled_by: 'stranger' });
  check('cancel 非法 cancelled_by -> 400', badBy.status === 400);
  const noRid = await req('POST', '/api/help/cancel', { cancelled_by: 'wearer' });
  check('cancel 缺 request_id -> 400', noRid.status === 400);

  const cW = await req('POST', '/api/help/cancel', { request_id: ridCancel, cancelled_by: 'wearer' });
  check('佩戴者取消成功', cW.body.changed === 1 && cW.body.status === 'cancelled');

  // 重复取消 -> already_final
  const cW2 = await req('POST', '/api/help/cancel', { request_id: ridCancel, cancelled_by: 'viewer' });
  check('终态再取消 -> already_final', cW2.body.status === 'already_final');

  const cancelRow = await req('GET', '/api/help/' + ridCancel);
  check('cancel 写入 cancelled_by=wearer', cancelRow.body.data.cancelled_by === 'wearer'
    && typeof cancelRow.body.data.cancelled_ms === 'number');

  // ── 7) 查看者取消 ────────────────────────────────
  const cReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const cRid = cReq.body.request_id;
  const cv = await req('POST', '/api/help/cancel', { request_id: cRid, cancelled_by: 'viewer' });
  check('查看者取消', cv.body.changed === 1);

  // ── 8) 手动 expire ───────────────────────────────
  const eReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const eRid = eReq.body.request_id;
  const eR = await req('POST', '/api/help/expire', { request_id: eRid });
  check('手动 expire', eR.body.changed === 1 && eR.body.status === 'expired');
  const eAfter = await req('POST', '/api/help/expire', { request_id: eRid });
  check('终态 expire -> already_final', eAfter.body.status === 'already_final');

  // ── 9) 超时自动扫描 ─────────────────────────────
  const swReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const swRid = swReq.body.request_id;
  check('sweep 起点 = remote_received', swReq.body.status === 'remote_received');
  await sleep(2200); // 超过 HELP_EXPIRE_MS=800，sweep 1s 一轮
  const sw = await req('GET', '/api/help/' + swRid);
  check('sweep 自动置 expired', sw.body.data.status === 'expired' && sw.body.data.expired_ms > 0);
  check('sweep 后 active 不含', !(await req('GET', '/api/help/active?device=TESTW3')).body.data.find(x => x.request_id === swRid));

  // ── 10) list 按 status 过滤 ───────────────────────
  const listAll = await req('GET', '/api/help/list?device=TESTW3');
  const listCancelled = await req('GET', '/api/help/list?device=TESTW3&status=cancelled');
  const listResp = await req('GET', '/api/help/list?device=TESTW3&status=viewer_responded');
  check('list 全量 > status 子集', listAll.body.data.length > listCancelled.body.data.length
    || listAll.body.data.length > listResp.body.data.length);
  check('list cancelled 全集', listCancelled.body.data.every(x => x.status === 'cancelled'));
  check('list responded 全集', listResp.body.data.every(x => x.status === 'viewer_responded'));

  // ── 11) poll 变化语义 ──────────────────────────
  const pReq = await req('POST', '/api/help/trigger', { device_id: 'TESTW3' });
  const pRid = pReq.body.request_id;
  const sinceZero = await req('GET', `/api/help/${pRid}/poll?since_ms=0`);
  check('初始 poll changed=false', sinceZero.body.ok && sinceZero.body.changed === false);
  await sleep(30);
  await req('POST', '/api/help/respond', { request_id: pRid, kind: 'calling' });
  const afterResp = await req('GET', `/api/help/${pRid}/poll?since_ms=0`);
  check('回应后 poll changed=true', afterResp.body.changed === true);
  const afterAlready = await req('GET', `/api/help/${pRid}/poll?since_ms=${Date.now() + 10000}`);
  check('since_ms 大于等于任何证据 -> changed=false', afterAlready.body.changed === false);

  // ── 12) health 暴露 help_expire_ms ────────────────
  const h = await req('GET', '/api/health');
  check('health 含 help_expire_ms', h.body.ok && h.body.help_expire_ms === 800);

  console.log('');
  console.log(`Result: ${passed} passed, ${failed} failed`);
  await cleanup();
  process.exit(failed ? 1 : 0);
}

main().catch(async e => {
  console.error(e);
  await cleanup();
  process.exit(1);
});
