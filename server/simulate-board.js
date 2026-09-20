// 板子还没到位时，用这个脚本假装是一块 ESP32-S3 + MPU6050，
// 按同样的 JSON 格式往 /api/ingest POST，好先把「服务端 ↔ 浏览器」两段跑通。
//
//   node simulate-board.js              # device_id = A4C5, 1s 一条
//   node simulate-board.js BEEF 500     # device_id = BEEF, 0.5s 一条
//   node simulate-board.js A4C5 1000 http://10.1.41.11:3000
//
// 数据特征（便于肉眼判断"是不是真数据"）：
//   - 静止平放：az ≈ 9.81 m/s²，ax/ay ≈ 0
//   - 每 20 条模拟一次"被拿起/倾斜"，az 掉下去再回来
//   - 温度在 26°C 附近小幅漂移
const http = require('http');

const DEVICE = process.argv[2] || 'A4C5';
const PERIOD = +(process.argv[3] || 1000);
const BASE   = (process.argv[4] || 'http://127.0.0.1:3000').replace(/\/$/, '');

let i = 0;
let tilt = 0;              // 0 = 平放, >0 = 倾斜中剩余条数
let temp = 26.0;

function sample() {
  i++;
  if (i % 20 === 0) tilt = 6;            // 每 20 条来一次"扰动"

  let az = 9.80665, ax = 0, ay = 0;
  if (tilt > 0) {                         // 倾斜过程：az 减小，ax 增大
    const k = (6 - tilt + 1) / 6;         // 0 -> 1
    az = 9.80665 * (1 - 0.7 * k);
    ax = 9.80665 * 0.7 * k;
    tilt--;
  }
  // 一点点传感器噪声，避免曲线像假的
  const n = (amp) => (Math.random() - 0.5) * amp;
  ax += n(0.05); ay += n(0.05); az += n(0.03);
  temp += n(0.02);

  return {
    device_id: DEVICE,
    ts_ms: Date.now(),
    ax: +ax.toFixed(3), ay: +ay.toFixed(3), az: +az.toFixed(3),
    gx: +n(0.8).toFixed(3), gy: +n(0.8).toFixed(3), gz: +n(0.8).toFixed(3),
    temp_c: +temp.toFixed(2),
  };
}

function post(payload) {
  const body = JSON.stringify(payload);
  const req = http.request(
    `${BASE}/api/ingest`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    res => {
      let out = '';
      res.on('data', d => (out += d));
      res.on('end', () => {
        console.log(`#${i} az=${payload.az.toFixed(3)}  <- HTTP ${res.statusCode} ${out.slice(0, 60)}`);
      });
    }
  );
  req.on('error', e => console.log(`#${i} POST FAILED: ${e.message}`));
  req.write(body);
  req.end();
}

console.log(`simulating board ${DEVICE} -> ${BASE}/api/ingest  every ${PERIOD} ms`);
console.log(`open  ${BASE}/?device=${DEVICE}  in a browser`);
console.log('Ctrl+C to stop\n');
post(sample());
setInterval(() => post(sample()), PERIOD);
