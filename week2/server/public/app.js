// Week2 仪表：区分「刷新已存」与「采集一次」，展示 request 证据链与状态时间线。
function deviceFromUrl() {
  return new URL(location.href).searchParams.get('device') || '709C';
}
const DEV = deviceFromUrl();
const $ = id => document.getElementById(id);
const logEl = $('log');
const lines = [];

document.getElementById('deviceLabel').textContent = DEV;

function log(msg) {
  const t = new Date().toLocaleTimeString();
  lines.unshift(`[${t}] ${msg}`);
  if (lines.length > 40) lines.pop();
  logEl.textContent = lines.join('\n') || '—';
}

function fmt(ms) {
  return ms ? new Date(ms).toLocaleTimeString() + '.' + String(ms % 1000).padStart(3, '0') : '—';
}

function setLink(ok) {
  const el = $('linkPill');
  el.textContent = ok ? '已连接' : '服务不可达';
  el.className = 'pill ' + (ok ? 'fresh' : 'old');
}

function statusClass(s) {
  if (s === 'completed') return 'fresh';
  if (s === 'failed') return 'old';
  if (s === 'timeout') return 'warn';
  return 'info';
}

function statusLabel(s) {
  return ({
    submitted: '已提交',
    dispatched: '设备已领取',
    received: '设备接收',
    completed: '完成',
    failed: '失败',
    timeout: '超时'
  })[s] || s || '—';
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function api(path, method, body) {
  const r = await fetch(path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });
  return r.json();
}

function renderTimeline(status, detail) {
  const order = ['submitted', 'dispatched', 'received'];
  const li = document.querySelectorAll('#timeline li');
  const terminal = ['completed', 'failed', 'timeout'].includes(status);
  const reached = {
    submitted: terminal || status !== 'submitted' || true,
    dispatched: terminal || ['dispatched', 'received'].includes(status),
    received: terminal || status === 'received'
  };
  // completed/failed 通常已走完前三步；timeout 看做到哪一步
  if (status === 'completed' || status === 'failed') {
    reached.submitted = reached.dispatched = reached.received = true;
  } else if (status === 'timeout') {
    // 保持已显示过的中间态不变量：至少 submitted
    reached.submitted = true;
  } else if (status === 'submitted') {
    reached.dispatched = reached.received = false;
  } else if (status === 'dispatched') {
    reached.received = false;
  }

  li.forEach((el, i) => {
    if (i >= 3) return;
    const key = order[i];
    el.className = reached[key] ? 'done' : 'dim';
  });
  const last = li[3];
  if (terminal) {
    last.className = status === 'completed' ? 'done' : status === 'failed' ? 'fail' : 'timeout';
    last.textContent = `${status} ${statusLabel(status)}${detail ? ' · ' + detail : ''}`;
  } else {
    last.className = 'dim';
    last.textContent = `进行中：${statusLabel(status)}`;
  }
  $('statusNote').textContent =
    status === 'timeout'
      ? '超时 ≠ 硬件故障：可能关机、弱网、指令未送达或仍在执行。旧值不能改标为本次完成。'
      : status === 'completed'
      ? '完成：已绑定本 request_id 的新观测（sample_ts / received_ms 不早于请求创建）。'
      : status === 'failed'
      ? '失败：设备明确回报采样/上传失败。'
      : '等待设备 poll 领取指令…';
}

function renderEvidence(req, obs) {
  const box = $('evidence');
  if (!req) {
    box.innerHTML = '<div class="empty">尚未发起采集。</div>';
    return;
  }
  const temp = obs && obs.temp_c != null ? (+obs.temp_c).toFixed(2) + ' ℃' : '—';
  const delta = obs && obs.received_ms && req.created_ms
    ? (obs.received_ms - req.created_ms) + ' ms'
    : '—';
  box.innerHTML = `
    <div class="kv">
      <b>request_id</b><span><code>${req.request_id}</code></span>
      <b>device_id</b><span>${req.device_id}</span>
      <b>action</b><span>${req.action}</span>
      <b>状态</b><span class="pill ${statusClass(req.status)}">${req.status} · ${statusLabel(req.status)}</span>
      <b>created_ms</b><span>${fmt(req.created_ms)}</span>
      <b>dispatched / acked</b><span>${fmt(req.dispatched_ms)} / ${fmt(req.acked_ms)}</span>
      <b>completed_ms</b><span>${fmt(req.completed_ms)}</span>
      <b>observation_id</b><span>${req.observation_id || '—'}</span>
      <b>sample_ts_ms</b><span>${obs && obs.sample_ts_ms ? fmt(obs.sample_ts_ms) : '—'}</span>
      <b>sample_seq</b><span>${obs && obs.sample_seq != null ? obs.sample_seq : '—'}</span>
      <b>boot_id</b><span>${obs && obs.boot_id ? obs.boot_id : '—'}</span>
      <b>回传温度</b><span>${temp}</span>
      <b>接收-创建延迟</b><span>${delta}</span>
      <b>error / reason</b><span>${esc(req.error || '—')}</span>
    </div>
    <div class="note">证据要点：只有采集会创建 <code>request_id</code>；完成时 readings 必须带同一 request_id，且采样/入库时间不早于请求创建。「刷新已存数据」不会产生这条链。</div>
  `;
  $('collectVal').textContent = temp;
  $('collectMeta').textContent = `request=${req.request_id} · ${statusLabel(req.status)}`;
}

