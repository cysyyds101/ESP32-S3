// D:\ESP32 课程页：浏览器内模拟远程采集 + 可选连接 week2 服务
const $ = id => document.getElementById(id);

// ---------------- in-page mock board ----------------
const mock = {
  device: '709C',
  online: true,
  pause: false,
  temp: 36.5,
  seq: 0,
  bootId: 'demo01',
  db: [],          // stored readings
  requests: [],    // request objects
  requestSeq: 0
};

function log(msg) {
  const el = $('simLog');
  const t = new Date().toLocaleTimeString();
  el.textContent = `[${t}] ${msg}\n` + (el.textContent === '准备就绪。先「刷新已存数据」，再「采集一次最新数据」对比。' ? '' : el.textContent);
  const lines = el.textContent.split('\n').filter(Boolean);
  if (lines.length > 30) el.textContent = lines.slice(0, 30).join('\n');
}

function fmt(ms) { return ms ? new Date(ms).toLocaleTimeString() + '.' + String(ms % 1000).padStart(3, '0') : '—'; }

function seedDb() {
  mock.db = [{
    device_id: mock.device,
    ts_ms: Date.now() - 90000,
    temp_c: 36.5,
    sensor: 'chip_temp',
    sample_ts_ms: Date.now() - 90000,
    sample_seq: 0,
    boot_id: mock.bootId,
    request_id: null,
    received_ms: Date.now() - 90000,
    id: 1
  }];
  mock.temp = 36.5;
  mock.seq = 0;
  mock.requests = [];
  mock.requestSeq = 0;
}

function displayReading(r, meta) {
  if (!r) {
    $('simDisplay').textContent = '无数据';
    $('simDisplayMeta').textContent = meta || '—';
    return;
  }
  $('simDisplay').textContent = (+r.temp_c).toFixed(2) + ' ℃';
  $('simDisplayMeta').textContent = meta || `ts=${fmt(r.ts_ms)} seq=${r.sample_seq} req=${r.request_id || '无'}`;
}

function setSteps(status) {
  const items = document.querySelectorAll('#simSteps li');
  const terminal = status === 'completed' || status === 'failed' || status === 'timeout';
  const done0 = true; // submitted always if any status set
  const done1 = terminal || ['dispatched', 'received'].includes(status);
  const done2 = terminal || status === 'received';
  const flags = [done0, done1, done2];
  items.forEach((li, i) => {
    if (i < 3) {
      li.className = flags[i] ? 'done' : 'dim';
    } else if (status === 'completed') {
      li.className = 'done';
      li.textContent = 'completed 完成';
    } else if (status === 'failed') {
      li.className = 'fail';
      li.textContent = 'failed 失败';
    } else if (status === 'timeout') {
      li.className = 'timeout';
      li.textContent = 'timeout 超时';
    } else {
      li.className = 'dim';
    }
  });
  const pill = $('simStatus');
  pill.textContent = status || 'idle';
  pill.className = 'pill ' + (status || '');
}

function evidence(req, obs) {
  if (!req) {
    $('simEvidence').textContent = '—';
    return;
  }
  $('simEvidence').textContent = [
    `request_id     : ${req.request_id}`,
    `device         : ${req.device_id}`,
    `status         : ${req.status}`,
    `created_ms     : ${fmt(req.created_ms)}`,
    `dispatched_ms  : ${fmt(req.dispatched_ms)}`,
    `acked_ms       : ${fmt(req.acked_ms)}`,
    `completed_ms   : ${fmt(req.completed_ms)}`,
    `observation_id : ${obs ? obs.id : '—'}`,
    `temp_c         : ${obs ? (+obs.temp_c).toFixed(2) + ' ℃' : '—'}`,
    `sample_ts_ms   : ${obs ? fmt(obs.sample_ts_ms) : '—'}`,
    `sample_seq     : ${obs ? obs.sample_seq : '—'}`,
    `boot_id        : ${obs ? obs.boot_id : '—'}`,
    `note           : ${req.note || ''}`
  ].join('\n');
}

function latestStored() {
  if (!mock.db.length) return null;
  return mock.db[mock.db.length - 1];
}

function simRefresh() {
  const r = latestStored();
  if (!r) {
    displayReading(null, '库中无记录 · 未创建 request');
    log('刷新已存数据：无记录（无 request_id）');
    return;
  }
  displayReading(r, `stored · ts=${fmt(r.ts_ms)} · seq=${r.sample_seq} · req=${r.request_id || '无'} · 未创建新 request`);
  log(`刷新已存数据：${(+r.temp_c).toFixed(2)}℃（只读库，无新 request_id）`);
}

