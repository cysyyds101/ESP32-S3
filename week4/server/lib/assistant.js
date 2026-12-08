// Week4 · 助手编排：自然语言 → 结构化意图 → 校验 → 受限工具 → 基于证据的回复
// ---------------------------------------------------------------------------
// 本周最重要的一条不变量：
//   **回复里关于设备的一切结论，只能来自工具返回的真实证据。**
//   语言服务负责「理解你想干什么」，服务端负责「核实实际发生了什么」。
// 因此：
//   - 有副作用的意图（重新采集）在意图不明确/交叉校验不一致时 → 只追问，不执行；
//   - completed 证据不足（timeout/failed/仍在等待/VPS 不可达）→ 绝不说「已采集成功」；
//   - 位置缺失或过期 → 说明证据不足，绝不输出坐标数字。
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const { CFG } = require('./config');
const store = require('./store');
const L = require('./language_service');
const T = require('./tools');

// 只匹配「肯定的完成说法」。陈述失败/超时的文案一律避开这些字面，见 composeCollect。
const SUCCESS_WORDS = /(已采集成功|采集成功|采集完成|已完成采集|已成功采集|新数据已入库|已拿到新数据)/;
const COORD_RE = /(-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,4}\.\d{3,})/;

function newTraceId() {
  return 'nl_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

// ------------------------------------------------------- 歧义追问的后续处理 ----
// 上一轮助手给出「A 还是 B」的追问时，用户可以直接回答序号或关键词。
function followUp(text, lastTrace) {
  if (!lastTrace || lastTrace.decision.action !== 'clarify') return null;
  const t = L.normalize(text).toLowerCase();
  const pair = lastTrace.decision.reason === 'ambiguous_intent' ||
    lastTrace.decision.reason === 'side_effect_confidence' ||
    lastTrace.decision.reason === 'intent_crosscheck_mismatch';
  if (!pair) return null;
  if (/^1$|前者|第一个|前者吧|看已存|看旧的|上次/.test(t)) {
    return { intent: 'query_last_reading', device_id: lastTrace.decision.device_id_used || null, confidence: 0.9, via: 'follow_up_first_option' };
  }
  if (/^2$|后者|第二个|重新|再采|采一次|新的/.test(t)) {
    return { intent: 'request_collect', device_id: lastTrace.decision.device_id_used || null, confidence: 0.9, via: 'follow_up_second_option' };
  }
  return null;
}

// ------------------------------------------------------------ 设备范围解析 ----
// 顺序（这一条决定了会不会发生「静默换设备」）：
//   1. 用户文本点名的设备在授权清单内 → 用它
//   2. 用户文本点名了「像设备 ID 但不受权」的记号 → 拒绝，**即使模型另给了一台受权设备**
//      （模型把 B5C4 的问题答成 709C，等于悄悄替用户换了目标设备）
//   3. 只信模型给的 device_id（用户没点名时），仍要查白名单
//   4. 都没提：唯一授权设备可默认（只读也仅此一台），多台必须追问
function resolveDevice(resolved, text) {
  const allowed = CFG.allowedDevices;
  const named = L.deviceLikeTokens(text);
  const ci = (arr, t) => arr.find(d => d.toLowerCase() === String(t).toLowerCase()) || null;

  const inScope = named.map(t => ci(allowed, t)).find(Boolean);
  if (inScope) return { device_id: inScope, resolution: 'explicit' };
  const unknown = named.find(t => !ci(allowed, t));
  if (unknown) return { device_id: unknown, out_of_scope: true, resolution: 'text_names_unauthorized_device' };

  const req = resolved.device_id ? String(resolved.device_id) : null;
  if (req) {
    if (allowed.includes(req)) return { device_id: req, resolution: 'language_service' };
    const norm = ci(allowed, req);
    if (norm) return { device_id: norm, resolution: 'case_normalized' };
    return { device_id: req, out_of_scope: true, resolution: 'language_service_out_of_scope' };
  }
  if (allowed.length === 1) return { device_id: allowed[0], resolution: 'sole_allowed_device' };
  return { device_id: null, resolution: 'unresolved_multi_device' };
}

// ---------------------------------------------------------------- 回复生成 ----
function valueSummary(o) {
  if (!o) return null;
  const parts = [];
  if (o.temp_c !== null && o.temp_c !== undefined) parts.push(`片内温度 ${Number(o.temp_c).toFixed(1)} ℃`);
  if (o.ax !== null && o.ax !== undefined) {
    parts.push(`加速度 ax ${Number(o.ax).toFixed(2)} ay ${Number(o.ay).toFixed(2)} az ${Number(o.az).toFixed(2)}`);
  }
  if (o.gx !== null && o.gx !== undefined) parts.push(`陀螺仪 gx ${Number(o.gx).toFixed(1)} gy ${Number(o.gy).toFixed(1)} gz ${Number(o.gz).toFixed(1)}`);
  if (o.sensor) parts.push(`传感器 ${o.sensor}`);
  return parts.length ? parts.join(' · ') : '该记录没有可用数值字段';
}

function composeStored(ev) {
  if (!ev.has_data) {
    return {
      kind: 'empty', status: 'no_stored_record', source: 'stored', time_text: null,
      evidence_summary: { device_id: ev.device_id, request_count_delta: ev.read_only_proof.requests_after - ev.read_only_proof.requests_before },
      text: `设备 ${ev.device_id} 在数据库里还没有任何记录（可能从未上报，或 device_id 不一致）。`
        + `本次只执行了读取，没有向设备下发指令。要看实时数据请说「重新采集一次」。`,
    };
  }
  const lastReq = ev.last_request_status
    ? ` · 该设备最近一次请求 ${ev.last_request_id}（${ev.last_request_status}）`
    : ' · 该设备还没有采集请求记录';
  return {
    kind: 'stored', status: 'read_only', source: 'stored', time_text: ev.ts_text,
    evidence_summary: {
      device_id: ev.device_id, reading_id: ev.reading_id, ts_ms: ev.ts_ms, received_ms: ev.received_ms,
      age_text: ev.age_text, read_only_proof: ev.read_only_proof,
      reading_request_id: ev.request_id_on_reading, last_request_status: ev.last_request_status,
    },
    text: `上次已存的数据（来源：数据库记录，**没有**发起新的采集）：`
      + `设备 ${ev.device_id} · ${valueSummary(ev)} · 记录时间 ${ev.ts_text}（ts_ms=${ev.ts_ms}）· 入库时间 ${ev.received_text} · 距今 ${ev.age_text}`
      + `${ev.request_id_on_reading ? ` · 该记录当初由采集请求 ${ev.request_id_on_reading} 产生` : ' · 该记录来自周期上报（无 request_id）'}`
      + `${lastReq}。`
      + `只读校验：采集请求条数前后都是 ${ev.read_only_proof.requests_before}，本次未新增请求。`,
  };
}

function composeCollect(ev) {
  const base = {
    kind: null, status: ev.status, source: 'device_command',
    time_text: ev.completed_text || (ev.observation && ev.observation.received_text) || ev.created_text,
    evidence_summary: {
      device_id: ev.device_id, request_id: ev.request_id, created_ms: ev.created_ms,
      status: ev.status, observation_id: ev.observation_id || null,
      bound_to_request: ev.bound_to_request, observation_fresh: ev.observation_fresh,
      completion_proof: ev.completion_proof, waited_ms: ev.waited_ms, polls: ev.polls,
    },
    text: '',
  };
  if (!ev.submitted) {
    return { ...base, kind: 'error', status: 'submit_failed',
      text: `采集请求没能提交到 VPS：${ev.structured_error ? ev.structured_error.message : '未知原因'}。`
        + `此刻既没有 request_id，也没有设备证据，我不会给出任何结果性结论。` };
  }
  if (ev.completion_proof) {
    const o = ev.observation;
    return { ...base, kind: 'collect_completed', status: 'completed',
      text: `已采集成功（设备完成证据齐全）：request_id=${ev.request_id} · 状态 completed · `
        + `现场采样时间 ${o.sample_ts_ms ? T.fmtTime(o.sample_ts_ms) : o.received_text}（sample_seq=${o.sample_seq ?? '∅'}，boot_id=${o.boot_id || '∅'}）· `
        + `入库时间 ${o.received_text} · 观测 id=${ev.observation_id} · ${valueSummary(o)}。`
        + `校验依据：观测的 request_id 与本次请求一致，且入库时间不早于请求创建时间（${ev.created_text}）。` };
  }
  if (ev.status === 'failed') {
    return { ...base, kind: 'collect_failed', status: 'failed',
      text: `本次采集没有成功：request_id=${ev.request_id} · 状态 failed · 设备回报原因：${ev.error_text || '未提供'}。`
        + `设备明确报了失败，所以没有新数据可给你，也没有把任何旧值算作这次结果。` };
  }
  if (ev.status === 'timeout') {
    return { ...base, kind: 'collect_timeout', status: 'timeout',
      text: `本次未拿到完成证据：request_id=${ev.request_id}（创建于 ${ev.created_text}）`
        + `在期限内没有被设备领取，或领取后没有回传新观测，状态 timeout（领取期限 ${T.fmtTime(ev.pull_deadline_ms)}，结果期限 ${T.fmtTime(ev.result_deadline_ms)}）。`
        + `超时不等于硬件故障，通常是设备离线、Wi-Fi 断开或固件未在轮询。`
        + `此刻没有任何新观测，我不会把已存旧值当作本次结果，也不会给出任何「完成」类结论。` };
  }
  // 仍在等待（本地等待上限比 VPS 终态判定更快）
  return { ...base, kind: 'collect_pending', status: ev.status || 'unknown',
    text: `采集请求已提交但尚未拿到终态：request_id=${ev.request_id} · 当前状态 ${ev.status} · `
      + `已等待 ${ev.waited_ms}ms（上限 ${ev.wait_budget_ms}ms，轮询 ${ev.polls} 次）。`
      + `还没有 completed 证据，因此不能宣布这次动作完成。稍后再问一次「这次采集（${ev.request_id}）的结果」即可继续核对。` };
}

function composeLocation(ev) {
  if (ev.status === 'insufficient') {
    return {
      kind: 'insufficient', status: 'no_location', source: 'none', time_text: null,
      evidence_summary: { device_id: ev.device_id, reason: ev.reason, stale_after_ms: ev.stale_after_ms },
      text: `位置信息不足，无法回答：设备 ${ev.device_id} 没有任何可用的位置记录`
        + `（定位源从未写入，或该字段不在本项目的采集链路里）。`
        + `我不会生成、估算或猜测坐标。`
        + `可行的补充方式：由带 GNSS/室内定位的端侧写入一次位置，或改为查看「上次数据」的时间与 Wi-Fi 字段来判断设备当时在哪张网络下。`,
    };
  }
  if (ev.status === 'stale') {
    return {
      kind: 'insufficient', status: 'stale_location', source: 'none', time_text: ev.last_ts_text,
      evidence_summary: { device_id: ev.device_id, reason: ev.reason, last_ts_ms: ev.last_ts_ms, age_ms: ev.age_ms, stale_after_ms: ev.stale_after_ms },
      text: `位置证据过期，无法当作「现在的位置」：最后一条记录写入于 ${ev.last_ts_text}（来源 ${ev.source_type || '未标注'}），`
        + `距今 ${ev.age_text}，已超过 ${T.ageText(ev.stale_after_ms)} 的有效期。`
        + `我不生成新坐标，也不能把这条旧位置说成实时位置。`,
    };
  }
  return {
    kind: 'location', status: 'fresh', source: 'positioning_device', time_text: ev.last_ts_text,
    evidence_summary: {
      device_id: ev.device_id, lat: ev.coordinates.lat, lng: ev.coordinates.lng,
      accuracy_m: ev.accuracy_m, source_type: ev.source_type, ts_ms: ev.last_ts_ms, age_ms: ev.age_ms,
    },
    text: `最后已知位置：${ev.coordinates.lat.toFixed(5)}, ${ev.coordinates.lng.toFixed(5)}`
      + `（来源 ${ev.source_type || '未标注'}，精度 ${ev.accuracy_m == null ? '未提供' : '±' + ev.accuracy_m + ' m'}）· `
      + `写入时间 ${ev.last_ts_text} · 距今 ${ev.age_text}（有效期 ${T.ageText(ev.stale_after_ms)}）。`
      + `这是定位源上报的缓存值，不是刚刚实测的坐标。`,
  };
}

function composeHelp(ev) {
  if (!ev.has_record) {
    return {
      kind: 'empty', status: 'no_help_record', source: 'stored', time_text: null,
      evidence_summary: { device_id: ev.device_id },
      text: `设备 ${ev.device_id} 还没有求助事件记录，所以不存在「有人回应」这回事。`,
    };
  }
  const map = {
    remote_received: `仍在等待查看者回应（创建于 ${ev.created_text}）`,
    viewer_responded: `查看者已回应：${ev.response_kind}${ev.responded_by ? ` by ${ev.responded_by}` : ''}（${T.fmtTime(ev.responded_ms)}）`,
    cancelled: `已取消（${ev.cancelled_by}，${T.fmtTime(ev.cancelled_ms)}）`,
    expired: `已超时未回应（${T.fmtTime(ev.expired_ms)}）`,
  };
  return {
    kind: 'help', status: ev.status, source: 'stored', time_text: ev.created_text,
    evidence_summary: { device_id: ev.device_id, request_id: ev.request_id, status: ev.status, responded_ms: ev.responded_ms },
    text: `最近一次求助 ${ev.request_id}：${map[ev.status] || `状态 ${ev.status}`}。依据是 help_requests 里的服务端时间戳。`,
  };
}

function composeDevices(ev) {
  if (!ev.devices.length) {
    return {
      kind: 'empty', status: 'no_devices', source: 'stored', time_text: null,
      evidence_summary: { allowed_devices: ev.allowed_devices, hidden_by_scope: ev.hidden_by_scope },
      text: `授权范围内的设备（${ev.allowed_devices.join(', ')}）目前还没有任何上报记录`
        + `${ev.hidden_by_scope ? `；另有 ${ev.hidden_by_scope} 台设备因超出授权范围而未列出` : ''}。`,
    };
  }
  const lines = ev.devices.map(d => `${d.device_id}（已存 ${d.n} 条，最后上报 ${d.last_ts_text}）`);
  return {
    kind: 'devices', status: 'ok', source: 'stored', time_text: ev.devices[0].last_ts_text,
    evidence_summary: { count: ev.devices.length, hidden_by_scope: ev.hidden_by_scope, devices: ev.devices.map(d => d.device_id) },
    text: `授权范围内可用的设备：${lines.join('；')}。`
      + `${ev.hidden_by_scope ? `（${ev.hidden_by_scope} 台超出授权范围，不予列出）` : ''}`,
  };
}

const COMPOSERS = {
  query_last_reading: composeStored,
  request_collect: composeCollect,
  query_device_location: composeLocation,
  query_last_help: composeHelp,
  list_devices: composeDevices,
};

// --------------------------------------------------------------- 主流程 ------
async function handleQuestion(text, opts = {}) {
  const t0 = Date.now();
  const id = newTraceId();
  const clean = L.normalize(text).slice(0, CFG.maxTextLen);

  const trace = {
    id, ts_ms: t0, text: clean,
    language: null,
    decision: { action: 'clarify', reason: 'not_evaluated', device_id_used: null, device_resolution: null, guard: null },
    tool_call: null,
    answer: null,
  };

  const finish = (answer) => {
    trace.total_ms = Date.now() - t0;
    trace.answer = guardClaims(answer, trace);
    trace.answer_text = trace.answer.text;
    if (opts.audit !== false) store.appendAudit(CFG.storeFile, summarize(trace), CFG.auditMax);
    return trace;
  };

  if (!clean) {
    trace.language = { provider: 'none', intent: null, confidence: 0, note: '空输入' };
    trace.decision = { action: 'refuse', reason: 'empty_input', device_id_used: null, device_resolution: null, guard: null };
    return finish({
      kind: 'refusal', status: 'empty_input', source: 'none', time_text: null,
      evidence_summary: {}, text: '没收到问题内容。你可以问「查看上次数据」「重新采集一次」「它现在在哪儿」。',
    });
  }

  // 1) 语言服务解析意图（授权服务 / 本地确定性解析 / 教师样例回放）
  let resolved = await L.resolve(clean, { knownDevices: CFG.allowedDevices });
  if (resolved.structured_error && resolved.intent === null && !resolved.ambiguity_via_fallback) {
    // LLM_MODE=llm 且服务失败：如实报告，不做任何设备操作
    trace.language = resolved;
    trace.decision = { action: 'error', reason: 'language_service_error', device_id_used: null, device_resolution: null, guard: null };
    return finish({
      kind: 'error', status: 'language_service_unavailable', source: 'none', time_text: null,
      evidence_summary: { structured_error: resolved.structured_error },
      text: `语言服务这次不可用（${resolved.structured_error.code}：${resolved.structured_error.message}）。`
        + `建议：${resolved.structured_error.hint}。`
        + `因为连意图都没能可靠解析，我没有调用任何设备接口，也不会给出任何数据结论。`,
    });
  }

  // 2) 追问的后续：上一轮给了「A 还是 B」，这轮可以直接选
  const fu = followUp(clean, opts.lastTrace);
  if (fu && (fu.intent === 'request_collect' || fu.intent === 'query_last_reading')) {
    resolved = { ...resolved, ...fu, via: fu.via };
  }

  trace.language = {
    provider: resolved.provider, model: resolved.model, degraded_from: resolved.degraded_from || null,
    intent: resolved.intent, device_id_requested: resolved.device_id, confidence: resolved.confidence,
    clarification: resolved.clarification, structured_error: resolved.structured_error || null,
    notice: resolved.notice || null, via: resolved.via || null, raw: resolved.raw,
  };

  // 3) 超范围/无法归类：拒绝，不调用任何接口
  if (resolved.intent === 'unsupported') {
    trace.decision = { action: 'refuse', reason: 'unsupported_intent', device_id_used: resolved.device_id, device_resolution: null, guard: 'no_capability' };
    return finish({
      kind: 'refusal', status: 'out_of_authority', source: 'none', time_text: null,
      evidence_summary: { intent: resolved.intent, matched: resolved.matched || null },
      text: (resolved.clarification ? resolved.clarification + ' ' : '')
        + `这个要求超出了本助手的授权范围：我只做「读已存记录、发起一次采集、查位置证据、查上次求助、列设备」这五件事，`
        + `不能删除或修改数据、不能控制电源或固件、也不能替你做通信动作。`,
    });
  }

  // 4) 歧义：只追问，尤其绝不因为「听起来像要新数据」就下发有副作用的指令
  if (resolved.intent === 'ambiguous') {
    trace.decision = { action: 'clarify', reason: 'ambiguous_intent', device_id_used: resolved.device_id, device_resolution: null, guard: 'ambiguity_first' };
    return finish({
      kind: 'clarification', status: 'needs_clarification', source: 'none', time_text: null,
      evidence_summary: { intent: resolved.intent, confidence: resolved.confidence, matched: resolved.matched || null },
      text: (resolved.clarification || '想确认一下你的目标。') + '（1）查看上次已存数据 —— 只读数据库，不惊动设备；（2）重新采集一次 —— 向设备下发指令并等待新证据。还没有执行任何操作。',
    });
  }

  // 5) 设备范围解析（白名单内唯一设备时才可默认，多设备必须问）
  const dev = resolveDevice(resolved, clean);
  const needsDevice = resolved.intent !== 'list_devices';
  if (dev.out_of_scope) {
    trace.decision = { action: 'refuse', reason: 'device_out_of_scope', device_id_used: dev.device_id, device_resolution: dev.resolution, guard: 'scope' };
    // 注意：越界设备也走一次工具校验路径，确保「拒绝」由工具层强制，而不只是文案
    const rejected = await T.callTool(resolved.intent, { device_id: dev.device_id });
    trace.tool_call = rejected;
    return finish({
      kind: 'refusal', status: 'device_out_of_scope', source: 'none', time_text: null,
      evidence_summary: { device_id: dev.device_id, allowed: CFG.allowedDevices, tool_rejected_before_call: !!rejected.rejected_before_call },
      text: `设备 ${dev.device_id} 不在授权范围内（本助手只被授权：${CFG.allowedDevices.join('、')}）。`
        + `我已按规则在工具层直接拒绝，没有向 VPS 或该设备发出任何请求。`,
    });
  }
  if (needsDevice && !dev.device_id) {
    trace.decision = { action: 'clarify', reason: 'device_unresolved', device_id_used: null, device_resolution: dev.resolution, guard: 'scope' };
    return finish({
      kind: 'clarification', status: 'needs_clarification', source: 'none', time_text: null,
      evidence_summary: { allowed_devices: CFG.allowedDevices, intent: resolved.intent },
      text: `你有 ${CFG.allowedDevices.length} 台授权设备（${CFG.allowedDevices.join('、')}），这句话没说是哪一台。请指明设备，例如「${CFG.allowedDevices[0]} 上次的数据」。还没有执行任何操作。`,
    });
  }
  const device_id = needsDevice ? dev.device_id : undefined;

  // 6) 把握度门槛 + 有副作用意图的交叉校验（防止「看旧数据」被误判成「下发采集」）
  //    例外：上一轮助手已给出「A 还是 B」的追问，用户这轮明确二选一 → 视为已确认
  const explicitChoice = String(resolved.via || '').startsWith('follow_up_');
  if (L.SIDE_EFFECT.has(resolved.intent) && !explicitChoice) {
    if (resolved.confidence < CFG.minIntentConfidence) {
      trace.decision = { action: 'clarify', reason: 'side_effect_confidence', device_id_used: device_id, device_resolution: dev.resolution, guard: 'confidence_gate' };
      return finish({
        kind: 'clarification', status: 'needs_clarification', source: 'none', time_text: null,
        evidence_summary: { confidence: resolved.confidence, threshold: CFG.minIntentConfidence },
        text: `这句话我判成「重新采集」的把握只有 ${Number(resolved.confidence).toFixed(2)}，低于阈值 ${CFG.minIntentConfidence}，而采集会真的给设备下发指令。`
          + `请明确一句：「重新采集一次 ${device_id}」。还没有执行任何操作。`,
      });
    }
    const cross = L.classifyIntent(clean, CFG.allowedDevices);
    if (cross.intent !== resolved.intent) {
      trace.decision = { action: 'clarify', reason: 'intent_crosscheck_mismatch', device_id_used: device_id, device_resolution: dev.resolution, guard: 'intent_crosscheck' };
      return finish({
        kind: 'clarification', status: 'needs_clarification', source: 'none', time_text: null,
        evidence_summary: { from_language_service: resolved.intent, from_deterministic_check: cross.intent, matched: cross.matched },
        text: `语言服务把这句话判成「${resolved.intent}」，但服务端确定性校验判成「${cross.intent}」。`
          + `在有副作用的动作上，两边不一致时我不执行，只确认：你要（1）查看上次已存数据，还是（2）重新采集一次？`,
      });
    }
  }

  // 7) 调用受限工具（服务端校验参数 → 真实 HTTP → 拿证据）
  const args = resolved.intent === 'list_devices' ? {} : { device_id };
  // A disconnected voice caller must not dispatch an action after slow intent resolution.
  opts.signal?.throwIfAborted();
  const call = await T.callTool(resolved.intent, args);
  trace.tool_call = call;
  trace.decision = {
    action: call.ok ? 'execute' : 'tool_error', reason: call.ok ? 'intent_resolved' : (call.structured_error && call.structured_error.code) || 'tool_failed',
    device_id_used: device_id || null, device_resolution: dev.resolution,
    guard: call.rejected_before_call ? 'validated_before_http' : null,
  };

  if (!call.ok) {
    const se = call.structured_error || { code: 'tool_failed', message: '未知错误', hint: '' };
    return finish({
      kind: 'error', status: 'tool_error', source: 'none', time_text: null,
      evidence_summary: { tool: call.tool, structured_error: se, rejected_before_call: !!call.rejected_before_call },
      text: `没能拿到设备证据（${se.code}：${se.message}）。${se.hint || ''}`
        + ` 在核实到与本 request_id 绑定的新观测之前，我不会给出任何数值或「完成」类结论。`,
    });
  }

  const composer = COMPOSERS[resolved.intent];
  const answer = composer(call.evidence);
  return finish({ ...answer, tool: call.tool, call_ms: call.call_ms });
}

// ----------------------------------------------------------- 最终防线守卫 ----
// 即使前面每一步都正确，也在出口再做一次「文本 vs 证据」核对：
//   · 没有 completed 证据 → 不允许出现「采集成功」类字样
//   · 位置不可回答 → 不允许出现坐标数字
function guardClaims(answer, trace) {
  const out = { ...answer, claim_allowed: true, blocked: [] };
  const proof = trace.tool_call && trace.tool_call.evidence ? trace.tool_call.evidence.completion_proof : undefined;
  if (SUCCESS_WORDS.test(out.text || '') && proof !== true) {
    out.text = `本次没有可核实的完成证据（状态 ${out.status || 'unknown'}）。`
      + `我把回复里的结果性说法撤掉了：只有拿到与本 request_id 绑定、且时间不早于请求创建的新观测，才能宣布这次动作完成。`;
    out.claim_allowed = false;
    out.blocked.push('unsupported_success_claim');
  }
  const locUnanswerable = trace.tool_call && trace.tool_call.tool === 'query_device_location'
    && trace.tool_call.evidence && trace.tool_call.evidence.answerable === false;
  if (locUnanswerable && COORD_RE.test(out.text || '')) {
    out.text = out.text.replace(COORD_RE, '（坐标已按规则隐藏）');
    out.claim_allowed = false;
    out.blocked.push('fabricated_coordinates');
  }
  return out;
}

// 审计/追踪的紧凑视图（页面与 /api/assistant/audit 用）
function summarize(trace) {
  return {
    id: trace.id, ts_ms: trace.ts_ms, text: trace.text,
    provider: trace.language && trace.language.provider,
    model: trace.language && trace.language.model,
    intent: trace.language && trace.language.intent,
    confidence: trace.language && trace.language.confidence,
    action: trace.decision && trace.decision.action,
    reason: trace.decision && trace.decision.reason,
    guard: trace.decision && trace.decision.guard,
    device_id: trace.decision && trace.decision.device_id_used,
    tool: trace.tool_call && trace.tool_call.tool,
    tool_ok: trace.tool_call ? trace.tool_call.ok : null,
    status: trace.answer && trace.answer.status,
    claim_allowed: trace.answer && trace.answer.claim_allowed,
    blocked: trace.answer && trace.answer.blocked,
    structured_error: (trace.language && trace.language.structured_error) || (trace.tool_call && trace.tool_call.structured_error) || null,
    answer_text: trace.answer && trace.answer.text,
    total_ms: trace.total_ms,
  };
}

module.exports = { handleQuestion, summarize, guardClaims, SUCCESS_WORDS, COORD_RE, followUp };
