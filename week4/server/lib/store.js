// Week4 · 助手本地状态存储（位置缓存 + 审计日志）
// 用 JSON 文件而不是再造一个 sqlite 库：本文件只存「助手自己的元数据」，
// 真实观测/请求证据始终留在 week2 VPS 的 sqlite 里，通过 HTTP 工具接口读取。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let state = { locations: {}, audit: [] };
let loaded = false;

function load(file) {
  if (loaded) return;
  loaded = true;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      state.locations = parsed.locations && typeof parsed.locations === 'object' ? parsed.locations : {};
      state.audit = Array.isArray(parsed.audit) ? parsed.audit : [];
    }
  } catch (_) {
    // 首次运行/文件损坏：从空状态开始，不阻塞服务
    state = { locations: {}, audit: [] };
  }
}

function persist(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  try {
    fs.renameSync(file, file + '.bak');
  } catch (_) { /* 首次没有旧文件 */ }
  fs.renameSync(tmp, file);
}

/** 写入/覆盖某设备的最后已知位置（由授权定位源调用，不是语言模型）。 */
function upsertLocation(file, device_id, rec) {
  load(file);
  const prev = state.locations[device_id];
  const n = prev ? (+prev.n || 1) + 1 : 1;
  state.locations[device_id] = { ...rec, n, updated_ms: Date.now() };
  persist(file);
  return state.locations[device_id];
}

function getLocation(file, device_id) {
  load(file);
  return state.locations[device_id] || null;
}

function allLocations(file) {
  load(file);
  return state.locations;
}

/** 测试/重实用：清掉某设备位置（用于演示「无位置」场景）。 */
function clearLocation(file, device_id) {
  load(file);
  const had = !!state.locations[device_id];
  delete state.locations[device_id];
  persist(file);
  return had;
}

function appendAudit(file, entry, max) {
  load(file);
  state.audit.unshift(entry);
  if (state.audit.length > max) state.audit.length = max;
  persist(file);
  return entry;
}

function listAudit(file, limit) {
  load(file);
  return state.audit.slice(0, limit);
}

// 仅测试用：重置内存缓存，让多个测试进程互不干扰
function _reset() {
  loaded = false;
  state = { locations: {}, audit: [] };
}

module.exports = {
  load, upsertLocation, getLocation, allLocations, clearLocation, appendAudit, listAudit, _reset,
};
