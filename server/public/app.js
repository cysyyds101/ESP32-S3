// 每秒拉 /api/latest；每 5 秒拉 /api/series 并画 az 曲线、填表。
// 姿态 roll/pitch 由 ax/ay/az 在浏览器端计算（仅 IMU 数据时有意义）。
function deviceFromUrl() {
  return new URL(location.href).searchParams.get('device') || '';
}
const DEV  = deviceFromUrl();
const $    = id => document.getElementById(id);
const TB   = document.querySelector('#tbl tbody');
const ST   = $('status');
const LINK = $('linkPill');
const DETAIL = $('linkDetail');
const ALERT = $('alertBox');
const ALERT_TEXT = $('alertText');
const BTN = $('btnRefresh');
const DIAG = $('diagBox');
const CANVAS = $('azChart');

let lastServerOkAt = 0;
let alertDismissed = false;
let refreshing = false;
let lastDiag = null;
let lastMeta = null;
let azPoints = []; // {t, v}

document.getElementById('deviceLabel').textContent = DEV || '全部（未指定 device）';

function setLink(state, text) {
  LINK.textContent = state;
  LINK.className = 'pill ' + (
    state === '已连接' ? 'fresh' :
    state === '数据停更' || state === '信号较弱' ? 'warn' : 'old'
  );
  DETAIL.textContent = text;
  const needBtn = state !== '已连接';
  BTN.hidden = !needBtn;
  if (!needBtn) {
    alertDismissed = false;
    ALERT.classList.remove('show');
  } else if (!alertDismissed && !refreshing) {
    ALERT_TEXT.textContent =
      state === '服务器不可达'
        ? '无法访问接收服务。请在电脑上运行 server.js，然后点「立即刷新」。'
        : state === '无数据'
        ? '服务在线，但库里还没有本组数据。检查板子后点「立即刷新」。'
        : `服务在线，设备最近没有新上报。${text}。点「立即刷新」再试。`;
    ALERT.classList.add('show');
  }
  if (state === '已连接') DIAG.open = false;
}

function fmtTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString();
}

function fmtRssi(v) {
  if (v == null || v === '') return '—';
  const n = +v;
  if (n === 0) return '—';
  const grade = n >= -55 ? '优' : n >= -70 ? '良' : n >= -80 ? '弱' : '很差';
  return `${n} dBm（${grade}）`;
}

function fmtWho(v) {
  if (v == null || v === '') return '未检测';
  const n = +v;
  if (n < 0) return '未使用（片内温度）';
  return `0x${n.toString(16).padStart(2, '0').toUpperCase()}${n === 0x68 ? '（MPU6050 OK）' : ''}`;
}

function computeAttitude(ax, ay, az) {
  // roll = atan2(ay, az); pitch = atan2(-ax, sqrt(ay^2+az^2))
  const toDeg = 180 / Math.PI;
  const roll = Math.atan2(ay, az) * toDeg;
  const pitch = Math.atan2(-ax, Math.sqrt(ay * ay + az * az)) * toDeg;
  return { roll, pitch };
}

function classifyMotion(d) {
  if (d.sensor !== 'mpu6050' || d.az == null) return null;
  const ax = +d.ax, ay = +d.ay, az = +d.az;
  const gx = +d.gx, gy = +d.gy, gz = +d.gz;
  const gyro = Math.sqrt(gx * gx + gy * gy + gz * gz);
  const tiltMag = Math.sqrt(ax * ax + ay * ay);
  if (gyro > 25) return { key: 'rot', label: '旋转', cls: 'info' };
  if (Math.abs(az - 9.80665) > 2.0 || tiltMag > 3.5) return { key: 'tilt', label: '倾斜', cls: 'warn' };
  if (gyro < 8 && tiltMag < 1.2 && Math.abs(az - 9.80665) < 1.5)
    return { key: 'still', label: '静止', cls: 'fresh' };
  return { key: 'move', label: '轻动', cls: 'warn' };
}

function setAttitudeCard(el, value, unit) {
  if (value == null || Number.isNaN(value)) {
    el.textContent = '—';
    el.classList.add('dim');
  } else {
    el.textContent = `${value.toFixed(1)}${unit}`;
    el.classList.remove('dim');
  }
}

