/**
 * P4CAN 设备通信层（纯 Wi-Fi）
 * - 本工程只走 Wi-Fi：wx.request 直连 http://<host>/api/*
 * - 无蓝牙分支、无 license 分支（固件 v3.29.3 没有这两个接口）
 * - 结构对齐固件 v3.29.3-nr-wifi9-pollfix 的 web_api.h
 */

const STORAGE_KEY = 'p4can_host';
const DEMO_KEY = 'p4can_demo';
const DEFAULT_HOST = '192.168.4.1';

function getHost() {
  try { return wx.getStorageSync(STORAGE_KEY) || DEFAULT_HOST; } catch (e) { return DEFAULT_HOST; }
}
function setHost(host) { wx.setStorageSync(STORAGE_KEY, host); }
function isDemo() {
  try { return wx.getStorageSync(DEMO_KEY) === true; } catch (e) { return false; }
}
function setDemo(on) { wx.setStorageSync(DEMO_KEY, !!on); }
function baseUrl() { return 'http://' + getHost(); }

function buildUrl(path, params) {
  let url = baseUrl() + path;
  if (params) {
    const qs = Object.keys(params)
      .filter((k) => params[k] !== undefined && params[k] !== null)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
      .join('&');
    if (qs) url += (url.indexOf('?') >= 0 ? '&' : '?') + qs;
  }
  return url;
}

/** 固件错误体统一是 {"ok":false,"error":"..."} 或 {"error":"..."} */
function pickError(statusCode, data) {
  if (data && typeof data === 'object' && typeof data.error === 'string' && data.error) {
    return data.error;
  }
  return 'HTTP ' + statusCode;
}

function request(path, method, params, timeout) {
  return new Promise((resolve, reject) => {
    if (isDemo()) {
      setTimeout(() => {
        const data = mockResolve(path, method, params);
        if (data === UNKNOWN) reject(new Error('演示模式不支持该接口'));
        else resolve(data);
      }, 90);
      return;
    }
    wx.request({
      url: buildUrl(path, params),
      method: method || 'GET',
      timeout: timeout || 4000,
      header: { 'content-type': 'application/json' },
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data);
        else {
          const e = new Error(pickError(res.statusCode, res.data));
          e.code = 'HTTP_' + res.statusCode;
          e.status = res.statusCode;
          e.data = res.data;
          reject(e);
        }
      },
      fail(err) { reject(new Error(err.errMsg || '连接失败')); },
    });
  });
}

function jget(path, params) { return request(path, 'GET', params); }
function jpost(path, params) { return request(path, 'POST', params); }

/**
 * 同 path 短窗合并：固件 WebServer 是单线程，多页面同时轮询会互相挤掉。
 * 250 ms 内对同一 path 的重复 GET 复用同一个 Promise（不重复发包）。
 * 写请求（POST）不合并 —— 每次点击都是一次真实意图。
 */
const _inflight = {};
function jgetDedup(path, params) {
  const key = path + '|' + (params ? JSON.stringify(params) : '');
  const now = Date.now();
  const hit = _inflight[key];
  if (hit && now - hit.at < 250) return hit.promise;
  const promise = request(path, 'GET', params).then(
    (v) => { delete _inflight[key]; return v; },
    (e) => { delete _inflight[key]; throw e; }
  );
  _inflight[key] = { promise, at: now };
  return promise;
}

// ---------- 本地数据缓存（慢链路秒开：先渲染缓存，后台静默刷新） ----------
const CACHE_PREFIX = 'dat:';

function cacheGet(path) {
  try { return wx.getStorageSync(CACHE_PREFIX + path) || null; } catch (e) { return null; }
}
const CACHE_MAX_BYTES = 200 * 1024;   // 微信 storage 单 key 上限 1 MB，留足余量

function cacheSet(path, data) {
  // 空对象/非对象不写缓存：否则一旦某次拿到空响应，整个页面会长期渲染成 '—'
  if (!data || typeof data !== 'object') return;
  if (!Array.isArray(data) && Object.keys(data).length === 0) return;
  try {
    // 大响应（全量 snapshot / system/stats）不缓存：既省配额也避免 setData 卡顿
    if (JSON.stringify(data).length > CACHE_MAX_BYTES) return;
    wx.setStorageSync(CACHE_PREFIX + path, data);
  } catch (e) {
    // 配额满：清掉旧缓存再试一次，仍失败就放弃（缓存只是秒开优化）
    try { cacheClear(); wx.setStorageSync(CACHE_PREFIX + path, data); } catch (e2) {}
  }
}
function cacheClear() {
  try {
    const info = wx.getStorageInfoSync();
    (info.keys || []).forEach((k) => { if (k.indexOf(CACHE_PREFIX) === 0) wx.removeStorageSync(k); });
  } catch (e) {}
}

