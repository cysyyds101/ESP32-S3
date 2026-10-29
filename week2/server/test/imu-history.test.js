// 三轴曲线数据源验收测试：GET /api/readings/history
//
// 关注四件事：
//   1) 只返回「含三轴」的读数 —— 片内温度那种无三轴的行不能进曲线（否则曲线上出现空点）
//   2) 按时间正序（旧→新）返回，前端可直接顺序画线
//   3) limit / device 过滤正确
//   4) 数值原样返回，不做任何加工 —— 曲线必须与板端上报一致
//
// 与其它测试一样用 WEEK2_DB 独立库，**绝不触碰真实库 data.sqlite**。
const path = require('path');
const fs = require('fs');
const http = require('http');

const PORT = +(process.env.TEST_PORT || 3103);
const BASE = `http://127.0.0.1:${PORT}`;

const serverDir = path.join(__dirname, '..');
const testData = path.join(serverDir, 'data.test-imu.sqlite');
const testDataFiles = [testData, testData + '-journal', testData + '-wal', testData + '-shm'];
for (const f of testDataFiles) {
  try { fs.unlinkSync(f); } catch (_) {}
}

process.env.PORT = String(PORT);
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

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
  }
}

async function main() {
  console.log('Week2 imu-history tests @', BASE);

  const t0 = Date.now() - 10000;

  // 3 条真三轴（时间递增）
  await req('POST', '/api/ingest', { device_id: 'EYE1', ts_ms: t0,        sensor: 'qma7981', ax: 0.010, ay: -0.020, az: 1.000 });
  await req('POST', '/api/ingest', { device_id: 'EYE1', ts_ms: t0 + 1000, sensor: 'qma7981', ax: 0.500, ay:  0.100, az: 0.850 });
  await req('POST', '/api/ingest', { device_id: 'EYE1', ts_ms: t0 + 2000, sensor: 'qma7981', ax: 0.020, ay:  0.030, az: 0.990 });
  // 1 条无三轴（片内温度）—— 不该出现在曲线里
  await req('POST', '/api/ingest', { device_id: 'EYE1', ts_ms: t0 + 3000, sensor: 'chip_temp', temp_c: 42.5 });
  // 另一台设备
  await req('POST', '/api/ingest', { device_id: 'EYE2', ts_ms: t0 + 500, sensor: 'qma7981', ax: 9, ay: 9, az: 9 });

  // 1) 只返回含三轴的行
  const h = await req('GET', '/api/readings/history?device=EYE1&limit=10');
  check('ok + 只返回三轴行', h.body.ok === true && h.body.count === 3, h.body.count);
  check('无三轴的 chip_temp 行被排除', !h.body.data.some(r => r.sensor === 'chip_temp'));
  check('device 过滤隔离其它设备', !h.body.data.some(r => r.device_id === 'EYE2'));

  // 2) 时间正序
  const ts = h.body.data.map(r => r.ts_ms);
  check('按时间正序返回（旧→新）', ts[0] === t0 && ts[1] === t0 + 1000 && ts[2] === t0 + 2000, ts);

  // 3) 数值原样返回
  check('数值原样返回（未被加工）',
    h.body.data[0].ax === 0.010 && h.body.data[0].ay === -0.020 && h.body.data[0].az === 1.000 &&
    h.body.data[2].az === 0.990);

  // 4) 最新一条整体上可能是无三轴的行，但曲线仍然只拿三轴
  const latest = await req('GET', '/api/latest?device=EYE1');
  check('latest 可能返回无三轴的最新行', latest.body.data.sensor === 'chip_temp' && latest.body.data.ax === null);
  check('但曲线仍返回 3 条三轴行', h.body.count === 3);

  // 5) limit
  const l2 = await req('GET', '/api/readings/history?device=EYE1&limit=2');
  check('limit 生效', l2.body.count === 2, l2.body.count);
  check('limit 取的是最近 N 条', l2.body.data[1].ts_ms === t0 + 2000, l2.body.data.map(r => r.ts_ms));

  // 6) device 维度
  const e2 = await req('GET', '/api/readings/history?device=EYE2&limit=10');
  check('另一设备有自己的一行', e2.body.count === 1 && e2.body.data[0].ax === 9);

  // 7) 未知设备
  const none = await req('GET', '/api/readings/history?device=NOPE&limit=10');
  check('未知设备 -> 空数组（不是报错）', none.body.ok === true && none.body.count === 0 && Array.isArray(none.body.data));

  // 8) 不传 device -> 全部设备
  const all = await req('GET', '/api/readings/history?limit=10');
  check('不传 device -> 覆盖所有设备', all.body.count === 4, all.body.count);

  // 9) 真实库没被碰过（测试库路径不等于真实库）
  check('使用独立测试库', /data\.test-imu\.sqlite$/.test(db.filename || ''), db.filename);

  console.log('');
  console.log(`Result: ${passed} passed, ${failed} failed`);
  server.close();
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
