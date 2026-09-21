// Week2 模拟开发板：按真实协议 poll 指令、ack、现场采样、带 request_id 回传。
//
//   node simulate-board.js                 # 709C, 1000ms, http://127.0.0.1:3001
//   node simulate-board.js 709C 1000
//   node simulate-board.js 709C 1000 http://10.1.41.11:3001
//
// 模式（stdin 或 argv 第 4 参）：
//   online   正常（默认）
//   offline  停止 poll 与上报（测超时）
//   fail     领取后上报失败（测 failed）
const http = require('http');

const DEVICE = process.argv[2] || '709C';
const PERIOD = +(process.argv[3] || 1000);
const BASE = (process.argv[4] || 'http://127.0.0.1:3001').replace(/\/$/, '');
let MODE = (process.argv[5] || 'online').toLowerCase();

const BOOT_ID = 'sim_' + Math.random().toString(36).slice(2, 8);
let sample_seq = 0;
let temp = 26.0 + Math.random() * 2;
let pause_periodic = false;
let pullEvery = 400;

function n(amp) { return (Math.random() - 0.5) * amp; }

function sampleSensor() {
  sample_seq++;
  temp += n(0.05);
  const ts = Date.now();
  return {
    device_id: DEVICE,
    ts_ms: ts,
    sensor: 'chip_temp',
    ax: null, ay: null, az: null, gx: null, gy: null, gz: null,
    temp_c: +temp.toFixed(2),
    wifi_ssid: 'sim-hotspot',
    ip: '192.0.2.10',
    rssi: -42,
    free_heap: 250000,
    who_am_i: -1,
    sample_ts_ms: ts,
    sample_seq,
    boot_id: BOOT_ID
  };
}

function request(pathname, method, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const u = BASE + pathname;
    const r = http.request(u, {
      method: method || (body ? 'POST' : 'GET'),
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

async function postIngest(payload) {
  const r = await request('/api/ingest', 'POST', payload);
  console.log(`  UP ${payload.temp_c}C seq=${payload.sample_seq} req=${payload.request_id || '-'} -> HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  return r;
}

async function executeCollect(cmd) {
  console.log(`  CMD ${cmd.request_id} action=${cmd.action} sensor=${cmd.sensor || 'auto'}`);
  if (cmd.pause_periodic) pause_periodic = true;
  await request('/api/cmd/ack', 'POST', { device_id: DEVICE, request_id: cmd.request_id });
  console.log(`  ACK ${cmd.request_id}`);
  if (MODE === 'fail' || MODE === 'fail_once') {
    const once = MODE === 'fail_once';
    await request('/api/cmd/result', 'POST', {
      device_id: DEVICE, request_id: cmd.request_id,
      error: once ? 'simulated sensor failure (once)' : 'simulated sensor failure'
    });
    console.log(`  RESULT fail ${cmd.request_id}`);
    if (once) {
      MODE = 'online';
      console.log('  MODE -> online (fail_once consumed)');
    }
    return;
  }
  const payload = sampleSensor();
  payload.request_id = cmd.request_id;
  // 模拟“新采集”：确保 collect 时温度有可观测变化
  temp += 0.35;
  payload.temp_c = +temp.toFixed(2);
  payload.ts_ms = Date.now();
  payload.sample_ts_ms = payload.ts_ms;
  await postIngest(payload);
}

async function pullOnce() {
  if (MODE === 'offline') return;
  try {
    const r = await request(`/api/cmd/pull?device=${encodeURIComponent(DEVICE)}`);
    if (!r.body || !r.body.ok) {
      console.log(`  PULL err ${r.status}`);
      return;
    }
    if (typeof r.body.pause_periodic === 'boolean') {
      if (r.body.pause_periodic !== pause_periodic) {
        pause_periodic = r.body.pause_periodic;
        console.log(`  PAUSE periodic=${pause_periodic}`);
      }
    }
    if (r.body.command) {
      await executeCollect(r.body.command);
    }
  } catch (e) {
    console.log(`  PULL fail ${e.message}`);
  }
}

async function periodic() {
  if (MODE === 'offline' || pause_periodic) return;
  const payload = sampleSensor();
  try {
    await postIngest(payload);
  } catch (e) {
    console.log(`  UP fail ${e.message}`);
  }
}

console.log(`sim-board device=${DEVICE} boot_id=${BOOT_ID} base=${BASE} mode=${MODE}`);
console.log('  type: online | offline | fail   (switch mode)');
console.log('');

const rl = require('readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const m = String(line).trim().toLowerCase();
  if (m === 'online' || m === 'offline' || m === 'fail' || m === 'fail_once') {
    MODE = m;
    console.log(`  MODE -> ${MODE}`);
  }
});

periodic();
setInterval(periodic, PERIOD);
setInterval(pullOnce, pullEvery);