/** 把部分字段合并进本地数据缓存（写操作成功后同步缓存） */
function cachePatch(path, patch) {
  try {
    const cur = wx.getStorageSync(CACHE_PREFIX + path) || {};
    wx.setStorageSync(CACHE_PREFIX + path, Object.assign({}, cur, patch));
  } catch (e) {}
}

/** stale-while-revalidate：有缓存先回调一次（秒开），拉到新数据再回调一次 */
function jgetCached(path, onData) {
  const cached = cacheGet(path);
  if (cached) { try { onData(cached); } catch (e) {} }
  return jget(path).then((data) => {
    cacheSet(path, data);
    try { onData(data); } catch (e) {}
    return data;
  });
}

/** jgetCached 的去重版本：轮询用，避免多页面叠加时打爆单线程 WebServer */
function jgetCachedDedup(path, onData) {
  const cached = cacheGet(path);
  if (cached) { try { onData(cached); } catch (e) {} }
  return jgetDedup(path).then((data) => {
    cacheSet(path, data);
    try { onData(data); } catch (e) {}
    return data;
  });
}

/**
 * 探测设备是否在线：固件 /api/profile/status 永远 200（除非未连上）
 * 用 1.5s 超时，避免切热点过程里卡住界面。
 */
function probe() {
  if (isDemo()) return Promise.resolve({ ok: true, demo: true });
  return request('/api/profile/status', 'GET', { probe: Date.now() }, 1800)
    .then((d) => ({ ok: !!(d && typeof d === 'object'), status: d }))
    .catch((e) => ({ ok: false, error: e.message }));
}

// ---------- AP 状态 → 主题 ----------
/**
 * dasState (DAS_autopilotState) → { theme, word, label, sub }
 * 固件 SPA 的 renderApPresentation 用 3/4=Autosteer，5/6=NOA/FSD，其余 Standby。
 */
function apPresentation(ds) {
  const n = Number(ds);
  if (n === 3 || n === 4) {
    return {
      theme: 'autosteer',
      word: 'Steering',
      label: 'Autopilot · Autosteer',
      sub: n === 4 ? '自动转向受限 · 保持注意力' : '自动转向已激活 · 保持注意力',
    };
  }
  if (n === 5 || n === 6) {
    return {
      theme: 'noa',
      word: 'Navigating',
      label: n === 6 ? 'Autopilot · FSD' : 'Autopilot · Navigate on Autopilot',
      sub: n === 6 ? 'FSD 运行中' : '导航辅助驾驶运行中',
    };
  }
  return { theme: 'standby', word: 'Standby', label: 'Autopilot off', sub: '等待驾驶辅助激活' };
}

// ---------- 工具函数 ----------
function fmtUptime(s) {
  s = Number(s) || 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return h + 'h ' + m + 'm';
  if (m) return m + 'm ' + sec + 's';
  return sec + 's';
}
function fmtNum(n) {
  if (n === undefined || n === null) return '—';
  n = Number(n);
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}
/** CAN 控制器状态码 → 文案（与固件 canStateName 语义一致） */
const CAN_STATE_LABEL = { 0: 'OFF', 1: 'INIT', 2: 'RUNNING', 3: 'BUS-OFF' };

// ---------- 演示数据 ----------
// MOCK 由 utils/mockdata.js 提供（字段表从固件 *ToJson() 生成）
const { MOCK } = require('./mockdata.js');

const UNKNOWN = Symbol('p4can-unknown');