async function refreshStored() {
  try {
    const j = await api(`/api/latest?device=${encodeURIComponent(DEV)}`);
    setLink(true);
    const d = j.data;
    if (!d) {
      $('refreshVal').textContent = '无数据';
      $('refreshMeta').textContent = '服务正常，库中暂无本组记录（无新 request）';
      log('刷新已存数据：无记录');
      return null;
    }
    const t = d.temp_c == null ? '—' : (+d.temp_c).toFixed(2) + ' ℃';
    const stale = !(d.received_ms && (Date.now() - d.received_ms) <= ONLINE_WINDOW_MS);
    $('refreshVal').textContent = t;
    $('refreshVal').className = 'val' + (stale ? ' stale' : '');
    $('refreshMeta').textContent =
      `库中最新 ts=${fmt(d.ts_ms)} · seq=${d.sample_seq ?? '—'} · req=${d.request_id || '无'} · mode=stored`
      + ` · ${ageText(d.received_ms)}前入库${stale ? '（板端已停，此为历史值）' : ''}`;
    log(`刷新已存数据：${t} ts=${d.ts_ms}（未创建 request）${stale ? ' · 历史值，板端未在上报' : ''}`);
    return d;
  } catch (e) {
    setLink(false);
    $('refreshVal').textContent = '不可达';
    log('刷新失败：' + e.message);
    return null;
  }
}

let pollTimer = null;

async function pollRequest(request_id) {
  if (pollTimer) clearInterval(pollTimer);
  const tick = async () => {
    try {
      const j = await api(`/api/requests/${encodeURIComponent(request_id)}`);
      setLink(true);
      if (!j.ok) return;
      renderTimeline(j.data.status, j.observation ? `temp=${j.observation.temp_c}` : '');
      renderEvidence(j.data, j.observation);
      if (['completed', 'failed', 'timeout'].includes(j.data.status)) {
        clearInterval(pollTimer);
        pollTimer = null;
        await loadRequests();
        if (j.data.status === 'completed' && j.observation) {
          log(`采集完成 ${request_id} → ${j.observation.temp_c}℃ seq=${j.observation.sample_seq} rid=${j.observation.id}`);
        } else if (j.data.status === 'timeout') {
          log(`采集超时 ${request_id}（≠硬件故障）`);
        } else if (j.data.status === 'failed') {
          log(`采集失败 ${request_id}: ${j.data.error}`);
        }
      }
    } catch (e) {
      setLink(false);
    }
  };
  await tick();
  pollTimer = setInterval(tick, 400);
}

async function doCollect(withPause) {
  const pause = withPause != null ? withPause : $('chkPause').checked;
  try {
    const j = await api('/api/collect', 'POST', {
      device_id: DEV,
      sensor: 'chip_temp',
      pause_periodic: pause
    });
    setLink(true);
    if (!j.ok) {
      log('采集创建失败：' + (j.error || ''));
      return;
    }
    log(`采集已提交 ${j.request_id} pause_periodic=${pause}`);
    renderTimeline('submitted', '');
    $('collectVal').textContent = '…';
    $('collectMeta').textContent = `request=${j.request_id} · submitted`;
    await pollRequest(j.request_id);
  } catch (e) {
    setLink(false);
    log('采集失败：' + e.message);
  }
}

async function loadRequests() {
  try {
    const j = await api(`/api/requests?device=${encodeURIComponent(DEV)}`);
    const tb = document.querySelector('#reqTable tbody');
    tb.innerHTML = '';
    for (const r of (j.data || []).slice(0, 12)) {
      const tr = document.createElement('tr');
      let temp = '—';
      tr.innerHTML = `
        <td><code>${r.request_id.slice(0, 16)}…</code></td>
        <td><span class="pill ${statusClass(r.status)}">${statusLabel(r.status)}</span></td>
        <td class="t-${r.request_id}">…</td>
        <td>${esc(r.error || (r.observation_id ? 'obs#' + r.observation_id : '—'))}</td>`;
      tb.appendChild(tr);
      if (r.observation_id) {
        api(`/api/requests/${encodeURIComponent(r.request_id)}`).then(detail => {
          const cell = tb.querySelector('.t-' + CSS.escape(r.request_id));
          if (cell && detail.observation && detail.observation.temp_c != null) {
            cell.textContent = (+detail.observation.temp_c).toFixed(2);
          } else if (cell) cell.textContent = '—';
        }).catch(() => {});
      } else {
        const cell = tr.querySelector(`.t-${CSS.escape ? CSS.escape(r.request_id) : r.request_id}`);
        // fallback
        const c = tr.children[2];
        if (c) c.textContent = '—';
      }
    }
  } catch (e) { /* ignore */ }
}

// ---- 板端在线判定（关键修正）----
// 旧实现拿服务端 device_flags.pause_periodic 当「在线」依据：那只是个开关状态，
// 板子拔掉/断电它也不会变，于是页面会一直显示「已连接 · 板端正在上报」——这是假的。
// 现在改为：在线 = 最近一条真实入库数据（readings / frames）的 received_ms 够新。
// 一律用服务端时钟（received_ms），避免板端 / 浏览器时钟偏差干扰。
const ONLINE_WINDOW_MS = 12000;   // 周期上报约 1s 一次，12s 内还有新数据才算在线
let lastSeenMs = null;            // 最近一次真实入库时间（服务端时钟）
let lastSeenSrc = '';             // 来自「传感数据」还是「摄像头帧」
let periodPaused = null;          // 服务端「周期上报」开关（被命令的状态，≠ 在线与否）

function ageText(ms) {
  if (ms == null) return '从未';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return s + ' 秒';
  if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h + ' 小时 ' + m + ' 分';
}

function syncConnButtons() {
  $('btnConnect').disabled = periodPaused === false;
  $('btnDisconnect').disabled = periodPaused !== false;
}

function setConnUi(online, detail) {
  const pill = $('connPill');
  pill.textContent = online ? '板端在线' : '板端离线 · 无新数据';
  pill.className = 'pill ' + (online ? 'fresh' : 'old');
  $('connDetail').textContent = detail;
  // 顶部常驻徽标：切到任何标签页都能看到板子在不在线
  const hdr = $('hdrConn');
  if (hdr) {
    hdr.textContent = online ? '板端在线' : '板端离线';
    hdr.className = 'pill ' + (online ? 'fresh' : 'old');
  }
  document.body.classList.toggle('disconnected', !online);
  syncConnButtons();
}

