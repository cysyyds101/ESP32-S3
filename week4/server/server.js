// Week4 · 自然语言助手服务（产品运行时）
// ---------------------------------------------------------------------------
// 只用 Node 内置模块（node:http / 全局 fetch），零第三方依赖：
//   这样「受限语言入口」可以整份搬到任何个人项目里跑，不需要再装包。
// 端侧采集链路完全不变：本服务只是 week2 VPS 工具接口的**客户端**。
// 密钥（LLM_API_KEY）只在本进程环境里，接口响应一律脱敏。
// ---------------------------------------------------------------------------
const http = require('http');
const fs = require('fs');
const path = require('path');
const { CFG, publicConfig } = require('./lib/config');
const store = require('./lib/store');
const tools = require('./lib/tools');
const assistant = require('./lib/assistant');

const PUB = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// 会话内保存上一轮追踪，用于「歧义追问 → 用户选择」的后续解析
const conversations = new Map();

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('invalid JSON body: ' + e.message)); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'assistant.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(PUB, rel);
  if (!file.startsWith(PUB)) { res.writeHead(403).end('forbidden'); return; }
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

const DEVICE_RE = /^[A-Za-z0-9_-]{1,32}$/;

// 授权定位源写入位置（**语言服务无权调用**：这是「模型不能编坐标」的结构性保证）
async function handleLocationWrite(req, res, device_id) {
  if (!CFG.locationWriteToken) return send(res, 503, { ok: false, error: 'location_write_disabled', hint: '设置 LOCATION_WRITE_TOKEN 后才允许写入位置' });
  const tok = req.headers['x-location-token'] || '';
  if (tok !== CFG.locationWriteToken) return send(res, 401, { ok: false, error: 'bad_token' });
  if (!DEVICE_RE.test(device_id)) return send(res, 400, { ok: false, error: 'illegal device_id' });
  if (!CFG.allowedDevices.includes(device_id)) return send(res, 403, { ok: false, error: 'device_out_of_scope' });
  let body;
  try { body = await readBody(req); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'json body required' });
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return send(res, 400, { ok: false, error: 'lat must be a number in [-90,90]' });
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) return send(res, 400, { ok: false, error: 'lng must be a number in [-180,180]' });
  const ts = Number(body.ts_ms) > 0 ? Number(body.ts_ms) : Date.now();
  const rec = store.upsertLocation(CFG.storeFile, device_id, {
    device_id, lat, lng, ts_ms: ts,
    accuracy_m: Number.isFinite(+body.accuracy_m) ? +body.accuracy_m : null,
    source: typeof body.source === 'string' ? body.source.slice(0, 32) : 'gnss',
  });
  return send(res, 201, { ok: true, device_id, location: rec, expires_in_ms: Math.max(0, ts + CFG.locationStaleMs - Date.now()) });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1:' + CFG.port));
  const p = u.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type,x-location-token',
    });
    return res.end();
  }

  try {
    if (req.method === 'POST' && p === '/api/assistant/chat') {
      let body;
      try { body = await readBody(req); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      const text = body && body.text !== undefined ? String(body.text) : '';
      const cid = body && body.conversation_id ? String(body.conversation_id).slice(0, 64) : 'default';
      const lastTrace = conversations.get(cid) || null;
      const controller = new AbortController();
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.once('close', onClose);
      let trace;
      try {
        trace = await assistant.handleQuestion(text, { lastTrace, signal: controller.signal });
        if (controller.signal.aborted) return;
      } catch (e) {
        if (controller.signal.aborted) return;
        throw e;
      } finally {
        res.off('close', onClose);
      }
      conversations.set(cid, trace);
      if (conversations.size > 64) {
        // 简单限长，避免课堂长跑内存增长
        const first = conversations.keys().next().value;
        if (first !== cid) conversations.delete(first);
      }
      return send(res, 200, {
        ok: true, conversation_id: cid, trace,
        runtime: { provider: trace.language && trace.language.provider, api_key_leaked: false },
      });
    }

    if (req.method === 'GET' && p === '/api/assistant/tools') {
      return send(res, 200, {
        ok: true, tools: tools.definitions(),
        scope: { allowed_devices: CFG.allowedDevices, device_pattern: DEVICE_RE.source },
        rules: [
          '语言服务只输出 intent/device_id/confidence/clarification，不输出设备结果',
          '有副作用工具（request_collect）需要意图明确 + 确定性交叉校验一致才执行',
          'device_id 必须匹配 [A-Za-z0-9_-]{1,32} 且在白名单内，越界在发 HTTP 之前拒绝',
          'completed 证据 = 观测绑定本 request_id 且入库时间不早于请求创建；否则不得称「已采集成功」',
          '位置只认授权定位源写入的记录；缺失或过期一律说明证据不足，不生成坐标',
        ],
      });
    }

    if (req.method === 'GET' && p === '/api/assistant/health') {
      let vps = { reachable: false };
      try {
        const r = await tools.httpJson('GET', '/api/health');
        vps = { reachable: true, rule: r.json.rule, pull_timeout_ms: r.json.pull_timeout_ms, result_timeout_ms: r.json.result_timeout_ms };
      } catch (e) { vps = { reachable: false, error: String(e.message).slice(0, 160) }; }
      return send(res, 200, { ok: true, config: publicConfig(), vps, ts_ms: Date.now() });
    }

    if (req.method === 'GET' && p === '/api/assistant/audit') {
      const limit = Math.min(200, Math.max(1, +(u.searchParams.get('limit') || 40)));
      return send(res, 200, { ok: true, data: store.listAudit(CFG.storeFile, limit) });
    }

    if (req.method === 'GET' && p === '/api/assistant/conversation') {
      const cid = String(u.searchParams.get('id') || 'default');
      return send(res, 200, { ok: true, last: conversations.get(cid) || null });
    }

    let m = p.match(/^\/api\/assistant\/locations\/([A-Za-z0-9_-]{1,32})$/);
    if (m) {
      const dev = m[1];
      if (req.method === 'POST') return handleLocationWrite(req, res, dev);
      if (req.method === 'GET') {
        const loc = store.getLocation(CFG.storeFile, dev);
        const now = Date.now();
        return send(res, 200, {
          ok: true, device_id: dev, location: loc,
          stale: loc ? (now - Number(loc.ts_ms) > CFG.locationStaleMs) : null,
          stale_after_ms: CFG.locationStaleMs,
        });
      }
      if (req.method === 'DELETE') {
        if (!CFG.locationWriteToken) return send(res, 503, { ok: false, error: 'location_write_disabled' });
        if ((req.headers['x-location-token'] || '') !== CFG.locationWriteToken) return send(res, 401, { ok: false, error: 'bad_token' });
        return send(res, 200, { ok: true, cleared: store.clearLocation(CFG.storeFile, dev) });
      }
    }

    if (req.method === 'GET' && p.startsWith('/api/')) {
      return send(res, 404, { ok: false, error: 'unknown endpoint', try_paths: ['/api/assistant/chat', '/api/assistant/tools', '/api/assistant/health', '/api/assistant/audit'] });
    }

    return serveStatic(res, p);
  } catch (e) {
    return send(res, 500, { ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
});

if (require.main === module) {
  store.load(CFG.storeFile);
  server.listen(CFG.port, () => {
    const c = publicConfig();
    console.log('');
    console.log('  Week4 · 自然语言查询与请求采集助手');
    console.log('  ------------------------------------------------------------');
    console.log(`  Assistant  : http://127.0.0.1:${CFG.port}/`);
    console.log(`  VPS tools  : ${c.tool_base_url}   (week2/3 已验证接口)`);
    console.log(`  Devices    : ${c.allowed_devices.join(', ')}`);
    console.log(`  Lang svc   : mode=${c.llm.mode} model=${c.llm.model} key=${c.llm.api_key_present ? 'present(server-side only)' : 'ABSENT → 本地确定性解析'}`);
    console.log(`  Loc write  : ${c.location_write_enabled ? 'enabled (token required)' : 'disabled (set LOCATION_WRITE_TOKEN)'}`);
    console.log(`  Store      : ${CFG.storeFile}`);
    console.log('');
    console.log('  试试：查看上次数据 | 重新采集一次 | 先看看上次数据再采一次 | 88AB 上次数据 | 它现在在哪儿');
    console.log('');
  });
}

module.exports = { server, CFG, store, tools, assistant };
