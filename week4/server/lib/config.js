// Week4 · 助手服务端配置
// 关键原则：**所有密钥只留在服务端进程环境里**，浏览器/客户端永远拿不到。
// 本课不训练语言模型；语言服务只是「授权运行时」的一个可替换组件。
const path = require('path');

function ints(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

function splitList(v, d) {
  const s = String(v || '');
  const arr = s.split(',').map(x => x.trim()).filter(Boolean);
  return arr.length ? arr : d;
}

// LLM_MODE:
//   auto   有凭据走授权语言服务，失败/无凭据降级到本地确定性解析（教学默认）
//   llm    必须走授权语言服务，失败即返回结构化错误（当堂演示「服务不可用」用）
//   rule   只用本地确定性解析（无网/无密钥的机房）
//   mock   用 fixtures/structured-errors.json 回放教师提供的结构化输出与错误样例
const LLM_MODES = ['auto', 'llm', 'rule', 'mock'];
let llmMode = String(process.env.LLM_MODE || 'auto').toLowerCase();
if (!LLM_MODES.includes(llmMode)) llmMode = 'auto';

const CFG = {
  port: ints(process.env.ASSISTANT_PORT, 3002),

  // 复用前两周已验证的自建 VPS 工具接口（week1 观测上传 / week2 采集指令 / week3 求助）
  toolBaseUrl: String(process.env.TOOL_BASE_URL || 'http://127.0.0.1:3001').replace(/\/+$/, ''),
  toolTimeoutMs: ints(process.env.TOOL_TIMEOUT_MS, 8000),

  // 设备范围：越界设备一律拒绝，且不下发指令
  allowedDevices: splitList(process.env.ALLOWED_DEVICES, ['709C']),

  // 采集：等待设备证据的上限（必须等真实 completed，不能提前宣称成功）
  collectWaitMs: ints(process.env.COLLECT_WAIT_MS, 15000),
  collectPollMs: ints(process.env.COLLECT_POLL_MS, 400),
  collectWaitMax: ints(process.env.COLLECT_WAIT_MAX_MS, 30000),
  collectWaitMin: ints(process.env.COLLECT_WAIT_MIN_MS, 1000),

  // 位置：超过该时长即视为过期，绝不当作「现在的位置」
  locationStaleMs: ints(process.env.LOCATION_STALE_MS, 30 * 60 * 1000),

  maxTextLen: ints(process.env.MAX_TEXT_LEN, 400),
  minIntentConfidence: Number(process.env.MIN_INTENT_CONFIDENCE || 0.55),

  llm: {
    mode: llmMode,
    baseUrl: String(process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
    model: process.env.LLM_MODEL || 'gpt-4o-mini',
    timeoutMs: ints(process.env.LLM_TIMEOUT_MS, 12000),
    temperature: Number(process.env.LLM_TEMPERATURE ?? 0),
    // auto 模式下降级策略：rule | off（off = 直接把结构化错误返回给用户）
    fallback: process.env.LLM_FALLBACK === 'off' ? 'off' : 'rule',
    mockFile: path.join(__dirname, '..', 'fixtures', 'structured-errors.json'),
  },

  storeFile: path.resolve(process.env.ASSISTANT_STORE || path.join(__dirname, '..', 'data', 'assistant-state.json')),
  auditMax: ints(process.env.AUDIT_MAX, 200),

  // 位置写入接口的服务端令牌；未设置时该写入接口关闭（503），避免任何人乱投位置
  locationWriteToken: process.env.LOCATION_WRITE_TOKEN || '',
};

// 对外展示时一律脱敏：绝不把密钥带进 JSON 响应
function publicConfig() {
  return {
    port: CFG.port,
    tool_base_url: CFG.toolBaseUrl,
    allowed_devices: CFG.allowedDevices,
    location_stale_ms: CFG.locationStaleMs,
    collect_wait_ms: CFG.collectWaitMs,
    min_intent_confidence: CFG.minIntentConfidence,
    llm: {
      mode: CFG.llm.mode,
      base_url: CFG.llm.baseUrl,
      model: CFG.llm.model,
      // 只说明「有没有密钥」，不返回密钥本身
      api_key_present: !!CFG.llm.apiKey,
      fallback: CFG.llm.fallback,
    },
    location_write_enabled: !!CFG.locationWriteToken,
  };
}

module.exports = { CFG, publicConfig };