function setPeriodUi(paused) {
  periodPaused = paused;
  const el = $('periodPill');
  if (el) {
    el.textContent = paused === null ? '周期上报 —' : (paused ? '周期上报 已暂停' : '周期上报 开启');
    el.className = 'pill ' + (paused === null ? '' : (paused ? 'warn' : 'fresh'));
  }
  syncConnButtons();
}

async function loadConnState() {
  // 1) 服务端「周期上报」开关（只代表开关状态，不代表板子在不在线）
  try {
    const j = await api(`/api/pause/${encodeURIComponent(DEV)}`);
    setPeriodUi(!!j.pause_periodic);
  } catch (e) { setPeriodUi(null); }

  // 2) 真实在线判定：最近一条 readings / frames 的入库时间
  try {
    const [latest, frames] = await Promise.all([
      api(`/api/latest?device=${encodeURIComponent(DEV)}`),
      api('/api/frames')
    ]);
    const a = latest && latest.data ? latest.data.received_ms : null;
    const fr = ((frames && frames.data) || []).find(x => x.device_id === DEV);
    const b = fr ? fr.received_ms : null;
    lastSeenMs = Math.max(a || 0, b || 0) || null;
    lastSeenSrc = (b && b >= (a || 0)) ? '摄像头帧' : '传感数据';

    if (lastSeenMs == null) {
      setConnUi(false, '库中没有任何本设备的记录');
      return;
    }
    const age = Date.now() - lastSeenMs;
    if (age <= ONLINE_WINDOW_MS) {
      setConnUi(true, `最近入库 ${ageText(lastSeenMs)}前（${lastSeenSrc}）· 板端正在上报`);
    } else {
      setConnUi(false, `最近入库 ${fmt(lastSeenMs)}（${ageText(lastSeenMs)}前，${lastSeenSrc}）· 之后没有新数据`);
    }
  } catch (e) {
    setConnUi(false, '无法读取设备数据（服务不可达？）');
  }
}

// 「连接 / 断连」只切换板端周期上报开关；它不会让已经拔掉的板子变回在线。
async function setConnected(connected) {
  try {
    await api('/api/pause', 'POST', { device_id: DEV, paused: !connected });
    setPeriodUi(!connected);
    log(connected
      ? '【周期上报】已开启 pause_periodic=false（注意：开关 ≠ 板端在线）'
      : '【周期上报】已暂停 pause_periodic=true');
    await loadConnState();
  } catch (e) {
    log('周期上报开关切换失败：' + e.message);
  }
}

$('btnConnect').addEventListener('click', () => setConnected(true));
$('btnDisconnect').addEventListener('click', () => setConnected(false));
$('btnRefresh').addEventListener('click', refreshStored);
$('btnCollect').addEventListener('click', () => doCollect(false));
$('btnCollectPause').addEventListener('click', () => doCollect(true));
$('btnUnpause').addEventListener('click', () => setConnected(true));

async function boot() {
  await loadConnState();
  await refreshStored();
  await loadRequests();
  log('仪表就绪。可用「断连/连接」控制板端是否上报数据。');
}

// ---- 摄像头：MJPEG 流 / 快照轮询 ----
const CAM_IMG = $('camImg');
const CAM_EMPTY = $('camEmpty');
let camMode = 'mjpeg';
let camLastTs = null;

function setCamState(text, cls) {
  const el = $('camState');
  el.textContent = text;
  el.className = 'pill ' + (cls || '');
}

function applyCamMjpeg() {
  camMode = 'mjpeg';
  CAM_IMG.src = `/api/mjpeg/${encodeURIComponent(DEV)}?t=${Date.now()}`;
  CAM_IMG.hidden = false;
  CAM_EMPTY.hidden = true;
  setCamState('MJPEG · 正在接收', 'info');
  $('camMeta').textContent = `GET /api/mjpeg/${DEV} · 浏览器原生 multipart 播放`;
}

// MJPEG 模式下用 /api/frames 刷新「是否在动 / FPS」，避免一直显示「连接中」
let camFpsLastN = null;
let camFpsLastT = 0;
async function camStatusTick() {
  if (camMode !== 'mjpeg') return;
  try {
    const list = ((await (await fetch('/api/frames', { cache: 'no-store' })).json()).data) || [];
    const row = list.find(x => x.device_id === DEV) || list[0];
    if (!row) {
      setCamState('无帧 · 等板端上报', 'old');
      return;
    }
    const now = Date.now();
    let fpsText = '';
    if (camFpsLastN != null && now > camFpsLastT) {
      const dt = (now - camFpsLastT) / 1000;
      const dn = row.n - camFpsLastN;
      if (dt > 0 && dn >= 0) {
        const fps = Math.round((dn / dt) * 10) / 10;
        fpsText = ` · ${fps} FPS`;
      }
    }
    camFpsLastN = row.n;
    camFpsLastT = now;
    const age = (Date.now() - row.received_ms) / 1000;
    if (age < 2) setCamState(`MJPEG 实时${fpsText}`, 'fresh');
    else if (age < 8) setCamState(`MJPEG 稍慢${fpsText} · ${(age).toFixed(0)}s`, 'warn');
    else setCamState(`画面停更${fpsText}`, 'old');
    $('camMeta').textContent =
      `帧 #${row.n} · ${row.bytes}B · 板端 ts=${row.ts_ms} · 入库 ${fmt(row.received_ms)}`;
  } catch (e) {
    setCamState('服务不可达', 'old');
  }
}