function simulateBoardCollect(req) {
  return new Promise(resolve => {
    const steps = [];
    if (!mock.online) {
      steps.push({ d: 50, fn: () => { log(`板端离线，未 poll ${req.request_id}`); } });
      steps.push({ d: 900, fn: () => {
        req.status = 'timeout';
        req.note = '超时 ≠ 硬件故障：可能关机/弱网/未送达。旧值不能改标为本次完成。';
        setSteps('timeout');
        evidence(req, null);
        $('simReqMeta').textContent = req.note;
        log(`超时 ${req.request_id} — 刷新路径不会用旧值冒充完成`);
        resolve(null);
      }});
    } else {
      steps.push({ d: 350, fn: () => {
        req.status = 'dispatched';
        req.dispatched_ms = Date.now();
        setSteps('dispatched');
        $('simReqMeta').textContent = `dispatched · ${req.request_id}`;
        log(`板端 pull → dispatched ${req.request_id}`);
      }});
      steps.push({ d: 250, fn: () => {
        req.status = 'received';
        req.acked_ms = Date.now();
        setSteps('received');
        log(`板端 ack → received ${req.request_id}`);
      }});
      steps.push({ d: 400, fn: () => {
        // 现场新采样
        mock.temp += 0.4 + Math.random() * 0.3;
        mock.seq += 1;
        const ts = Date.now();
        const obs = {
          id: mock.db.length + 1,
          device_id: mock.device,
          ts_ms: ts,
          temp_c: +mock.temp.toFixed(2),
          sensor: 'chip_temp',
          sample_ts_ms: ts,
          sample_seq: mock.seq,
          boot_id: mock.bootId,
          request_id: req.request_id,
          received_ms: ts
        };
        mock.db.push(obs);
        // 完成条件（与服务端一致）
        const ok = obs.request_id === req.request_id
          && obs.received_ms >= req.created_ms
          && obs.sample_ts_ms >= req.created_ms - 5000;
        if (ok) {
          req.status = 'completed';
          req.completed_ms = Date.now();
          req.observation_id = obs.id;
          setSteps('completed');
          displayReading(obs, `collect · req=${req.request_id} · seq=${obs.sample_seq} · 新采集`);
          evidence(req, obs);
          $('simReqMeta').textContent = `completed · obs#${obs.id} · ${(+obs.temp_c).toFixed(2)}℃`;
          log(`采集完成 ${req.request_id} → ${(+obs.temp_c).toFixed(2)}℃ seq=${obs.sample_seq}`);
          resolve(obs);
        } else {
          req.status = 'failed';
          req.note = '完成条件未满足';
          setSteps('failed');
          evidence(req, obs);
          resolve(null);
        }
      }});
    }
    let t = 0;
    steps.forEach(s => {
      t += s.d;
      setTimeout(s.fn, t);
    });
  });
}

async function simCollect() {
  mock.online = $('simOnline').checked;
  mock.pause = $('simPause').checked;
  mock.device = $('simDevice').value;
  mock.requestSeq += 1;
  const req = {
    request_id: `req_demo_${Date.now().toString(36)}_${mock.requestSeq}`,
    device_id: mock.device,
    action: 'collect_once',
    status: 'submitted',
    created_ms: Date.now(),
    dispatched_ms: null,
    acked_ms: null,
    completed_ms: null,
    observation_id: null,
    note: ''
  };
  mock.requests.push(req);
  setSteps('submitted');
  evidence(req, null);
  $('simReqMeta').textContent = `submitted · ${req.request_id}${mock.pause ? ' · 要求暂停周期上报' : ''}`;
  log(`创建 request ${req.request_id}（这是与「刷新」的关键差别）`);
  await simulateBoardCollect(req);
}

function simTouch() {
  mock.temp += 2.5;
  log(`已改变设备状态：板端温度将升至约 ${mock.temp.toFixed(1)}℃（仅影响下一次真实采样）`);
}

function simReset() {
  seedDb();
  setSteps('');
  $('simStatus').textContent = 'idle';
  $('simStatus').className = 'pill';
  $('simReqMeta').textContent = '尚未创建 request';
  evidence(null, null);
  displayReading(null, '—');
  $('simLog').textContent = '准备就绪。先「刷新已存数据」，再「采集一次最新数据」对比。';
}

$('btnSimRefresh').addEventListener('click', simRefresh);
$('btnSimCollect').addEventListener('click', simCollect);
$('btnSimCollect2').addEventListener('click', simCollect);
$('btnSimTouch').addEventListener('click', simTouch);
$('btnSimReset').addEventListener('click', simReset);

seedDb();
simReset();

// ---------------- live week2 server ----------------
async function liveApi(path, method, body) {
  const base = $('liveBase').value.replace(/\/$/, '');
  const r = await fetch(base + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });
  return r.json();
}

function liveLog(msg) {
  const el = $('liveLog');
  const t = new Date().toLocaleTimeString();
  el.textContent = `[${t}] ${msg}\n` + el.textContent;
}

$('btnLiveRefresh').addEventListener('click', async () => {
  const dev = $('liveDevice').value.trim() || '709C';
  try {
    const j = await liveApi(`/api/latest?device=${encodeURIComponent(dev)}`);
    liveLog(`刷新已存 mode=${j.mode} temp=${j.data ? j.data.temp_c : 'null'} req=${j.data && j.data.request_id || '无'}`);
  } catch (e) {
    liveLog('刷新失败：' + e.message + '（请先启动 week2 server）');
  }
});

$('btnLiveCollect').addEventListener('click', async () => {
  const dev = $('liveDevice').value.trim() || '709C';
  try {
    const c = await liveApi('/api/collect', 'POST', { device_id: dev, sensor: 'chip_temp', pause_periodic: false });
    if (!c.ok) { liveLog('collect 失败: ' + (c.error || '')); return; }
    liveLog(`已提交 ${c.request_id}`);
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      const j = await liveApi(`/api/requests/${encodeURIComponent(c.request_id)}`);
      if (!j.ok) continue;
      liveLog(`  ${c.request_id} → ${j.data.status}` + (j.observation ? ` temp=${j.observation.temp_c}` : ''));
      if (['completed', 'failed', 'timeout'].includes(j.data.status)) break;
    }
  } catch (e) {
    liveLog('采集失败：' + e.message);
  }
});
