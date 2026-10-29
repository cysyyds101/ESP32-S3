// remote-collect 验收测试：完成条件 / 超时 / 旧值不能冒充 / 重复 request
const path = require('path');
const fs = require('fs');
const http = require('http');

const PORT = +(process.env.TEST_PORT || 3101);
const BASE = `http://127.0.0.1:${PORT}`;

// 使用独立测试库：靠 server.js 的 WEEK2_DB 环境变量隔离，**绝不触碰真实库 data.sqlite**。
// 旧实现是把真实库 rename 成 data.sqlite.bak-test、跑完再 rename 回来：
// 进程被 Ctrl-C / 超时杀掉，或还原时文件被运行中的服务端占用（Windows 会失败），
// 真实数据就会被测试库顶替；而 .bak-test 是固定名，第二次跑测试会把真实库覆盖掉。
const serverDir = path.join(__dirname, '..');
const testData = path.join(serverDir, 'data.test.sqlite');
const testDataFiles = [testData, testData + '-journal', testData + '-wal', testData + '-shm'];
for (const f of testDataFiles) {
  try { fs.unlinkSync(f); } catch (_) {}
}

process.env.PORT = String(PORT);
process.env.WEEK2_DB = testData;
process.env.PULL_TIMEOUT_MS = '1500';
process.env.RESULT_TIMEOUT_MS = '2000';
process.env.CLOCK_SKEW_MS = '5000';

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
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}  ${detail || ''}`);
  }
}

async function main() {
  console.log('Week2 remote-collect tests @', BASE);

  // seed old reading BEFORE any collect
  const old = await req('POST', '/api/ingest', {
    device_id: 'TEST01', ts_ms: Date.now() - 60000, sensor: 'chip_temp',
    temp_c: 30.0, sample_ts_ms: Date.now() - 60000, sample_seq: 1, boot_id: 'bootA'
  });
  check('seed old reading', old.status === 200 && old.body.ok);

  const latest0 = await req('GET', '/api/latest?device=TEST01');
  check('refresh-stored returns old value', latest0.body.data && latest0.body.data.temp_c === 30);
  check('refresh mode=stored', latest0.body.mode === 'stored');

  // 1) completed path
  const col = await req('POST', '/api/collect', { device_id: 'TEST01', sensor: 'chip_temp' });
  check('collect creates request', col.body.ok && col.body.request_id && col.body.status === 'submitted');
  const rid = col.body.request_id;

  const pull = await req('GET', '/api/cmd/pull?device=TEST01');
  check('pull returns command', pull.body.ok && pull.body.command && pull.body.command.request_id === rid);
  check('pull marks dispatched', pull.body.command.action === 'collect_once');

  const ack = await req('POST', '/api/cmd/ack', { device_id: 'TEST01', request_id: rid });
  check('ack -> received', ack.body.ok && ack.body.status === 'received');

  const now = Date.now();
  const ing = await req('POST', '/api/ingest', {
    device_id: 'TEST01', ts_ms: now, sensor: 'chip_temp', temp_c: 42.5,
    request_id: rid, sample_ts_ms: now, sample_seq: 2, boot_id: 'bootA'
  });
  check('ingest with request_id completes', ing.body.ok && ing.body.request_completed === true);
  check('ingest returns request_id', ing.body.request_id === rid);

  const r1 = await req('GET', `/api/requests/${rid}`);
  check('request completed', r1.body.data && r1.body.data.status === 'completed');
  check('request has observation_id', r1.body.data && r1.body.data.observation_id);
  check('observation temp is new', r1.body.observation && r1.body.observation.temp_c === 42.5);
  check('observation carries request_id', r1.body.observation && r1.body.observation.request_id === rid);

  // 2) old value cannot complete a NEW request
  const col2 = await req('POST', '/api/collect', { device_id: 'TEST01' });
  const rid2 = col2.body.request_id;
  await req('GET', '/api/cmd/pull?device=TEST01');
  // replay OLD observation timestamp with new request_id (simulates page re-showing DB)
  const oldReplay = await req('POST', '/api/ingest', {
    device_id: 'TEST01', ts_ms: Date.now() - 60000, sensor: 'chip_temp', temp_c: 30.0,
    request_id: rid2, sample_ts_ms: Date.now() - 60000, sample_seq: 1, boot_id: 'bootA'
  });
  check('old sample_ts cannot complete', oldReplay.body.request_completed === false, JSON.stringify(oldReplay.body));
  const r2 = await req('GET', `/api/requests/${rid2}`);
  check('request2 not completed by old value', r2.body.data.status !== 'completed', r2.body.data.status);

  // complete rid2 properly
  const now2 = Date.now();
  const ing2 = await req('POST', '/api/ingest', {
    device_id: 'TEST01', ts_ms: now2, sensor: 'chip_temp', temp_c: 33.3,
    request_id: rid2, sample_ts_ms: now2, sample_seq: 3, boot_id: 'bootA'
  });
  check('new observation completes rid2', ing2.body.request_completed === true);
  const r2b = await req('GET', `/api/requests/${rid2}`);
  check('rid2 completed', r2b.body.data.status === 'completed');

  // 3) duplicate clicks → two distinct request_ids
  const a = await req('POST', '/api/collect', { device_id: 'TEST01' });
  const b = await req('POST', '/api/collect', { device_id: 'TEST01' });
  check('duplicate clicks get distinct ids', a.body.request_id !== b.body.request_id);
  // pull first, then second
  const p1 = await req('GET', '/api/cmd/pull?device=TEST01');
  check('first pending is earliest', p1.body.command.request_id === a.body.request_id);
  await req('POST', '/api/ingest', {
    device_id: 'TEST01', ts_ms: Date.now(), temp_c: 34,
    request_id: a.body.request_id, sample_ts_ms: Date.now(), sample_seq: 4
  });
  const p2 = await req('GET', '/api/cmd/pull?device=TEST01');
  check('second pull gets next request', p2.body.command && p2.body.command.request_id === b.body.request_id);

  // 3b) concurrent pull: only one dispatch wins
  const colC = await req('POST', '/api/collect', { device_id: 'TEST01' });
  const pulls = await Promise.all([
    req('GET', '/api/cmd/pull?device=TEST01'),
    req('GET', '/api/cmd/pull?device=TEST01'),
    req('GET', '/api/cmd/pull?device=TEST01')
  ]);
  const wins = pulls.filter(p => p.body.command && p.body.command.request_id === colC.body.request_id);
  const others = pulls.filter(p => p.body.command && p.body.command.request_id && p.body.command.request_id !== colC.body.request_id);
  // 此前可能还有未完成请求被 pull；针对 colC 最多 1 次 dispatched
  const colCPulls = pulls.filter(p => p.body.command && p.body.command.request_id === colC.body.request_id);
  check('concurrent pull only one wins for same request', colCPulls.length <= 1, 'wins=' + colCPulls.length);

  // 4) timeout when board offline (never pull)
  const colT = await req('POST', '/api/collect', { device_id: 'OFFLINE' });
  const ridT = colT.body.request_id;
  await sleep(1800); // > PULL_TIMEOUT_MS 1500
  // trigger sweep via another pull or wait interval; force by reading after manual sweep path
  // server sweeps every 500ms; also pull will expire submitted
  await req('GET', '/api/cmd/pull?device=OFFLINE');
  await sleep(200);
  const rT = await req('GET', `/api/requests/${ridT}`);
  check('offline request times out', rT.body.data.status === 'timeout', rT.body.data.status);
  check('timeout has no observation', !rT.body.data.observation_id);
  check('timeout is not failed', rT.body.data.status !== 'failed');

  // 5) device fail path
  const colF = await req('POST', '/api/collect', { device_id: 'TEST01' });
  await req('GET', '/api/cmd/pull?device=TEST01');
  const failR = await req('POST', '/api/cmd/result', {
    device_id: 'TEST01', request_id: colF.body.request_id, error: 'sensor read failed'
  });
  check('cmd/result marks failed', failR.body.ok && failR.body.status === 'failed');
  const rF = await req('GET', `/api/requests/${colF.body.request_id}`);
  check('failed request has error', rF.body.data.status === 'failed' && rF.body.data.error);

  // 6) pause flag
  const pause = await req('POST', '/api/pause', { device_id: 'TEST01', paused: true });
  check('pause set', pause.body.ok && pause.body.pause_periodic === true);
  const pullP = await req('GET', '/api/cmd/pull?device=TEST01');
  check('pull carries pause_periodic', pullP.body.pause_periodic === true);
  await req('POST', '/api/pause', { device_id: 'TEST01', paused: false });

  console.log('');
  console.log(`Result: ${passed} passed, ${failed} failed`);
  server.close();
  // 只清理测试库；真实库 data.sqlite 全程没被碰过。
  // 必须先关掉 sqlite 连接，否则 Windows 下文件被占用，unlink 会静默失败留下垃圾文件。
  try { db.close(); } catch (_) {}
  for (const f of testDataFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
  process.exit(failed ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  try { db.close(); } catch (_) {}
  for (const f of testDataFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
  try { server.close(); } catch (_) {}
  process.exit(1);
});