async function applyCamPoll() {
  camMode = 'poll';
  try {
    const list = ((await (await fetch('/api/frames', { cache: 'no-store' })).json()).data) || [];
    const row = list.find(x => x.device_id === DEV) || list[0];
    if (!row) {
      CAM_IMG.hidden = true;
      CAM_EMPTY.hidden = false;
      CAM_EMPTY.textContent = '还没有帧（板端 camera_task 需 POST /api/frame）';
      setCamState('无帧', 'old');
      return;
    }
    if (row.n !== camLastTs) {
      camLastTs = row.n;
      CAM_IMG.src = `/api/frame/${encodeURIComponent(row.device_id)}?n=${row.n}&t=${row.ts_ms}`;
      CAM_IMG.hidden = false;
      CAM_EMPTY.hidden = true;
    }
    setCamState(`帧 #${row.n} · ${row.bytes}B`, 'fresh');
    $('camMeta').textContent = `设备 ${row.device_id} · ts=${row.ts_ms} · received=${row.received_ms}`;
  } catch (e) {
    setCamState('服务器不可达', 'old');
  }
}

$('btnCamMjpeg').addEventListener('click', applyCamMjpeg);
$('btnCamPoll').addEventListener('click', applyCamPoll);

boot();
setInterval(refreshStored, 5000);
setInterval(loadRequests, 2000);
setInterval(loadConnState, 3000);
applyCamMjpeg();
setInterval(() => { if (camMode === 'poll') applyCamPoll(); else camStatusTick(); }, 500);
camStatusTick();

/* ═════════════════ Week3 · 求助闭环（按键触发与物理反馈）═════════════════
   强制规则（week3/README）：
     1) 本地反馈必须先于任何 fetch 点亮，与网络解耦；
     2) 没拿到服务端 received_ms 证据前，不得渲染「远端已接收」；
     3) 没有 response_kind，不得渲染「已回应」。
   复用本文件既有的 $ / api / esc / fmt，保证与 Week2 组件规范一致。 */

const HELP_KIND_LABEL = { ack: '知道了', calling: '正在过来', message: '回复消息', help: '立即帮忙' };
const HELP_STATUS_LABEL = { remote_received: '待处理', viewer_responded: '已回应', cancelled: '已取消', expired: '已超时' };
const HELP_STATUS_PILL = { remote_received: 'warn', viewer_responded: 'fresh', cancelled: 'old', expired: '' };

// 求助区块的「当前设备」：默认跟随仪表盘 ?device=；改佩戴者端设备号时收件箱一起跟
let helpDev = DEV;

/* ------------------------------- 佩戴者端 ------------------------------- */

const wLogEl = $('wLog');
const wLines = [];
function wLog(msg) {
  const d = new Date();
  const ts = d.toLocaleTimeString() + '.' + String(d.getMilliseconds()).padStart(3, '0');
  wLines.unshift(ts + ' ' + msg);
  if (wLines.length > 60) wLines.pop();
  wLogEl.textContent = wLines.join('\n') || '—';
}

const wearer = {
  request_id: null, local_ms: 0, remote_ms: 0, responded_ms: 0,
  cancelled_ms: 0, expired_ms: 0,
  response_kind: null, responded_by: null, response_text: null, cancelled_by: null,
  phase: 'idle' // idle | local_confirmed | remote_received | viewer_responded | cancelled | expired
};
let wBeeped = false;

const wOffline = () => $('wOffline').checked;

// 蜂鸣属于「本地反馈」，必须在任何网络动作之前 / 独立于网络发生
let audioCtx = null;
function beep(freq, ms) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.value = 0.18;
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.start();
    setTimeout(() => { gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.05); }, Math.max(1, ms - 30));
    setTimeout(() => { osc.stop(); }, ms + 20);
  } catch (e) { /* 浏览器可能禁止自动播放，忽略 */ }
}
function beepAlert() { beep(880, 90); setTimeout(() => beep(1170, 140), 110); }
function beepOk() { beep(660, 80); }

function renderWearer() {
  const label = $('wStLabel');
  const detail = $('wStDetail');
  const tsEl = $('wStTs');
  const btn = $('helpBtn');
  const led = c => `<span class="led${c ? ' ' + c : ''}"></span>`;
  label.className = 'st';
  btn.classList.remove('fired', 'offline-only');

  switch (wearer.phase) {
    case 'idle':
      label.innerHTML = led() + '待机';
      label.classList.add('local-only');
      detail.textContent = '等待按下 HELP 按钮';
      tsEl.textContent = '';
      $('wCancel').disabled = true;
      break;

    case 'local_confirmed':
      label.innerHTML = led('local') + '本地已确认';
      label.classList.add('local-confirmed');
      detail.textContent = wOffline()
        ? '按键已触发，本地反馈已点亮。因处于离线模式，不会尝试联系远端。'
        : '按键已触发，本地反馈已点亮。正在尝试把事件送达服务端…';
      tsEl.textContent = '本地时间戳：' + new Date(wearer.local_ms).toLocaleString();
      btn.classList.add(wOffline() ? 'offline-only' : 'fired');
      $('wCancel').disabled = true;
      break;

    case 'remote_received':
      label.innerHTML = led('remote') + '远端已接收';
      label.classList.add('remote-received');
      detail.textContent =
        `request_id: ${wearer.request_id}\n求助已落到教学接收端，正在等待查看者处理。\n` +
        `服务端响应延迟：${wearer.remote_ms - wearer.local_ms}ms`;
      tsEl.textContent = `received_ms=${wearer.remote_ms}  (${new Date(wearer.remote_ms).toLocaleTimeString()})`;
      btn.classList.add('fired');
      $('wCancel').disabled = false;
      break;

    case 'viewer_responded':
      label.innerHTML = led('viewer') + '查看者已回应';
      label.classList.add('viewer-responded');
      detail.textContent =
        `${wearer.responded_by || 'viewer'} 选择了 ${wearer.response_kind}。` +
        (wearer.response_text ? `\n回复：「${wearer.response_text}」` : '') +
        `\n从求助到回应：${wearer.responded_ms - wearer.remote_ms}ms`;
      tsEl.textContent = `responded_ms=${wearer.responded_ms}`;
      btn.classList.add('fired');
      $('wCancel').disabled = true;
      if (!wBeeped) { wBeeped = true; beepOk(); }   // 只在首次进入该状态时响一次
      break;

    case 'cancelled':
      label.innerHTML = led() + '已取消';
      label.classList.add('cancelled');
      detail.textContent = `取消方：${wearer.cancelled_by || '—'}`;
      tsEl.textContent = `cancelled_ms=${wearer.cancelled_ms}`;
      $('wCancel').disabled = true;
      break;

    case 'expired':
      label.innerHTML = led() + '已超时';
      label.classList.add('expired');
      detail.textContent = '教学接收端未在限定窗口内收到查看者回应。';
      tsEl.textContent = `expired_ms=${wearer.expired_ms}`;
      $('wCancel').disabled = true;
      break;
  }
}

