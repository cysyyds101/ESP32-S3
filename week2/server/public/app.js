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
    $('refreshVal').textContent = t;
    $('refreshMeta').textContent =
      `库中最新 ts=${fmt(d.ts_ms)} · seq=${d.sample_seq ?? '—'} · req=${d.request_id || '无'} · mode=stored`;
    log(`刷新已存数据：${t} ts=${d.ts_ms}（未创建 request）`);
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

$('btnRefresh').addEventListener('click', refreshStored);
$('btnCollect').addEventListener('click', () => doCollect(false));
$('btnCollectPause').addEventListener('click', () => doCollect(true));
$('btnUnpause').addEventListener('click', async () => {
  try {
    await api('/api/pause', 'POST', { device_id: DEV, paused: false });
    $('chkPause').checked = false;
    log('已恢复周期上报 pause_periodic=false');
  } catch (e) {
    log('恢复周期上报失败：' + e.message);
  }
});

async function boot() {
  await refreshStored();
  await loadRequests();
  log('仪表就绪。对比：刷新=只读库；采集=创建 request_id 并等待新观测。');
}

boot();
setInterval(refreshStored, 5000);
setInterval(loadRequests, 2000);