function fillDiag(d, meta) {
  lastDiag = d;
  if (meta) lastMeta = meta;
  const m = lastMeta;
  $('diagSerial').textContent = (m && m.serial_port) || 'COM4';
  $('diagLan').textContent = m && m.server_lan_ips ? m.server_lan_ips.join(' / ') : '—';
  $('diagLastOk').textContent = fmtTime(lastServerOkAt);

  if (!d) {
    ['diagSsid','diagIp','diagRssi','diagHeap','diagSensor','diagWho','diagI2c']
      .forEach(id => { $(id).textContent = '—'; });
    return;
  }
  $('diagSsid').textContent = d.wifi_ssid || '—';
  $('diagIp').textContent = d.ip || '—';
  $('diagRssi').textContent = fmtRssi(d.rssi);
  $('diagHeap').textContent = d.free_heap == null ? '—' : `${(+d.free_heap / 1024).toFixed(1)} KB`;
  $('diagSensor').textContent = d.sensor || '—';
  $('diagWho').textContent = fmtWho(d.who_am_i);
  const sda = d.i2c_sda, scl = d.i2c_scl;
  $('diagI2c').textContent = (sda == null || scl == null) ? '—' : `SDA=GPIO${sda} · SCL=GPIO${scl}`;
}

function drawAzChart() {
  const canvas = CANVAS;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 800;
  const cssH = 120;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const now = Date.now();
  azPoints = azPoints.filter(p => now - p.t <= 60_000);
  const hint = $('azChartHint');

  if (azPoints.length < 2) {
    ctx.fillStyle = '#999';
    ctx.font = '12px system-ui';
    ctx.fillText('暂无 IMU az 数据（接上 MPU6050 后自动显示）', 12, cssH / 2);
    if (hint) hint.textContent = azPoints.length ? `${azPoints.length} 点` : '等待 IMU 数据…';
    return;
  }

  const vs = azPoints.map(p => p.v);
  let min = Math.min(...vs, 8.5);
  let max = Math.max(...vs, 11.0);
  if (max - min < 1) { max = min + 1; }
  const pad = 8;
  const W = cssW - pad * 2;
  const H = cssH - pad * 2;
  const t0 = azPoints[0].t;
  const t1 = Math.max(azPoints[azPoints.length - 1].t, t0 + 1000);

  // grid
  ctx.strokeStyle = '#eee';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad + (H * i) / 4;
    ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(pad + W, y); ctx.stroke();
  }

  ctx.strokeStyle = '#0a7';
  ctx.lineWidth = 2;
  ctx.beginPath();
  azPoints.forEach((p, i) => {
    const x = pad + ((p.t - t0) / (t1 - t0)) * W;
    const y = pad + (1 - (p.v - min) / (max - min)) * H;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = '#888';
  ctx.font = '11px system-ui';
  ctx.fillText(`max ${max.toFixed(2)}`, pad, 12);
  ctx.fillText(`min ${min.toFixed(2)}`, pad, cssH - 4);
  if (hint) hint.textContent = `${azPoints.length} 点 · 范围 ${min.toFixed(2)}–${max.toFixed(2)} m/s²`;
}

async function loadMeta() {
  try {
    const j = await (await fetch('/api/meta', { cache: 'no-store' })).json();
    if (j && j.ok) fillDiag(lastDiag, j);
  } catch (e) { /* ignore */ }
}

function clearCards() {
  ['ax','ay','az','tp'].forEach(id => { $(id).textContent = '—'; });
  setAttitudeCard($('roll'), null, '°');
  setAttitudeCard($('pitch'), null, '°');
  const act = $('activity');
  act.textContent = '无数据';
  act.classList.add('dim');
  $('sensorLabel').textContent = '—';
}

async function tick() {
  try {
    const url = DEV ? `/api/latest?device=${encodeURIComponent(DEV)}` : '/api/latest';
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    lastServerOkAt = Date.now();

    if (!j.ok || !j.data) {
      clearCards();
      ST.textContent = '无数据'; ST.className = 'pill old';
      fillDiag(null, null);
      setLink('无数据', '服务正常 · 库中暂无本组记录');
      DIAG.open = true;
      return;
    }

    const d = j.data;
    const fmt = v => (v === null || v === undefined || v === '') ? '—' : (+v).toFixed(3);
    $('ax').textContent = fmt(d.ax);
    $('ay').textContent = fmt(d.ay);
    $('az').textContent = fmt(d.az);
    $('tp').textContent = (d.temp_c == null) ? '—' : (+d.temp_c).toFixed(2);
    $('sensorLabel').textContent = d.sensor || '未标注';
    fillDiag(d, null);

    if (d.sensor === 'mpu6050' && d.ax != null && d.az != null) {
      const { roll, pitch } = computeAttitude(+d.ax, +d.ay, +d.az);
      setAttitudeCard($('roll'), roll, '°');
      setAttitudeCard($('pitch'), pitch, '°');
      const m = classifyMotion(d);
      const act = $('activity');
      act.textContent = m ? m.label : '—';
      act.classList.remove('dim', 'fresh', 'warn', 'info');
      if (m) act.classList.add(m.cls);
      if (d.az != null) {
        azPoints.push({ t: +d.ts_ms, v: +d.az });
        if (azPoints.length > 120) azPoints = azPoints.slice(-120);
      }
    } else {
      setAttitudeCard($('roll'), null, '°');
      setAttitudeCard($('pitch'), null, '°');
      const act = $('activity');
      act.textContent = '无 IMU';
      act.classList.add('dim');
    }

    const age = (Date.now() - d.ts_ms) / 1000;
    ST.textContent =
      age <  3  ? `fresh · ${age.toFixed(1)}s` :
      age < 15  ? `stale · ${age.toFixed(0)}s` :
                  `未更新 · ${age.toFixed(0)}s`;
    ST.className = 'pill ' + (age < 3 ? 'fresh' : age < 15 ? 'warn' : 'old');

    const rssi = d.rssi == null ? null : +d.rssi;
    const weak = rssi != null && rssi !== 0 && rssi < -75;

    if (age < 3 && weak) {
      setLink('信号较弱', `设备 ${d.device_id} · RSSI ${rssi} dBm · ${age.toFixed(1)}s 前`);
    } else if (age < 3) {
      setLink('已连接',
        `设备 ${d.device_id} · ${d.wifi_ssid || 'Wi-Fi'} · ${d.ip || ''} · ${age.toFixed(1)}s 前`);
    } else {
      setLink('数据停更', `设备 ${d.device_id} · 已 ${age.toFixed(0)}s 未更新`);
      if (age >= 15) DIAG.open = true;
    }
  } catch (e) {
    ST.textContent = '服务器不可达'; ST.className = 'pill old';
    setLink('服务器不可达', '无法请求 /api/latest');
    DIAG.open = true;
  }
}

async function refreshSeries() {
  drawAzChart();
  if (!DEV) return;
  const since = Date.now() - 2 * 60 * 1000;
  const url = `/api/series?device=${encodeURIComponent(DEV)}&since_ms=${since}`;
  try {
    const j = await (await fetch(url, { cache: 'no-store' })).json();
    const rows = j.data || [];
    // rebuild az buffer from series (covers page reload)
    azPoints = rows
      .filter(r => r.az != null)
      .map(r => ({ t: +r.ts_ms, v: +r.az }))
      .filter(p => Date.now() - p.t <= 60_000)
      .slice(-120);
    drawAzChart();

    TB.innerHTML = '';
    for (const r of rows.slice(-50).reverse()) {
      const age = (Date.now() - r.ts_ms) / 1000;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${new Date(r.ts_ms).toLocaleTimeString()}</td>
        <td>${r.ts_ms}</td>
        <td>${(r.ax == null) ? '—' : (+r.ax).toFixed(3)}</td>
        <td>${(r.ay == null) ? '—' : (+r.ay).toFixed(3)}</td>
        <td>${(r.az == null) ? '—' : (+r.az).toFixed(3)}</td>
        <td>${(r.temp_c == null) ? '—' : (+r.temp_c).toFixed(2)}</td>
        <td><span class="pill ${age < 3 ? 'fresh' : age < 15 ? 'warn' : 'old'}">${age < 3 ? 'fresh' : age < 15 ? 'stale' : '未更新'}</span></td>`;
      TB.appendChild(tr);
    }
  } catch (e) { /* keep last table */ }
}

// ---- 摄像头：轮询 /api/frames 的元信息，发现 ts_ms 变了才去下载新图 ----
const CAM_IMG   = $('camImg');
const CAM_EMPTY = $('camEmpty');
let camLastTs  = null;
let camLastOkAt = 0;

function setCamState(text, cls) {
  const el = $('camState');
  el.textContent = text;
  el.className = 'pill ' + (cls || '');
}

async function refreshCamera() {
  let list;
  try {
    const r = await fetch('/api/frames', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    list = ((await r.json()).data) || [];
  } catch (e) {
    setCamState('服务器不可达', 'old');
    return;
  }

  const row = DEV ? list.find(x => x.device_id === DEV) : list[0];
  if (!row) {
    CAM_IMG.hidden = true;
    CAM_EMPTY.hidden = false;
    CAM_EMPTY.textContent = DEV
      ? `设备 ${DEV} 还没有上传过画面`
      : '还没有任何设备上传画面';
    setCamState('无数据', 'old');
    $('camBytes').textContent = '—';
    $('camCount').textContent = '—';
    $('camMeta').textContent = '板端 camera_task 每 5s POST 一帧到 /api/frame';
    return;
  }

  // 板端 NTP 还没同步时会发出 ts_ms = -1 的帧。这个值既不能算新鲜度
  // （会得到 17 亿秒），也不能当缓存串（永远不变，图不会刷新）。
  // 统一回退到服务端入库时间 received_ms。
  const tsValid = Number(row.ts_ms) > 0;
  const stamp   = tsValid ? row.ts_ms : row.received_ms;

  // 只有板子真的出了新帧才重新下载。直接换 <img> 的 src：
  // 浏览器会保留旧画面直到新图解码完，所以不会闪。
  if (stamp !== camLastTs) {
    camLastTs = stamp;
    CAM_IMG.onload = () => {
      CAM_IMG.hidden = false;
      CAM_EMPTY.hidden = true;
      camLastOkAt = Date.now();
    };
    CAM_IMG.onerror = () => {
      CAM_EMPTY.hidden = false;
      CAM_EMPTY.textContent = '画面下载失败（服务端有记录，但取不到图）';
    };
    CAM_IMG.src = `/api/frame/${encodeURIComponent(row.device_id)}?t=${stamp}`;
  }

  $('camBytes').textContent = (row.bytes / 1024).toFixed(1) + ' KB';
  $('camCount').textContent = row.n + ' 帧';
  $('camMeta').textContent =
    `设备 ${row.device_id} · 拍摄 ${tsValid ? fmtTime(row.ts_ms) : '时间未同步'} · 入库 ${fmtTime(row.received_ms)}`;

  const age = (Date.now() - stamp) / 1000;
  if (age < 12)      setCamState(`fresh · ${age.toFixed(0)}s`, 'fresh');
  else if (age < 40) setCamState(`stale · ${age.toFixed(0)}s`, 'warn');
  else               setCamState(`未更新 · ${age.toFixed(0)}s`, 'old');
}

function manualRefresh() {
  if (refreshing) return;
  refreshing = true;
  alertDismissed = false;
  BTN.textContent = '刷新中…';
  ALERT_TEXT.textContent = '正在重新检测连接…';
  ALERT.classList.add('show');
  Promise.all([loadMeta(), tick(), refreshSeries(), refreshCamera()]).finally(() => {
    refreshing = false;
    BTN.textContent = '刷新连接';
    tick();
  });
}

$('btnAlertRefresh').addEventListener('click', manualRefresh);
$('btnAlertHide').addEventListener('click', () => {
  alertDismissed = true;
  ALERT.classList.remove('show');
});
BTN.addEventListener('click', manualRefresh);

loadMeta();
setInterval(tick, 1000); tick();
setInterval(refreshSeries, 2000); refreshSeries();
setInterval(loadMeta, 15000);
setInterval(refreshCamera, 2000); refreshCamera();