async function fireHelp() {
  if (wearer.phase !== 'idle') return;
  const device_id = ($('wDevice').value || '').trim();
  const source = $('wSource').value;
  if (!device_id) { wLog('[err] device_id 必填'); return; }
  helpDev = device_id;

  // 1) 本地反馈立即点亮（必须在任何 fetch 之前）
  wearer.phase = 'local_confirmed';
  wearer.local_ms = Date.now();
  wBeeped = false;
  renderWearer();
  beepAlert();
  wLog(`[local] 本地反馈已点亮 @ ${wearer.local_ms}`);

  // 2) 离线模式：到此为止，不再尝试 fetch
  if (wOffline()) {
    wLog('[net ] 离线模式，跳过 POST /api/help/trigger');
    return;
  }

  // 3) 尝试送达远端
  try {
    const j = await api('/api/help/trigger', 'POST', { device_id, source });
    if (!j || !j.ok || !j.received_ms) {
      // 仅本地确认 → 不得显示「远端已接收」
      wLog(`[net ] trigger 失败：${JSON.stringify(j)}`);
      return;
    }
    wearer.request_id = j.request_id;
    wearer.remote_ms = j.received_ms;
    wearer.phase = 'remote_received';
    renderWearer();
    wLog(`[net ] 远端已接收：${j.request_id}  received_ms=${j.received_ms}`);
    renderHelpList();
    startWPoll();
  } catch (e) {
    // 仍保持本地确认状态，不得渲染为远端已接收
    wLog(`[net ] trigger 网络错误：${e && e.message}；保留本地确认`);
  }
}

let wPollTimer = null;
let wLastKnown = 0;
function stopWPoll() { if (wPollTimer) { clearInterval(wPollTimer); wPollTimer = null; } }
function startWPoll() {
  stopWPoll();
  wLastKnown = wearer.remote_ms;
  wPollTimer = setInterval(wPollOnce, 2000);
  wPollOnce();
}

async function wPollOnce() {
  if (!wearer.request_id) { stopWPoll(); return; }
  try {
    const j = await api(`/api/help/${encodeURIComponent(wearer.request_id)}/poll?since_ms=${wLastKnown}`);
    if (!j || !j.ok || !j.data) return;
    const d = j.data;
    wearer.cancelled_ms = d.cancelled_ms || 0;
    wearer.responded_ms = d.responded_ms || 0;
    wearer.expired_ms = d.expired_ms || 0;
    wearer.response_kind = d.response_kind || null;
    wearer.responded_by = d.responded_by || null;
    wearer.response_text = d.response_text || null;
    wearer.cancelled_by = d.cancelled_by || null;

    const latest = Math.max(wearer.responded_ms, wearer.cancelled_ms, wearer.expired_ms);
    if (latest <= wLastKnown) return;
    wLastKnown = latest;

    // 规则 3：没有 response_kind 不得渲染为「已回应」
    if (wearer.responded_ms && wearer.response_kind && wearer.phase !== 'viewer_responded') {
      wearer.phase = 'viewer_responded';
      renderWearer();
      wLog(`[net ] 查看者回应：${wearer.response_kind}`);
      stopWPoll();
    } else if (wearer.cancelled_ms && wearer.phase !== 'cancelled') {
      wearer.phase = 'cancelled';
      renderWearer();
      wLog(`[net ] 远端取消：cancelled_by=${wearer.cancelled_by}`);
      stopWPoll();
    } else if (wearer.expired_ms && wearer.phase !== 'expired') {
      wearer.phase = 'expired';
      renderWearer();
      wLog('[net ] 已超时');
      stopWPoll();
    }
  } catch (e) {
    // 网络抖动：仅保留现有证据，不抹掉「远端已接收」
    wLog(`[net ] poll 抖动：${e && e.message}；保留远端证据`);
  }
}

/* ------------------------------- 查看者端 ------------------------------- */

const hListEl = $('hList');

async function fetchHelpList() {
  const status = $('hStatus').value;
  const q = status
    ? `/api/help/list?device=${encodeURIComponent(helpDev)}&status=${encodeURIComponent(status)}&limit=40`
    : `/api/help/list?device=${encodeURIComponent(helpDev)}&limit=40`;
  const j = await api(q);
  return (j && j.data) || [];
}