/** 演示模式：按端点直接返回；写接口返回结构正确的真值体 */
function mockResolve(path, method, params) {
  const clean = String(path).split('?')[0];

  if (method === 'POST') {
    if (clean === '/api/nag/update' || clean === '/api/nag/mode') return clone(MOCK['/api/nag/config']);
    if (clean === '/api/nag/h-profile/update' || clean === '/api/nag/h-profile/reset') return clone(MOCK['/api/nag/h-profile/stats']);
    if (clean.indexOf('/api/blinkA/') === 0) return clone(MOCK['/api/blinkA/stats']);
    if (clean.indexOf('/api/summon/') === 0) return clone(MOCK['/api/summon/stats']);
    if (clean.indexOf('/api/r79/ap-control/') === 0) return clone(MOCK['/api/r79/ap-control/stats']);
    if (clean.indexOf('/api/r79/') === 0) return clone(MOCK['/api/r79/stats']);
    if (clean.indexOf('/api/lab/auto-lane-change/') === 0 || clean.indexOf('/api/ulc/') === 0) return clone(MOCK['/api/ulc/stats']);
    if (clean.indexOf('/api/vision-control/') === 0) return clone(MOCK['/api/vision-control/stats']);
    if (clean.indexOf('/api/country/') === 0) return clone(MOCK['/api/country/stats']);
    if (clean.indexOf('/api/features/') === 0) return clone(MOCK['/api/features/status']);
    if (clean === '/api/continuous-ap/config') return clone(MOCK['/api/continuous-ap/config']);
    if (clean === '/api/isa-suppression/config') return clone(MOCK['/api/isa-suppression/config']);
    if (clean === '/api/driver-monitoring/config') return clone(MOCK['/api/driver-monitoring/config']);
    if (clean.indexOf('/api/pedalmap/') === 0) return clone(MOCK['/api/pedalmap/stats']);
    if (clean.indexOf('/api/preheat/') === 0) return clone(MOCK['/api/preheat/stats']);
    if (clean.indexOf('/api/lighting/') === 0) return clone(MOCK['/api/lighting/stats']);
    if (clean.indexOf('/api/smartshift/') === 0) return clone(MOCK['/api/smartshift/stats']);
    if (clean.indexOf('/api/wifi/uplink') === 0) return clone(MOCK['/api/wifi/uplink']);
    if (clean.indexOf('/api/wifi/power') === 0) return clone(MOCK['/api/wifi/power']);
    if (clean.indexOf('/api/wifi/') === 0) return clone(MOCK['/api/wifi/status']);
    if (clean.indexOf('/api/s3xy/') === 0) return clone(MOCK['/api/s3xy/stats']);
    if (clean.indexOf('/api/researchcapture/') === 0) return clone(MOCK['/api/researchcapture/stats']);
    if (clean.indexOf('/api/drivermonitor/') === 0) return clone(MOCK['/api/drivermonitor/stats']);
    if (clean.indexOf('/api/lab/driver-window/') === 0) return clone(MOCK['/api/lab/driver-window/stats']);
    if (clean.indexOf('/api/lab/summon-heartbeat/') === 0) return clone(MOCK['/api/lab/summon-heartbeat/stats']);
    if (clean === '/api/system/can-gpio') return clone(MOCK['/api/system/can-gpio']);
    if (clean === '/api/system/reset-stats' || clean === '/api/system/reinit-can') return { ok: true };
    return { ok: true };
  }

  if (clean === '/api/snapshot') {
    const groups = String((params && params.groups) || 'home');
    const nag = MOCK['/api/nag/stats'];
    const blink = MOCK['/api/blinkA/stats'];
    const summon = MOCK['/api/summon/stats'];
    const s3xy = MOCK['/api/s3xy/stats'];
    const system = MOCK['/api/system/stats'];
    const r79 = MOCK['/api/r79/stats'];
    const cantraffic = {
      nativeATrafficSeen: true, nativeATrafficOnline: true, nativeATrafficAgeMs: 42,
      twaiTrafficSeen: true, twaiTrafficOnline: true, twaiTrafficAgeMs: 37, trafficFreshMs: 1000,
    };
    if (groups === 'home-fast') {
      return { fast: { nag, blink, summon, cantraffic, r79 } };
    }
    if (groups === 'lab-lite') {
      return { r79, dmsNag: MOCK['/api/driver-monitoring/config'], alc: { alcValid: true, alcRaw: 0, alcAgeMs: 40 } };
    }
    if (groups === 'settings-lite') {
      return { system, blink, summon, s3xy, lab3f8: { alcMode: 1 } };
    }
    return {
      nag, blink, summon, s3xy, system, r79, cantraffic,
      das: MOCK['/api/das/stats'],
      ulc: MOCK['/api/ulc/stats'],
      researchcapture: MOCK['/api/researchcapture/stats'],
      lab3f8: { alcMode: 1 },
    };
  }
  if (MOCK[clean]) return clone(MOCK[clean]);
  return UNKNOWN;
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

module.exports = {
  cachePatch, cacheGet, cacheSet, cacheClear, jgetCached, jgetCachedDedup,
  getHost, setHost, isDemo, setDemo, baseUrl, buildUrl,
  jget, jgetDedup, jpost, probe, apPresentation, fmtUptime, fmtNum, CAN_STATE_LABEL,
  DEFAULT_HOST,
};
