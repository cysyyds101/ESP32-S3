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

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DATA = path.join(__dirname, 'data.sqlite');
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

app.get('/api/health', (_req, res) => res.json({
  ok: true,
  ts_ms: Date.now(),
  port: PORT,
  pull_timeout_ms: PULL_TIMEOUT_MS,
  result_timeout_ms: RESULT_TIMEOUT_MS,
  clock_skew_ms: CLOCK_SKEW_MS,
  lan_ips: lanIPs(),
  rule: 'completed requires new observation linked to request_id; old values cannot complete'
}));

if (require.main === module) {
  app.listen(PORT, () => {
    const ips = lanIPs();
    const primary = ips[0] || '127.0.0.1';
    console.log('');
    console.log('  Week2 Remote Collect server');
    console.log('  ----------------------------------------------------------');
    console.log(`  Local     : http://127.0.0.1:${PORT}/`);
    ips.forEach(ip => console.log(`  LAN       : http://${ip}:${PORT}/`));
    console.log('');
    console.log(`  Board poll : http://${primary}:${PORT}/api/cmd/pull?device=709C`);
    console.log(`  Dashboard  : http://${primary}:${PORT}/?device=709C`);
    console.log(`  Simulate   : node simulate-board.js 709C 1000 http://127.0.0.1:${PORT}`);
    console.log('');
  });
}

module.exports = { app, db, observationQualifies, newRequestId, PULL_TIMEOUT_MS, RESULT_TIMEOUT_MS, CLOCK_SKEW_MS };