function helpCard(row) {
  const pending = row.status === 'remote_received';
  const el = document.createElement('div');
  el.className = 'help-item' + (pending ? ' pending' : '');

  const head = document.createElement('div');
  head.className = 'hi-head';
  head.innerHTML =
    `<code>${esc(row.request_id)}</code>` +
    `<span class="pill ${HELP_STATUS_PILL[row.status] || ''}">${HELP_STATUS_LABEL[row.status] || esc(row.status)}</span>` +
    `<span class="meta" style="margin:0">${esc(row.source || 'web_sim')} · ${fmt(row.created_ms)}</span>`;
  el.appendChild(head);

  const ev = document.createElement('div');
  ev.className = 'hi-ev';
  ev.innerHTML = [
    ['已送达', row.created_ms],
    ['已回应', row.responded_ms],
    ['已取消', row.cancelled_ms],
    ['已超时', row.expired_ms]
  ].map(([label, ms]) => `<span class="${ms ? 'on' : 'off'}">${label} ${ms ? fmt(ms) : '—'}</span>`).join('');
  el.appendChild(ev);

  if (row.status === 'viewer_responded') {
    const d = document.createElement('div');
    d.className = 'hi-detail';
    d.innerHTML =
      `<b>${esc(row.responded_by || 'viewer')}</b> 选择了 <b>${esc(HELP_KIND_LABEL[row.response_kind] || row.response_kind)}</b>` +
      (row.response_text ? ` · 「${esc(row.response_text)}」` : '') +
      ` · <span class="meta" style="margin:0">${fmt(row.responded_ms)}（+${row.responded_ms - row.created_ms}ms）</span>`;
    el.appendChild(d);
  } else if (row.status === 'cancelled') {
    const d = document.createElement('div');
    d.className = 'hi-detail';
    d.innerHTML = `由 <b>${esc(row.cancelled_by || '—')}</b> 取消 · ${fmt(row.cancelled_ms)}`;
    el.appendChild(d);
  } else if (row.status === 'expired') {
    const d = document.createElement('div');
    d.className = 'hi-detail';
    d.innerHTML = `超时 ${fmt(row.expired_ms)} · 可能是查看者未处理，或设备已离开`;
    el.appendChild(d);
  }

  const actions = document.createElement('div');
  actions.className = 'btn-row';
  actions.innerHTML =
    `<button class="btn primary act-r" data-kind="ack">知道了</button>` +
    `<button class="btn act-r" data-kind="calling">正在过来</button>` +
    `<button class="btn act-r" data-kind="help">立即帮忙</button>` +
    `<button class="btn act-msg">回复消息</button>` +
    `<button class="btn danger act-cancel">取消</button>`;
  el.appendChild(actions);

  const msgRow = document.createElement('div');
  msgRow.className = 'msg-row';
  msgRow.hidden = true;
  msgRow.innerHTML =
    `<input type="text" placeholder="输入回复内容（最多 500 字）">` +
    `<button class="btn primary msg-send">发送</button>` +
    `<button class="btn msg-cancel">取消</button>`;
  el.appendChild(msgRow);

  actions.querySelectorAll('button').forEach(b => { b.disabled = !pending; });
  actions.querySelectorAll('button.act-r').forEach(b => {
    b.onclick = () => doHelpRespond(row.request_id, b.dataset.kind, null);
  });
  actions.querySelector('.act-msg').onclick = () => { msgRow.hidden = !msgRow.hidden; };
  actions.querySelector('.act-cancel').onclick = () => doHelpCancel(row.request_id);
  msgRow.querySelector('.msg-send').onclick = () => {
    const t = msgRow.querySelector('input').value.trim();
    if (!t) { msgRow.querySelector('input').focus(); return; }
    doHelpRespond(row.request_id, 'message', t);
  };
  msgRow.querySelector('.msg-cancel').onclick = () => { msgRow.hidden = true; };

  return el;
}

async function doHelpRespond(request_id, kind, text) {
  try {
    const j = await api('/api/help/respond', 'POST', { request_id, kind, text, responded_by: 'instructor' });
    if (!j || !j.ok) alert('回应失败：' + JSON.stringify(j));
    await renderHelpList();
  } catch (e) {
    alert('回应异常：' + e.message);
  }
}

async function doHelpCancel(request_id) {
  if (!confirm('取消这条求助？')) return;
  try {
    const j = await api('/api/help/cancel', 'POST', { request_id, cancelled_by: 'viewer' });
    if (!j || !j.ok) alert('取消失败：' + JSON.stringify(j));
    await renderHelpList();
  } catch (e) {
    alert('取消异常：' + e.message);
  }
}

async function renderHelpList() {
  try {
    const rows = await fetchHelpList();
    $('hCounter').textContent = rows.length + ' 条';
    if (!rows.length) {
      hListEl.innerHTML = '<div class="empty">暂无求助记录</div>';
      return;
    }
    hListEl.innerHTML = '';
    rows.forEach(r => hListEl.appendChild(helpCard(r)));
  } catch (e) {
    hListEl.innerHTML = '<div class="empty">服务不可达</div>';
  }
}

/* -------------------------------- 接线 --------------------------------- */

$('helpBtn').addEventListener('click', fireHelp);
$('wBeep').addEventListener('click', beepAlert);
$('wOffline').addEventListener('change', () => {
  const off = wOffline();
  $('wNet').textContent = off ? '离线' : '在线';
  $('wNet').className = 'pill ' + (off ? 'warn' : 'fresh');
  if (wearer.phase === 'local_confirmed') renderWearer();
});
$('wDevice').addEventListener('change', () => {
  helpDev = ($('wDevice').value || '').trim() || DEV;
  renderHelpList();
});
$('hStatus').addEventListener('change', renderHelpList);
$('hRefresh').addEventListener('click', renderHelpList);
$('wReset').addEventListener('click', () => {
  stopWPoll();
  for (const k of Object.keys(wearer)) wearer[k] = null;
  wearer.local_ms = wearer.remote_ms = wearer.responded_ms = wearer.cancelled_ms = wearer.expired_ms = 0;
  wearer.phase = 'idle';
  wBeeped = false;
  renderWearer();
  wLog('[local] 重置本地状态');
});
$('wCancel').addEventListener('click', async () => {
  if (!wearer.request_id) return;
  try {
    const j = await api('/api/help/cancel', 'POST', { request_id: wearer.request_id, cancelled_by: 'wearer' });
    if (!j || !j.ok) { wLog(`[net ] cancel 失败：${JSON.stringify(j)}`); return; }
    wearer.cancelled_ms = Date.now();
    wearer.cancelled_by = 'wearer';
    wearer.phase = 'cancelled';
    renderWearer();
    stopWPoll();
    wLog('[local] 佩戴者主动取消');
    renderHelpList();
  } catch (e) {
    wLog(`[net ] cancel 异常：${e && e.message}`);
  }
});

