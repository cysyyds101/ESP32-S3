// 课程控制台 · 同源聚合代理（零第三方依赖）
// ---------------------------------------------------------------------------
// 干什么：把四个已经验证过的服务挂到同一个 origin 下面，让门户页能一页调完五周功能。
//   /w1/*  →  week1 传感器流水线服务   (默认 http://127.0.0.1:3000)
//   /w2/*  →  week2/3 VPS 服务         (默认 http://127.0.0.1:3001)
//   /w4/*  →  week4 自然语言助手       (默认 http://127.0.0.1:3002)
//   /w5/*  →  week5 语音任务服务       (默认 http://127.0.0.1:3003)
// 不干什么：不重写任何业务逻辑、不碰前几周的服务与数据库。它只转发。
//   四个后端一行没改也能各自独立跑；门户只是多了一层。
// 透传要求：JSON、JPEG 二进制、MJPEG 长连接流、query、POST/DELETE body、
//   Content-Type 与 X-Location-Token 等自定义头，都必须原样通过 —— 所以门户里
//   week4 的位置写入令牌仍然有效，密钥依然只在 :3002 进程环境里。
// 失败口径：后端没起 → 502 结构化错误（带启动命令），绝不返回假数据让页面以为「设备没上报」。
// ---------------------------------------------------------------------------
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = +(process.env.PORTAL_PORT || 3010);
const UPSTREAMS = {
  w1: (process.env.W1_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
  w2: (process.env.W2_BASE || 'http://127.0.0.1:3001').replace(/\/+$/, ''),
  w4: (process.env.W4_BASE || 'http://127.0.0.1:3002').replace(/\/+$/, ''),
  w5: (process.env.W5_BASE || 'http://127.0.0.1:3003').replace(/\/+$/, ''),
};
// 每个后端的探活端点与「没起时该怎么办」提示，供状态灯与 502 提示复用
const PROBE = {
  w1: { path: '/api/health', label: '第 1 周 · 传感器流水线', cmd: 'cd week1_iot/server && node server.js', port: 3000 },
  w2: { path: '/api/health', label: '第 2/3 周 · VPS 采集与求助', cmd: 'cd week2/server && node server.js', port: 3001 },
  w4: { path: '/api/assistant/health', label: '第 4 周 · 自然语言助手', cmd: 'cd week4/server && node server.js', port: 3002 },
  w5: { path: '/api/config', label: '第 5 周 · 语音任务服务', cmd: 'cd week5/server && node server.js', port: 3003 },
};
const PUB = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
// 转发时保留的请求头（其余由 Node 重新生成，避免 host/content-length 打架）
const PASS_REQ_HEADERS = ['content-type', 'accept', 'x-location-token'];
// 回传时保留的响应头（content-length 不保留：流式响应没有它，逐块转发更稳）
const PASS_RES_HEADERS = ['content-type', 'cache-control', 'pragma', 'content-disposition'];

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function pickPrefix(pathname) {
  const m = pathname.match(/^\/(w1|w2|w4|w5)(?=\/|$)/);
  return m ? m[1] : null;
}
// 写错周次前缀（/w3、/w9…）时给一条直白的错误，而不是落到静态 404 让人以为是页面坏了
const WRONG_PREFIX = /^\/(w\d+)(?=\/|$)/;

// 通用转发：不解析 body，直接管道，因此 JPEG/MJPEG 也不会被缓冲成一整块
function proxy(name, req, res) {
  const target = '/' + req.url.slice(name.length + 1).replace(/^\/+/, '');
  const qIdx = target.indexOf('?');
  const pathname = qIdx < 0 ? target : target.slice(0, qIdx);
  const search = qIdx < 0 ? '' : target.slice(qIdx);
  const headers = {};
  for (const h of PASS_REQ_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];

  const up = http.request(UPSTREAMS[name] + pathname + search, {
    method: req.method, headers, timeout: 30000,
  }, upstream => {
    const out = { 'cache-control': 'no-store' };
    for (const h of PASS_RES_HEADERS) if (upstream.headers[h]) out[h] = upstream.headers[h];
    res.writeHead(upstream.statusCode || 502, out);
    upstream.on('error', () => res.destroy());
    upstream.pipe(res);            // 逐块转发：MJPEG 分帧、大 JPEG 都不落地
  });

  up.on('timeout', () => up.destroy(Object.assign(new Error('upstream_timeout'), { code: 'ETIMEDOUT' })));
  up.on('error', e => {
    if (res.headersSent) return res.destroy();
    const p = PROBE[name];
    json(res, 502, {
      ok: false, error: 'upstream_unreachable', upstream: name,
      base: UPSTREAMS[name], code: e.code || 'ERROR',
      message: `${p.label} 的后端没在 ${UPSTREAMS[name]} 上响应`,
      hint: `起它：${p.cmd}`,
    });
  });
  req.on('aborted', () => up.destroy());
  res.on('close', () => up.destroy());
  req.pipe(up);                    // body 原样透传（POST/DELETE 都走这条）
}

// 门户自己的探活：一次调用给出三个后端状态 + 各自关键配置，页面侧栏直接用
function status(_req, res) {
  const jobs = Object.keys(UPSTREAMS).map(name => new Promise(resolve => {
    const p = PROBE[name];
    const req = http.get(UPSTREAMS[name] + p.path, { timeout: 1500 }, r => {
      let raw = '';
      r.on('data', c => raw += c);
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(raw); } catch (_) {}
        resolve([name, { reachable: r.statusCode === 200 && !!j && j.ok !== false, status: r.statusCode, body: j }]);
      });
    });
    req.on('error', e => resolve([name, { reachable: false, status: 0, error: e.code || 'ERROR' }]));
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  }));
  Promise.all(jobs).then(entries => {
    const out = { ok: true, ts_ms: Date.now(), portal_port: PORT, upstreams: {} };
    for (const [name, v] of entries) {
      const p = PROBE[name];
      out.upstreams[name] = {
        label: p.label, base: UPSTREAMS[name], port: p.port, start_cmd: p.cmd,
        reachable: v.reachable, status: v.status, error: v.error || null,
      };
      const b = v.body || {};
      if (name === 'w1') {
        out.upstreams.w1.serial_port = b.serial_port || null;
        out.upstreams.w1.readings = b.readings == null ? null : b.readings;
      }
      if (name === 'w2') {
        out.upstreams.w2.pull_timeout_ms = b.pull_timeout_ms;
        out.upstreams.w2.result_timeout_ms = b.result_timeout_ms;
        out.upstreams.w2.help_expire_ms = b.help_expire_ms;
        out.upstreams.w2.rule = b.rule || null;
      }
      if (name === 'w4') {
        const c = b.config || {};
        out.upstreams.w4.allowed_devices = c.allowed_devices || [];
        out.upstreams.w4.llm_mode = c.llm && c.llm.mode;
        out.upstreams.w4.llm_model = c.llm && c.llm.model;
        out.upstreams.w4.api_key_present = !!(c.llm && c.llm.api_key_present);
        out.upstreams.w4.location_write_enabled = !!c.location_write_enabled;
        out.upstreams.w4.location_stale_ms = c.location_stale_ms;
        out.upstreams.w4.vps_reachable = !!(b.vps && b.vps.reachable);
        out.upstreams.w4.vps_rule = b.vps && b.vps.rule || null;
        // 故意不带回任何密钥字段：探活响应也要过一遍脱敏口径
        delete out.upstreams.w4.raw;
      }
      if (name === 'w5') {
        // week5 只报「密钥配没配」，不带密钥本身；页面据此决定语音入口的提示口径
        out.upstreams.w5.test_mode = !!b.test_mode;
        out.upstreams.w5.speech_configured = !!b.speech_configured;
        out.upstreams.w5.asr_model = b.asr_model || null;
        out.upstreams.w5.tts_model = b.tts_model || null;
        out.upstreams.w5.recording = b.recording || null;
        out.upstreams.w5.playback = b.playback || null;
      }
    }
    const down = Object.entries(out.upstreams).filter(([, u]) => !u.reachable).map(([n]) => n);
    out.all_up = down.length === 0;
    out.down = down;
    json(res, 200, out);
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB)) return json(res, 403, { ok: false, error: 'forbidden_path' });
  fs.readFile(file, (e, buf) => {
    if (e) return json(res, 404, { ok: false, error: 'not_found', path: rel, known_paths: ['/', '/api/portal/status'] });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1'));
  const name = pickPrefix(u.pathname);
  if (name) return proxy(name, req, res);
  const wrong = u.pathname.match(WRONG_PREFIX);
  if (wrong) {
    return json(res, 404, {
      ok: false, error: 'unknown_prefix', prefix: wrong[1], allowed: ['/w1', '/w2', '/w4', '/w5'],
      hint: wrong[1] === 'w3'
        ? '第 3 周的求助接口挂在第 2 周 VPS 上，请走 /w2/api/help/*'
        : '可用前缀：/w1（week1 服务）、/w2（week2+week3 VPS）、/w4（week4 助手）、/w5（week5 语音）',
    });
  }
  if (req.method === 'GET' && u.pathname === '/api/portal/status') return status(req, res);
  if (req.method === 'GET' && u.pathname === '/api/portal/config') {
    return json(res, 200, { ok: true, portal_port: PORT, upstreams: UPSTREAMS, probe: Object.fromEntries(Object.entries(PROBE).map(([k, p]) => [k, p.path])) });
  }
  if (u.pathname.startsWith('/api/')) {
    return json(res, 404, { ok: false, error: 'unknown_endpoint', prefixes: ['/w1/', '/w2/', '/w4/', '/w5/'], portal: ['/api/portal/status', '/api/portal/config'] });
  }
  return serveStatic(res, u.pathname);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log('');
    console.log('  课程控制台 · 同源聚合代理');
    console.log('  ' + '-'.repeat(66));
    console.log(`  门户      : http://127.0.0.1:${PORT}/`);
    for (const k of Object.keys(UPSTREAMS)) {
      console.log(`  ${k} → ${UPSTREAMS[k]}   ${PROBE[k].label}${PORT === PROBE[k].port ? '  ⚠ 端口与门户冲突' : ''}`);
    }
    console.log(`  探活      : /api/portal/status`);
    console.log('');
  });
}

module.exports = { server, UPSTREAMS, PROBE, pickPrefix };
