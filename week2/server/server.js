// Week2 · 远程采集指令与执行结果反馈
// 对照语义：
//   刷新已存数据 = 只读 latest/requests，不创建 request
//   采集一次     = POST /api/collect → 板端 poll → 现场采样 → 带 request_id 回传
// 完成条件（强制）：新观测 + 时间不早于请求；旧值不得冒充 completed。
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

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

const PORT = +(process.env.PORT || 3001);
const PULL_TIMEOUT_MS = +(process.env.PULL_TIMEOUT_MS || 8000);
const RESULT_TIMEOUT_MS = +(process.env.RESULT_TIMEOUT_MS || 12000);
const CLOCK_SKEW_MS = +(process.env.CLOCK_SKEW_MS || 5000);
const HELP_EXPIRE_MS = +(process.env.HELP_EXPIRE_MS || 60000);
const HELP_KINDS = ['ack', 'calling', 'message', 'help'];

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// 数据库路径可配置。真实数据用默认的 data.sqlite；
// 若要跑模拟板做演示，务必用 WEEK2_DB 指向一个沙箱库，别污染真实数据：
//   WEEK2_DB=./sim.sqlite node server.js
const DATA = process.env.WEEK2_DB
  ? path.resolve(process.env.WEEK2_DB)
  : path.join(__dirname, 'data.sqlite');
