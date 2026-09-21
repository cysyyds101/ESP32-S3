// VPS 上的最小接收与查询服务：
//  POST /api/ingest   入库（设备/时间/读数）
//  GET  /api/latest   最近一条（可按 ?device=xxx 过滤）
//  GET  /api/series   区间时序（?device=&since_ms=）
//  GET  /api/devices  全部设备 & last_ts & count
//  POST /api/frame    收摄像头 JPEG 帧（?device=xxx&ts_ms=nnn，body 是裸 JPEG）
//  GET  /api/frame/:device  取该设备最新一帧
//  GET  /api/frames   所有设备的最新帧元信息
// 静态页面在 public/ 下。
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path    = require('path');
const fs      = require('fs');
const os      = require('os');

// 列出本机所有局域网 IPv4 —— 电脑 IP 常因 DHCP 变化，启动时直接打印，
// 免得每次手查 ipconfig 再回头改板端配置。
function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DATA = path.join(__dirname, 'data.sqlite');
// 摄像头帧落盘目录。只保留每个设备的最新一帧（覆盖写），
// 这样磁盘占用是 O(设备数) 而不是 O(时间)，不会无限涨。
const FRAME_DIR = path.join(__dirname, 'frames');
fs.mkdirSync(FRAME_DIR, { recursive: true });

const fresh = !fs.existsSync(DATA);
const db = new sqlite3.Database(DATA);
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS readings(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    ax REAL, ay REAL, az REAL,
    gx REAL, gy REAL, gz REAL,
    temp_c REAL,
    sensor TEXT,
    wifi_ssid TEXT,
    ip TEXT,
    rssi INTEGER,
    free_heap INTEGER,
    who_am_i INTEGER,
    i2c_sda INTEGER,
    i2c_scl INTEGER,
    received_ms INTEGER NOT NULL
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_dev_ts ON readings(device_id, ts_ms DESC)`);
  db.run(`ALTER TABLE readings ADD COLUMN sensor TEXT`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN wifi_ssid TEXT`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN ip TEXT`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN rssi INTEGER`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN free_heap INTEGER`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN who_am_i INTEGER`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN i2c_sda INTEGER`, () => {});
  db.run(`ALTER TABLE readings ADD COLUMN i2c_scl INTEGER`, () => {});

  // 每个设备一行，只记最新一帧的元信息（图像本体在 frames/<device>.jpg）
  db.run(`CREATE TABLE IF NOT EXISTS frames(
    device_id   TEXT PRIMARY KEY,
    ts_ms       INTEGER NOT NULL,
    bytes       INTEGER NOT NULL,
    received_ms INTEGER NOT NULL,
    n           INTEGER NOT NULL DEFAULT 1
  )`);
});

const BOARD_SERIAL_PORT = process.env.BOARD_PORT || 'COM4';

app.post('/api/ingest', (req, res) => {
  const r = req.body;
  // ts_ms 必须是正数：板端 NTP 没同步时 ntp_time_now_ms() 返回 -1，
  // 固件侧已经跳过上报了，这里再挡一层，免得库里出现负时间戳。
  if (!r || !r.device_id || !(Number(r.ts_ms) > 0))
    return res.status(400).json({ ok:false, error:'missing or invalid device_id / ts_ms' });

  db.run(
    `INSERT INTO readings(device_id,ts_ms,ax,ay,az,gx,gy,gz,temp_c,sensor,
                          wifi_ssid,ip,rssi,free_heap,who_am_i,i2c_sda,i2c_scl,received_ms)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [r.device_id, +r.ts_ms, r.ax ?? null, r.ay ?? null, r.az ?? null,
     r.gx ?? null, r.gy ?? null, r.gz ?? null, r.temp_c ?? null,
     r.sensor || null,
     r.wifi_ssid || null, r.ip || null,
     r.rssi == null ? null : +r.rssi,
     r.free_heap == null ? null : +r.free_heap,
     r.who_am_i == null ? null : +r.who_am_i,
     r.i2c_sda == null ? null : +r.i2c_sda,
     r.i2c_scl == null ? null : +r.i2c_scl,
     Date.now()],
    err => err
      ? res.status(500).json({ ok:false, error:err.message })
      : res.json({ ok:true })
  );
});

app.get('/api/latest', (req, res) => {
  const dev = req.query.device;
  const sql = dev
    ? `SELECT * FROM readings WHERE device_id=? ORDER BY ts_ms DESC LIMIT 1`
    : `SELECT * FROM readings ORDER BY ts_ms DESC LIMIT 1`;
  db.get(sql, dev ? [dev] : [], (e, row) => res.json({ ok:!e, data:row || null }));
});

app.get('/api/series', (req, res) => {
  const device = req.query.device || '';
  const since  = +req.query.since_ms || 0;
  db.all(
    `SELECT ts_ms, ax, ay, az, gx, gy, gz, temp_c, sensor FROM readings
       WHERE device_id=? AND ts_ms>=? ORDER BY ts_ms ASC LIMIT 1200`,
    [device, since],
    (e, rows) => res.json({ ok:!e, data: rows || [] })
  );
});