$('wDevice').value = DEV;
helpDev = DEV;
renderWearer();
renderHelpList();
// 自动刷新收件箱；但正在输入回复时跳过，避免把用户输入冲掉
const helpMsgOpen = () => [...hListEl.querySelectorAll('.msg-row')].some(r => !r.hidden);
setInterval(() => { if (!helpMsgOpen()) renderHelpList(); }, 3000);

/* ═══════════════════ 标签页切换（单页多视图）═══════════════════
   原来「一页滚到底」拆成 5 个面板，只有当前面板可见。
   当前标签写进 URL hash，刷新 / 分享链接后停在同一个标签。
   兼容两种 hash：`#collect`（标签名）与 `#help`（面板内某 section 的 id，
   会先切到它所在的标签再滚过去），这样旧书签依然能用。 */

const TAB_DEFAULT = 'monitor';
const tabBtns = [...document.querySelectorAll('.tab')];
const tabPanels = [...document.querySelectorAll('.tab-panel')];

function activateTab(key, opts) {
  const btn = tabBtns.find(b => b.dataset.panel === key) || tabBtns[0];
  if (!btn) return;
  const panel = document.getElementById('panel-' + btn.dataset.panel);
  if (!panel) return;

  tabBtns.forEach(b => {
    const on = b === btn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  tabPanels.forEach(p => { p.hidden = p !== panel; });

  // replaceState 而非改 location.hash：避免每次切换都塞一条浏览器历史
  if (!(opts && opts.silent)) history.replaceState(null, '', '#' + btn.dataset.panel);

  // 摄像头标签：切回来时重拉一次 MJPEG（隐藏期间流可能已被浏览器掐断）
  if (btn.dataset.panel === 'camera' && camMode === 'mjpeg') applyCamMjpeg();

  if (opts && opts.scroll) window.scrollTo({ top: 0, behavior: 'smooth' });
}

tabBtns.forEach(b => {
  b.addEventListener('click', () => activateTab(b.dataset.panel, { scroll: true }));
});

function activateFromHash() {
  const h = decodeURIComponent(location.hash.replace(/^#/, ''));
  if (!h) return activateTab(TAB_DEFAULT, { silent: true });
  if (tabBtns.some(b => b.dataset.panel === h)) return activateTab(h, { silent: true });
  // 旧书签可能指向面板内的 section id（如 #help / #verify / #states）
  const el = document.getElementById(h);
  const panel = el && el.closest ? el.closest('.tab-panel') : null;
  if (panel) {
    activateTab(panel.dataset.panel, { silent: true });
    el.scrollIntoView({ block: 'start' });
    return;
  }
  activateTab(TAB_DEFAULT, { silent: true });
}

window.addEventListener('hashchange', activateFromHash);
activateFromHash();

// ══════════ 三轴加速度 · 实时曲线与板态 ══════════
// 数据全部来自服务端真实入库的 readings.ax/ay/az（板载 QMA7981）。
// 没有三轴数据时明确显示「未上报」，绝不编造曲线 —— 板子拔掉就停在那里。

const IMU = {
  canvas: $('imuChart'),
  empty: $('imuEmpty'),
  live: $('imuLive'),
  samples: [],
  clearAfter: 0,      // 「清空曲线」后只显示比这个时间新的样本
  timer: null
};

const IMU_STATE = {
  static:   { label: '静止', cls: 'fresh' },
  moving:   { label: '运动', cls: 'warn' },
  tilt:     { label: '倾斜', cls: 'info' },
  freefall: { label: '跌落', cls: 'old' },
  nodata:   { label: '无数据', cls: '' }
};

function imuMag(s) {
  return Math.sqrt(s.ax * s.ax + s.ay * s.ay + s.az * s.az);
}

/* 板态判定（阈值即界面上写的那套，可解释、可复算）：
     跌落 —— 合量 |a| 掉到 0.4g 以下（近自由落体）
     运动 —— 窗口内 |a| 波动大（峰峰值 > 0.30g 或标准差 > 0.08g）
     倾斜 —— 静止，但没有哪个轴的 |分量| 接近 1g（重力方向不贴轴 → 板子斜着）
     静止 —— 其余
   注意：|a| 与朝向无关（平放/侧放都 ≈1g），所以「倾斜」只能靠重力方向判，
   不能靠合量大小判。 */
function imuClassify(win) {
  if (!win.length) return 'nodata';
  const mags = win.map(imuMag);
  if (mags[mags.length - 1] < 0.4 || Math.min.apply(null, mags) < 0.35) return 'freefall';
  const mean = mags.reduce((a, b) => a + b, 0) / mags.length;
  const sd = Math.sqrt(mags.reduce((a, b) => a + (b - mean) * (b - mean), 0) / mags.length);
  const p2p = Math.max.apply(null, mags) - Math.min.apply(null, mags);
  if (p2p > 0.30 || sd > 0.08) return 'moving';
  const last = win[win.length - 1];
  const maxAxis = Math.max(Math.abs(last.ax), Math.abs(last.ay), Math.abs(last.az));
  if (maxAxis < 0.85) return 'tilt';
  return 'static';
}

function imuSetState(key, extra) {
  const st = IMU_STATE[key] || IMU_STATE.nodata;
  const el = $('imuState');
  if (!el) return;
  el.textContent = st.label;
  el.className = 'pill ' + st.cls;
  const m = $('imuStateMeta');
  if (m) m.textContent = extra || '';
}

function imuDraw() {
  const cv = IMU.canvas;
  if (!cv) return;
  const cssW = cv.clientWidth || 0;
  if (cssW <= 0) return;            // 面板隐藏时宽度为 0，跳过（下次 tick 再画）
  const cssH = 260;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const padL = 44, padR = 10, padT = 12, padB = 22;
  const plotW = cssW - padL - padR, plotH = cssH - padT - padB;
  const rows = IMU.samples;

  // y 轴：以 0 为中心对称，至少 ±1.2g
  let amp = 1.2;
  rows.forEach(s => {
    amp = Math.max(amp, Math.abs(s.ax), Math.abs(s.ay), Math.abs(s.az));
  });
  amp = Math.ceil(amp * 10) / 10;

  const yOf = v => padT + plotH / 2 - (v / amp) * (plotH / 2);
  const n = rows.length;
  const xOf = i => padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW);

  // 网格 + 刻度
  ctx.font = '11px system-ui,sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const v of [amp, amp / 2, 0, -amp / 2, -amp]) {
    const y = Math.round(yOf(v)) + 0.5;
    ctx.strokeStyle = (v === 0) ? '#d7dbe2' : '#eef0f4';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillStyle = '#9aa1ab';
    ctx.fillText(v.toFixed(1), padL - 6, y);
  }
  // ±1g 参考线（静止时的合量基准）
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = '#cfd6e4';
  for (const v of [1, -1]) {
    if (Math.abs(v) > amp) continue;
    const y = Math.round(yOf(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
  }
  ctx.restore();

  if (!n) return;

  // 三条曲线
  const series = [['ax', '#d9480f'], ['ay', '#0b7a2f'], ['az', '#0b5cad']];
  ctx.lineWidth = 1.8;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const pair of series) {
    const k = pair[0], color = pair[1];
    ctx.strokeStyle = color;
    ctx.beginPath();
    rows.forEach((s, i) => {
      const x = xOf(i), y = yOf(s[k] == null ? 0 : s[k]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
}

function imuRender() {
  if (!IMU.canvas) return;
  let rows = IMU.samples;
  if (IMU.clearAfter) rows = rows.filter(r => (+r.received_ms || 0) > IMU.clearAfter);

  const has = rows.length > 0;
  if (IMU.empty) IMU.empty.hidden = has;

  const fmtG = v => (v == null ? '—' : (v >= 0 ? '+' : '') + (+v).toFixed(3));
  const last = has ? rows[rows.length - 1] : null;

  $('imuAx').textContent = last ? fmtG(last.ax) : '—';
  $('imuAy').textContent = last ? fmtG(last.ay) : '—';
  $('imuAz').textContent = last ? fmtG(last.az) : '—';

  const metaEl = $('imuMeta');
  if (!has) {
    imuSetState('nodata', '还没有收到三轴数据');
    if (metaEl) metaEl.textContent = '等待板端上报三轴数据…';
    imuDraw();
    return;
  }

  // 板态用最近 12 个样本判定
  const win = rows.slice(-12);
  const key = imuClassify(win);
  const mags = win.map(imuMag);
  const mag = mags[mags.length - 1];
  const ageMs = Date.now() - (+last.received_ms || 0);
  const stale = ageMs > ONLINE_WINDOW_MS;

  const chip = (last.who_am_i == null)
    ? ''
    : ` · 芯片 ID 0x${Number(last.who_am_i).toString(16).toUpperCase()}`;

  if (stale) {
    imuSetState('nodata', `板端离线 · 曲线停在最后一次上报（${ageText(last.received_ms)}前）`);
  } else {
    imuSetState(key, `合量 |a| = ${mag.toFixed(3)} g · 最近 ${win.length} 点判定${chip}`);
  }

  if (metaEl) {
    metaEl.textContent =
      `${rows.length} 个样本 · 最新 ${fmt(last.received_ms)}` +
      (last.sensor ? ` · sensor=${last.sensor}` : '') +
      (stale ? ' · 已停止更新' : ' · 实时更新中');
  }
  imuDraw();
}

async function imuTick() {
  if (!IMU.canvas) return;
  try {
    const j = await api(`/api/readings/history?device=${encodeURIComponent(DEV)}&limit=180`);
    if (j && Array.isArray(j.data)) IMU.samples = j.data;
  } catch (e) {
    // 服务不可达 / 接口异常：保留上一次画面，绝不伪造数据
  }
  // 无论成功失败都渲染一次：拉不到数据时至少要明确显示「未上报」，
  // 而不是把初始占位符一直留在页面上。
  imuRender();
}

function imuSetLive(on) {
  if (IMU.timer) { clearInterval(IMU.timer); IMU.timer = null; }
  if (on) IMU.timer = setInterval(imuTick, 1000);
}

if (IMU.canvas) {
  if (IMU.live) IMU.live.addEventListener('change', () => imuSetLive(IMU.live.checked));
  const clr = $('imuClear');
  if (clr) clr.addEventListener('click', () => {
    IMU.clearAfter = Date.now();
    imuRender();
    log('已清空三轴曲线（只显示此后的新样本）');
  });
  // 切回「实时监控」标签时补画一次（隐藏期间画布宽度为 0）
  tabBtns.forEach(b => b.addEventListener('click', () => {
    if (b.dataset.panel === 'monitor') setTimeout(imuDraw, 30);
  }));
  window.addEventListener('resize', imuDraw);

  imuTick();
  imuSetLive(true);
}