const FRAME_DIR = path.join(__dirname, 'frames');
fs.mkdirSync(FRAME_DIR, { recursive: true });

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
    request_id TEXT,
    sample_ts_ms INTEGER,
    sample_seq INTEGER,
    boot_id TEXT,
    received_ms INTEGER NOT NULL
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_dev_ts ON readings(device_id, ts_ms DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_req ON readings(request_id)`);

  db.run(`CREATE TABLE IF NOT EXISTS requests(
    request_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    action TEXT NOT NULL,
    sensor TEXT,
    status TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    dispatched_ms INTEGER,
    acked_ms INTEGER,
    completed_ms INTEGER,
    failed_ms INTEGER,
    timeout_ms INTEGER,
    observation_id INTEGER,
    error TEXT,
    pause_periodic INTEGER DEFAULT 0,
    pull_deadline_ms INTEGER,
    result_deadline_ms INTEGER
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_req_dev ON requests(device_id, created_ms DESC)`);

  db.run(`CREATE TABLE IF NOT EXISTS device_flags(
    device_id TEXT PRIMARY KEY,
    pause_periodic INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS frames(
    device_id   TEXT PRIMARY KEY,
    ts_ms       INTEGER NOT NULL,
    bytes       INTEGER NOT NULL,
    received_ms INTEGER NOT NULL,
    n           INTEGER NOT NULL DEFAULT 1
  )`);

  // Week3: 按键触发求助事件 + 本地/远端/查看者三层状态
  db.run(`CREATE TABLE IF NOT EXISTS help_requests(
    request_id         TEXT PRIMARY KEY,
    device_id          TEXT NOT NULL,
    source             TEXT NOT NULL,
    action             TEXT NOT NULL DEFAULT 'help_request',
    status             TEXT NOT NULL,
    created_ms         INTEGER NOT NULL,
    cancelled_ms       INTEGER,
    cancelled_by       TEXT,
    responded_ms       INTEGER,
    responded_by       TEXT,
    response_kind      TEXT,
    response_text      TEXT,
    expired_ms         INTEGER,
    expire_deadline_ms INTEGER
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_help_dev_status
      ON help_requests(device_id, status, created_ms DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_help_created
      ON help_requests(created_ms DESC)`);
});

function safeDev(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
}

function newRequestId() {
  return 'req_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

function getRequest(request_id, cb) {
  db.get(`SELECT * FROM requests WHERE request_id=?`, [request_id], cb);
}

function getPause(device_id, cb) {
  db.get(`SELECT pause_periodic FROM device_flags WHERE device_id=?`, [device_id], (e, row) => {
    if (e) return cb(e, 0);
    cb(null, row ? +row.pause_periodic : 0);
  });
}

/** 完成条件：必须是本请求之后的新观测，且未绑定到其他 request。 */
function observationQualifies(req, reading) {
  if (!req || !reading) return { ok: false, reason: 'missing request or reading' };
  const rid = reading.request_id == null ? '' : String(reading.request_id);
  if (!req.request_id || rid !== String(req.request_id))
    return { ok: false, reason: `request_id mismatch (reading=${rid || '∅'} req=${req.request_id})` };
  if (!(+reading.received_ms >= +req.created_ms))
    return { ok: false, reason: `reading received_ms ${reading.received_ms} < request created_ms ${req.created_ms} (stale/old value)` };
  const sts = reading.sample_ts_ms == null ? null : +reading.sample_ts_ms;
  if (sts != null && sts > 0 && sts < +req.created_ms - CLOCK_SKEW_MS)
    return { ok: false, reason: `sample_ts_ms ${sts} too old vs created_ms ${req.created_ms} (clock_skew=${CLOCK_SKEW_MS})` };
  return { ok: true };
}

// --------------------------------------------------------------- collect ----

app.post('/api/collect', (req, res) => {
  const device_id = safeDev(req.body && req.body.device_id);
  if (!device_id) return res.status(400).json({ ok: false, error: 'device_id required' });

  const action = (req.body && req.body.action) || 'collect_once';
  if (action !== 'collect_once')
    return res.status(400).json({ ok: false, error: 'unsupported action' });

  const sensor = req.body.sensor ? String(req.body.sensor) : null;
  const now = Date.now();
  const request_id = newRequestId();
  const pause = req.body.pause_periodic ? 1 : 0;
  const hasPauseFlag = req.body.pause_periodic !== undefined && req.body.pause_periodic !== null;

  db.run(
    `INSERT INTO requests(
      request_id, device_id, action, sensor, status, created_ms,
      pause_periodic, pull_deadline_ms, result_deadline_ms
    ) VALUES(?,?,?,?,?,?,?,?,?)`,
    [request_id, device_id, action, sensor, 'submitted', now, pause,
     now + PULL_TIMEOUT_MS, now + PULL_TIMEOUT_MS + RESULT_TIMEOUT_MS],
    err => {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      if (hasPauseFlag) {
        // 显式传入时同步设备标志：true=暂停，false=恢复周期上报
        db.run(
          `INSERT INTO device_flags(device_id, pause_periodic, updated_ms) VALUES(?,?,?)
           ON CONFLICT(device_id) DO UPDATE SET pause_periodic=excluded.pause_periodic, updated_ms=excluded.updated_ms`,
          [device_id, pause ? 1 : 0, now], () => {}
        );
      }
      res.json({
        ok: true,
        request_id,
        device_id,
        action,
        status: 'submitted',
        created_ms: now,
        pull_deadline_ms: now + PULL_TIMEOUT_MS,
        result_deadline_ms: now + PULL_TIMEOUT_MS + RESULT_TIMEOUT_MS,
        note: '已提交：等待设备 poll 领取；完成必须绑定本 request_id 的新观测'
      });
    }
  );
});

// ------------------------------------------------------------- cmd pull -----

app.get('/api/cmd/pull', (req, res) => {
  const device_id = safeDev(req.query.device);
  if (!device_id) return res.status(400).json({ ok: false, error: 'device required' });

  db.get(
    `SELECT * FROM requests
      WHERE device_id=? AND status='submitted' AND action='collect_once'
      ORDER BY created_ms ASC LIMIT 1`,
    [device_id],
    (e, row) => {
      if (e) return res.status(500).json({ ok: false, error: e.message });
      getPause(device_id, (e2, pause) => {
        if (e2) return res.status(500).json({ ok: false, error: e2.message });
        if (!row) {
          return res.json({ ok: true, command: null, pause_periodic: !!pause });
        }
        const now = Date.now();
        if (+row.created_ms + PULL_TIMEOUT_MS < now) {
          db.run(
            `UPDATE requests SET status='timeout', timeout_ms=? WHERE request_id=? AND status='submitted'`,
            [now, row.request_id],
            () => res.json({ ok: true, command: null, pause_periodic: !!pause, expired: row.request_id })
          );
          return;
        }
        db.run(
          `UPDATE requests SET status='dispatched', dispatched_ms=? WHERE request_id=? AND status='submitted'`,
          [now, row.request_id],
          function (err3) {
            if (err3) return res.status(500).json({ ok: false, error: err3.message });
            // 并发 pull：只有把 submitted 改成 dispatched 的那一次才能拿到 command
            if (this.changes < 1) {
              return res.json({ ok: true, command: null, pause_periodic: !!pause, lost_race: row.request_id });
            }
            res.json({
              ok: true,
              pause_periodic: !!pause || !!row.pause_periodic,
              command: {
                request_id: row.request_id,
                action: row.action,
                device_id: row.device_id,
                sensor: row.sensor,
                created_ms: row.created_ms,
                pause_periodic: !!pause || !!row.pause_periodic,
                timeout_ms: RESULT_TIMEOUT_MS
              }
            });
          }
        );
      });
    }
  );
});

app.post('/api/cmd/ack', (req, res) => {
  const device_id = safeDev(req.body && req.body.device_id);
  const request_id = req.body && req.body.request_id;
  if (!device_id || !request_id)
    return res.status(400).json({ ok: false, error: 'device_id and request_id required' });
  const now = Date.now();
  db.run(
    `UPDATE requests SET status='received', acked_ms=?, result_deadline_ms=?
      WHERE request_id=? AND device_id=? AND status IN ('submitted','dispatched')`,
    [now, now + RESULT_TIMEOUT_MS, request_id, device_id],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      res.json({ ok: true, changed: this.changes, status: this.changes ? 'received' : 'noop' });
    }
  );
});

app.post('/api/cmd/result', (req, res) => {
  const device_id = safeDev(req.body && req.body.device_id);
  const request_id = req.body && req.body.request_id;
  const error = (req.body && req.body.error) || 'device reported failure';
  if (!device_id || !request_id)
    return res.status(400).json({ ok: false, error: 'device_id and request_id required' });
  const now = Date.now();
  db.run(
    `UPDATE requests SET status='failed', failed_ms=?, error=?
      WHERE request_id=? AND device_id=? AND status IN ('submitted','dispatched','received')`,
    [now, String(error).slice(0, 200), request_id, device_id],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      res.json({ ok: true, changed: this.changes, status: this.changes ? 'failed' : 'noop' });
    }
  );
});

app.post('/api/pause', (req, res) => {
  const device_id = safeDev(req.body && req.body.device_id);
  const paused = !!(req.body && req.body.paused);
  if (!device_id) return res.status(400).json({ ok: false, error: 'device_id required' });
  db.run(
    `INSERT INTO device_flags(device_id, pause_periodic, updated_ms) VALUES(?,?,?)
     ON CONFLICT(device_id) DO UPDATE SET pause_periodic=excluded.pause_periodic, updated_ms=excluded.updated_ms`,
    [device_id, paused ? 1 : 0, Date.now()],
    err => err
      ? res.status(500).json({ ok: false, error: err.message })
      : res.json({ ok: true, device_id, pause_periodic: paused })
  );
});

// ---------------------------------------------------------------- ingest ----

app.post('/api/ingest', (req, res) => {
  const r = req.body;
  if (!r || !r.device_id || !(Number(r.ts_ms) > 0))
    return res.status(400).json({ ok: false, error: 'missing or invalid device_id / ts_ms' });

  const request_id = r.request_id ? String(r.request_id) : null;
  const sample_ts_ms = Number.isFinite(+r.sample_ts_ms) ? +r.sample_ts_ms : null;
  const sample_seq = Number.isFinite(+r.sample_seq) ? +r.sample_seq : null;
  const boot_id = r.boot_id ? String(r.boot_id) : null;
  const received_ms = Date.now();

  db.run(
    `INSERT INTO readings(
      device_id,ts_ms,ax,ay,az,gx,gy,gz,temp_c,sensor,
      wifi_ssid,ip,rssi,free_heap,who_am_i,
      request_id,sample_ts_ms,sample_seq,boot_id,received_ms
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [r.device_id, +r.ts_ms, r.ax ?? null, r.ay ?? null, r.az ?? null,
     r.gx ?? null, r.gy ?? null, r.gz ?? null, r.temp_c ?? null,
     r.sensor || null, r.wifi_ssid || null, r.ip || null,
     r.rssi == null ? null : +r.rssi,
     r.free_heap == null ? null : +r.free_heap,
     r.who_am_i == null ? null : +r.who_am_i,
     request_id, sample_ts_ms, sample_seq, boot_id, received_ms],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      const reading_id = this.lastID;

      if (!request_id) {
        return res.json({ ok: true, reading_id, request_completed: null });
      }

      getRequest(request_id, (e2, reqRow) => {
        if (e2 || !reqRow) {
          return res.json({ ok: true, reading_id, request_completed: false, reason: 'request not found' });
        }
        if (safeDev(reqRow.device_id) !== safeDev(r.device_id)) {
          return res.json({ ok: true, reading_id, request_completed: false, reason: 'device mismatch' });
        }
        if (!['submitted', 'dispatched', 'received'].includes(reqRow.status)) {
          return res.json({ ok: true, reading_id, request_completed: false, reason: `request already ${reqRow.status}` });
        }

        db.get(`SELECT * FROM readings WHERE id=?`, [reading_id], (e3, reading) => {
          if (e3 || !reading) {
            return res.json({ ok: true, reading_id, request_completed: false, reason: 'reading missing' });
          }
          const q = observationQualifies(reqRow, reading);
          if (!q.ok) {
            // 旧值/脏值：入库但绝不 completed
            return res.json({
              ok: true,
              reading_id,
              request_completed: false,
              reason: q.reason,
              request_id
            });
          }
          db.run(
            `UPDATE requests SET status='completed', completed_ms=?, observation_id=?
              WHERE request_id=? AND status IN ('submitted','dispatched','received')`,
            [Date.now(), reading_id, request_id],
            function (err4) {
              if (err4) return res.status(500).json({ ok: false, error: err4.message });
              if (this.changes < 1) {
                return res.json({
                  ok: true,
                  reading_id,
                  request_completed: false,
                  reason: 'already completed by another observation',
                  request_id
                });
              }
              res.json({ ok: true, reading_id, request_completed: true, request_id });
            }
          );
        });
      });
    }
  );
});

// ---------------------------------------------------------------- reads -----

app.get('/api/latest', (req, res) => {
  const dev = req.query.device;
  const sql = dev
    ? `SELECT * FROM readings WHERE device_id=? ORDER BY ts_ms DESC, id DESC LIMIT 1`
    : `SELECT * FROM readings ORDER BY ts_ms DESC, id DESC LIMIT 1`;
  db.get(sql, dev ? [dev] : [], (e, row) => {
    if (e) return res.json({ ok: false, data: null, mode: 'stored' });
    if (!dev || !row) return res.json({ ok: true, data: row || null, mode: 'stored' });
    db.get(
      `SELECT request_id, status FROM requests WHERE device_id=? ORDER BY created_ms DESC LIMIT 1`,
      [dev],
      (e2, reqRow) => res.json({
        ok: true,
        data: row,
        mode: 'stored',
        last_request_id: reqRow ? reqRow.request_id : null,
        last_request_status: reqRow ? reqRow.status : null
      })
    );
  });
});

// 三轴实时曲线用：取某设备最近 N 条「含三轴数据」的读数。
// 只挑有三轴的行 —— 片内温度等无三轴的记录不进曲线，避免曲线上出现空点。
// 返回按时间正序（旧→新），前端可直接顺序画线。
app.get('/api/readings/history', (req, res) => {
  const dev = safeDev(req.query.device);
  const limit = Math.min(600, Math.max(1, +(req.query.limit || 180)));
  const where = ['(ax IS NOT NULL OR ay IS NOT NULL OR az IS NOT NULL)'];
  const args = [];
  if (dev) { where.push('device_id=?'); args.push(dev); }
  args.push(limit);
  db.all(
    `SELECT id,device_id,ts_ms,received_ms,ax,ay,az,gx,gy,gz,temp_c,sensor,who_am_i
       FROM readings WHERE ${where.join(' AND ')}
       ORDER BY ts_ms DESC, id DESC LIMIT ?`,
    args,
    (e, rows) => {
      if (e) return res.json({ ok: false, data: [], error: e.message });
      const data = (rows || []).reverse();
      res.json({ ok: true, data, count: data.length });
    }
  );
});

app.get('/api/requests', (req, res) => {
  const dev = safeDev(req.query.device);
  const sql = dev
    ? `SELECT * FROM requests WHERE device_id=? ORDER BY created_ms DESC LIMIT 50`
    : `SELECT * FROM requests ORDER BY created_ms DESC LIMIT 50`;
  db.all(sql, dev ? [dev] : [], (e, rows) => res.json({ ok: !e, data: rows || [] }));
});

app.get('/api/requests/:id', (req, res) => {
  const id = String(req.params.id);
  getRequest(id, (e, row) => {
    if (e) return res.status(500).json({ ok: false, error: e.message });
    if (!row) return res.status(404).json({ ok: false, error: 'not found' });
    const finish = observation => res.json({ ok: true, data: row, observation });
    if (!row.observation_id) return finish(null);
    db.get(`SELECT * FROM readings WHERE id=?`, [row.observation_id], (e2, obs) => finish(obs || null));
  });
});

app.get('/api/devices', (_req, res) => {
  db.all(
    `SELECT device_id, MAX(ts_ms) AS last_ts, COUNT(*) AS n
       FROM readings GROUP BY device_id ORDER BY last_ts DESC`,
    (e, rows) => res.json({ ok: !e, data: rows || [] })
  );
});

app.get('/api/pause/:device', (req, res) => {
  const device_id = safeDev(req.params.device);
  getPause(device_id, (e, p) => res.json({ ok: !e, device_id, pause_periodic: !!p }));
});

// 超时扫描：submitted 超过 pull_deadline；dispatched/received 超过 result_deadline
function sweepTimeouts() {
  const now = Date.now();
  db.run(
    `UPDATE requests SET status='timeout', timeout_ms=?
      WHERE status='submitted' AND pull_deadline_ms IS NOT NULL AND pull_deadline_ms < ?`,
    [now, now]
  );
  db.run(
    `UPDATE requests SET status='timeout', timeout_ms=?
      WHERE status IN ('dispatched','received') AND result_deadline_ms IS NOT NULL AND result_deadline_ms < ?`,
    [now, now]
  );
}
setInterval(sweepTimeouts, 500);
sweepTimeouts();

// ---------------------------------------------------------------- camera ----
// 内存缓存最新帧，MJPEG 不走磁盘，降低推送延迟
const frameMem = new Map(); // device -> {buf, ts_ms, n, received_ms}

app.post('/api/frame', express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
  const dev = safeDev(req.query.device);
  if (!dev) return res.status(400).json({ ok: false, error: 'missing ?device=' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 128)
    return res.status(400).json({ ok: false, error: 'body too small' });
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff))
    return res.status(415).json({ ok: false, error: 'not a JPEG (bad SOI)' });

  const rawTs = Number(req.query.ts_ms);
  const ts = (Number.isFinite(rawTs) && rawTs > 0) ? rawTs : Date.now();
  const received_ms = Date.now();
  const prev = frameMem.get(dev) || { n: 0 };
  const n = prev.n + 1;
  frameMem.set(dev, { buf, ts_ms: ts, n, received_ms });

  const dst = path.join(FRAME_DIR, dev + '.jpg');
  const tmp = dst + '.tmp';
  fs.writeFile(tmp, buf, () => {
    fs.rename(tmp, dst, () => {
      db.run(
        `INSERT INTO frames(device_id,ts_ms,bytes,received_ms,n) VALUES(?,?,?,?,?)
         ON CONFLICT(device_id) DO UPDATE SET
           ts_ms=excluded.ts_ms, bytes=excluded.bytes,
           received_ms=excluded.received_ms, n=excluded.n`,
        [dev, ts, buf.length, received_ms, n],
        e => e ? res.status(500).json({ ok: false, error: e.message })
               : res.json({ ok: true, device: dev, bytes: buf.length, ts_ms: ts, n })
      );
    });
  });
});