app.get('/api/devices', (_req, res) => {
  db.all(
    `SELECT device_id, MAX(ts_ms) AS last_ts, COUNT(*) AS n
       FROM readings GROUP BY device_id ORDER BY last_ts DESC`,
    (e, rows) => res.json({ ok:!e, data: rows || [] })
  );
});

// ---------------------------------------------------------------- camera ----

// device_id 直接当文件名用，必须过滤掉路径分隔符之类
function safeDev(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
}

// 板端 POST 的是裸 JPEG（Content-Type: image/jpeg），不是 JSON。
app.post('/api/frame', express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
  const dev = safeDev(req.query.device);
  if (!dev) return res.status(400).json({ ok: false, error: 'missing ?device=' });

  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 128)
    return res.status(400).json({ ok: false, error: 'body too small' });

  // JPEG 魔数 FF D8 FF —— 顺手挡掉误发上来的 JSON / 文本
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff))
    return res.status(415).json({ ok: false, error: 'not a JPEG (bad SOI)' });

  // 注意别写成 `+req.query.ts_ms || Date.now()`：
  // -1 是 truthy，`-1 || Date.now()` 会得到 -1，脏数据就进库了。
  // 板端 NTP 没同步时会发 -1（已在固件侧拦住，这里再兜一层），
  // 缺省 / NaN / 0 / 负数一律回退成服务端时间。
  const rawTs = Number(req.query.ts_ms);
  const ts = (Number.isFinite(rawTs) && rawTs > 0) ? rawTs : Date.now();
  const dst = path.join(FRAME_DIR, dev + '.jpg');
  const tmp = dst + '.tmp';

  // 先写临时文件再 rename：网页永远读不到写了一半的帧
  fs.writeFile(tmp, buf, err => {
    if (err) return res.status(500).json({ ok: false, error: err.message });
    fs.rename(tmp, dst, err2 => {
      if (err2) return res.status(500).json({ ok: false, error: err2.message });
      db.run(
        `INSERT INTO frames(device_id,ts_ms,bytes,received_ms,n) VALUES(?,?,?,?,1)
         ON CONFLICT(device_id) DO UPDATE SET
           ts_ms=excluded.ts_ms, bytes=excluded.bytes,
           received_ms=excluded.received_ms, n=n+1`,
        [dev, ts, buf.length, Date.now()],
        e => e ? res.status(500).json({ ok: false, error: e.message })
               : res.json({ ok: true, device: dev, bytes: buf.length })
      );
    });
  });
});

app.get('/api/frame/:device', (req, res) => {
  const dev  = safeDev(req.params.device);
  const file = path.join(FRAME_DIR, dev + '.jpg');
  if (!dev || !fs.existsSync(file))
    return res.status(404).json({ ok: false, error: 'no frame for ' + (dev || '?') });
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.type('image/jpeg');
  fs.createReadStream(file).pipe(res);
});

app.get('/api/frames', (_req, res) => {
  db.all(
    `SELECT device_id, ts_ms, bytes, received_ms, n
       FROM frames ORDER BY received_ms DESC`,
    (e, rows) => res.json({ ok: !e, data: rows || [] })
  );
});

app.get('/api/health', (_req, res) => res.json({
  ok: true, ts_ms: Date.now(),
  serial_port: BOARD_SERIAL_PORT,
  lan_ips: lanIPs()
}));

// Host-side connection hints (COM port + this PC's IPs) for the dashboard.
app.get('/api/meta', (_req, res) => res.json({
  ok: true,
  serial_port: BOARD_SERIAL_PORT,
  server_lan_ips: lanIPs(),
  server_time_ms: Date.now()
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  const ips = lanIPs();
  const primary = ips[0] || '127.0.0.1';
  console.log('');
  console.log('  Week1 IoT server running   (this PC is the server)');
  console.log('  ----------------------------------------------------------');
  console.log(`  Local     : http://127.0.0.1:${PORT}/`);
  ips.forEach(ip => console.log(`  LAN       : http://${ip}:${PORT}/`));
  console.log('');
  console.log(`  Board serial (flash/monitor): ${BOARD_SERIAL_PORT}`);
  console.log(`  Board POSTs to : http://${primary}:${PORT}/api/ingest`);
  console.log(`  Dashboard      : http://${primary}:${PORT}/?device=709C`);
  console.log('');
  console.log('  Board cannot reach this PC?');
  console.log('   1) run allow-firewall.bat  as Administrator (once)');
  console.log('   2) board and PC must share the SAME network;');
  console.log('      campus/enterprise WiFi often blocks client-to-client,');
  console.log('      in that case use a phone hotspot for both.');
  console.log('');
});