app.get('/api/frame/:device', (req, res) => {
  const dev = safeDev(req.params.device);
  const mem = frameMem.get(dev);
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.type('image/jpeg');
  if (mem && mem.buf && mem.buf.length > 128) {
    return res.end(mem.buf);
  }
  const file = path.join(FRAME_DIR, dev + '.jpg');
  if (!dev || !fs.existsSync(file))
    return res.status(404).json({ ok: false, error: 'no frame for ' + (dev || '?') });
  fs.createReadStream(file).pipe(res);
});

app.get('/api/frames', (_req, res) => {
  db.all(
    `SELECT device_id, ts_ms, bytes, received_ms, n FROM frames ORDER BY received_ms DESC`,
    (e, rows) => res.json({ ok: !e, data: rows || [] })
  );
});

// MJPEG 准实时流：浏览器 <img src="/api/mjpeg/:device"> 可直接播。
// 每收到一帧（文件 mtime/n 变化）就推出一个 part，约等于板端拍帧频率。
app.get('/api/mjpeg/:device', (req, res) => {
  const dev = safeDev(req.params.device);
  const file = path.join(FRAME_DIR, dev + '.jpg');
  if (!dev) return res.status(400).end();

  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Connection': 'close',
  });

  let lastN = -1;
  let closed = false;
  const stop = () => { closed = true; };
  req.on('close', stop);
  res.on('close', stop);

  const tick = () => {
    if (closed) return;
    const mem = frameMem.get(dev);
    if (mem && mem.buf && mem.buf.length > 128 && mem.n !== lastN) {
      lastN = mem.n;
      res.write(
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${mem.buf.length}\r\n\r\n`
      );
      res.write(mem.buf);
      res.write('\r\n');
      setTimeout(tick, 20);
      return;
    }
    // 内存未就绪时回退读盘
    if (!mem) {
      fs.readFile(file, (e2, buf) => {
        if (closed || e2 || !buf || buf.length < 128) {
          setTimeout(tick, 80);
          return;
        }
        lastN = -2;
        res.write(
          `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`
        );
        res.write(buf);
        res.write('\r\n');
        setTimeout(tick, 20);
      });
      return;
    }
    setTimeout(tick, 30);
  };
  tick();
});

app.get('/api/health', (_req, res) => res.json({
  ok: true,
  ts_ms: Date.now(),
  port: PORT,
  pull_timeout_ms: PULL_TIMEOUT_MS,
  result_timeout_ms: RESULT_TIMEOUT_MS,
  clock_skew_ms: CLOCK_SKEW_MS,
  help_expire_ms: HELP_EXPIRE_MS,
  lan_ips: lanIPs(),
  rule: 'completed requires new observation linked to request_id; old values cannot complete'
}));

// --------------------------------------------------------- week3: help ----

function safeBy(s) {
  return String(s || 'viewer').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32) || 'viewer';
}

app.post('/api/help/trigger', (req, res) => {
  const device_id = safeDev(req.body && req.body.device_id);
  if (!device_id)
    return res.status(400).json({ ok: false, error: 'device_id required' });
  const source = (req.body && req.body.source) || 'web_sim';
  if (!/^[A-Za-z0-9_]{1,32}$/.test(source))
    return res.status(400).json({ ok: false, error: 'unsupported source' });
  const now = Date.now();
  const request_id = 'help_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  db.run(
    `INSERT INTO help_requests(
      request_id, device_id, source, action, status, created_ms, expire_deadline_ms
    ) VALUES(?,?,?,?,?,?,?)`,
    [request_id, device_id, source, 'help_request', 'remote_received', now, now + HELP_EXPIRE_MS],
    err => {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      res.status(201).json({
        ok: true,
        request_id,
        device_id,
        source,
        status: 'remote_received',
        received_ms: now,
        expire_deadline_ms: now + HELP_EXPIRE_MS
      });
    }
  );
});

app.get('/api/help/list', (req, res) => {
  const dev = safeDev(req.query.device);
  const limit = Math.min(200, Math.max(1, +(req.query.limit || 40)));
  const status = req.query.status ? String(req.query.status) : null;
  if (status && !['remote_received', 'viewer_responded', 'cancelled', 'expired'].includes(status))
    return res.status(400).json({ ok: false, error: 'unsupported status' });

  const where = [];
  const params = [];
  if (dev) { where.push('device_id=?'); params.push(dev); }
  if (status) { where.push('status=?'); params.push(status); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  db.all(
    `SELECT * FROM help_requests ${clause} ORDER BY created_ms DESC LIMIT ?`,
    [...params, limit],
    (e, rows) => res.json({ ok: !e, data: rows || [] })
  );
});

app.get('/api/help/active', (req, res) => {
  const dev = safeDev(req.query.device);
  const where = "status='remote_received'";
  const params = dev ? [dev] : [];
  const devClause = dev ? ' AND device_id=?' : '';
  db.all(
    `SELECT * FROM help_requests WHERE ${where}${devClause} ORDER BY created_ms DESC LIMIT 100`,
    params,
    (e, rows) => res.json({ ok: !e, data: rows || [] })
  );
});

app.get('/api/help/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!id) return res.status(400).json({ ok: false, error: 'id required' });
  db.get(
    `SELECT * FROM help_requests WHERE request_id=?`,
    [id],
    (e, row) => {
      if (e) return res.status(500).json({ ok: false, error: e.message });
      if (!row) return res.status(404).json({ ok: false, error: 'not found' });
      res.json({ ok: true, data: row });
    }
  );
});

app.get('/api/help/:id/poll', (req, res) => {
  const id = String(req.params.id || '');
  if (!id) return res.status(400).json({ ok: false, error: 'id required' });
  const since = Number.isFinite(+req.query.since_ms) ? +req.query.since_ms : 0;
  db.get(`SELECT * FROM help_requests WHERE request_id=?`, [id], (e, row) => {
    if (e) return res.status(500).json({ ok: false, error: e.message });
    if (!row) return res.status(404).json({ ok: false, error: 'not found' });

    const respondedAt = row.responded_ms ? +row.responded_ms : 0;
    const cancelledAt = row.cancelled_ms ? +row.cancelled_ms : 0;
    const expiredAt = row.expired_ms ? +row.expired_ms : 0;
    const latest = Math.max(respondedAt, cancelledAt, expiredAt);
    if (latest > since) {
      return res.json({ ok: true, changed: true, data: row });
    }
    res.json({ ok: true, changed: false, data: row });
  });
});

app.post('/api/help/respond', (req, res) => {
  const b = req.body || {};
  const request_id = b.request_id ? String(b.request_id) : '';
  const kind = b.kind ? String(b.kind) : '';
  const text = b.text ? String(b.text).slice(0, 500) : null;
  const responded_by = safeBy(b.responded_by);
  if (!request_id)
    return res.status(400).json({ ok: false, error: 'request_id required' });
  if (!HELP_KINDS.includes(kind))
    return res.status(400).json({ ok: false, error: `unsupported_kind (${HELP_KINDS.join('|')})` });
  const now = Date.now();
  db.run(
    `UPDATE help_requests
        SET status='viewer_responded', responded_ms=?, responded_by=?, response_kind=?, response_text=?
      WHERE request_id=? AND status='remote_received'`,
    [now, responded_by, kind, text, request_id],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      if (this.changes < 1) {
        return res.json({ ok: true, changed: 0, status: 'already_final' });
      }
      res.json({ ok: true, changed: 1, status: 'viewer_responded' });
    }
  );
});

app.post('/api/help/cancel', (req, res) => {
  const b = req.body || {};
  const request_id = b.request_id ? String(b.request_id) : '';
  const cancelled_by = safeBy(b.cancelled_by);
  if (!request_id)
    return res.status(400).json({ ok: false, error: 'request_id required' });
  if (cancelled_by !== 'wearer' && cancelled_by !== 'viewer')
    return res.status(400).json({ ok: false, error: 'cancelled_by must be wearer|viewer' });
  const now = Date.now();
  db.run(
    `UPDATE help_requests SET status='cancelled', cancelled_ms=?, cancelled_by=?
      WHERE request_id=? AND status='remote_received'`,
    [now, cancelled_by, request_id],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      if (this.changes < 1) {
        return res.json({ ok: true, changed: 0, status: 'already_final' });
      }
      res.json({ ok: true, changed: 1, status: 'cancelled', cancelled_by });
    }
  );
});

app.post('/api/help/expire', (req, res) => {
  const b = req.body || {};
  const request_id = b.request_id ? String(b.request_id) : '';
  if (!request_id)
    return res.status(400).json({ ok: false, error: 'request_id required' });
  const now = Date.now();
  db.run(
    `UPDATE help_requests SET status='expired', expired_ms=?
      WHERE request_id=? AND status='remote_received'`,
    [now, request_id],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      if (this.changes < 1) {
        return res.json({ ok: true, changed: 0, status: 'already_final' });
      }
      res.json({ ok: true, changed: 1, status: 'expired' });
    }
  );
});

function sweepHelpTimeouts() {
  const now = Date.now();
  db.run(
    `UPDATE help_requests SET status='expired', expired_ms=?
      WHERE status='remote_received' AND expire_deadline_ms IS NOT NULL AND expire_deadline_ms < ?`,
    [now, now]
  );
}
setInterval(sweepHelpTimeouts, 1000);
sweepHelpTimeouts();

if (require.main === module) {
  app.listen(PORT, () => {
    const ips = lanIPs();
    const primary = ips[0] || '127.0.0.1';
    console.log('');
    console.log('  Week2/3 · Remote Collect + Button Help server');
    console.log('  ----------------------------------------------------------');
    console.log(`  DB        : ${DATA}${process.env.WEEK2_DB ? '  [沙箱库 · 非真实数据]' : '  [真实数据]'}`);
    console.log(`  Local     : http://127.0.0.1:${PORT}/`);
    ips.forEach(ip => console.log(`  LAN       : http://${ip}:${PORT}/`));
    console.log('');
    console.log(`  Board poll : http://${primary}:${PORT}/api/cmd/pull?device=709C`);
    console.log(`  Dashboard  : http://${primary}:${PORT}/?device=709C`);
    console.log(`  Wearer     : http://${primary}:${PORT}/wearer.html?device=709C`);
    console.log(`  Help inbox : http://${primary}:${PORT}/help.html?device=709C`);
    console.log(`  Simulate   : node simulate-board.js 709C 1000 http://127.0.0.1:${PORT}`);
    console.log('');
  });
}

module.exports = {
  app, db, observationQualifies, newRequestId,
  PULL_TIMEOUT_MS, RESULT_TIMEOUT_MS, CLOCK_SKEW_MS, HELP_EXPIRE_MS, HELP_KINDS
};
