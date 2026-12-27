/**
 * P4CAN 设备通信层
 * - 设备地址保存在本地 wx.Storage
 * - 真实模式：wx.request 直连 http://<host>/api/*
 * - 演示模式：返回与固件一致的 mock 结构，便于无设备时预览
 * - 蓝牙模式：走 BLE GATT 控制通道（固件 v3.35.3+），仅支持部分功能
 */

const STORAGE_KEY = 'p4can_host';
const DEMO_KEY = 'p4can_demo';
const DEFAULT_HOST = '192.168.4.1';

const ble = require('./ble.js');

// ---------- 传输模式：wifi | ble ----------
const MODE_KEY = 'p4can_mode';
function getMode() {
  if (isDemo()) return 'demo';
  try { return wx.getStorageSync(MODE_KEY) === 'ble' ? 'ble' : 'wifi'; } catch (e) { return 'wifi'; }
}
function setMode(m) { wx.setStorageSync(MODE_KEY, m === 'ble' ? 'ble' : 'wifi'); }

// ---------- 连接配置 ----------
function getHost() {
  try { return wx.getStorageSync(STORAGE_KEY) || DEFAULT_HOST; } catch (e) { return DEFAULT_HOST; }
}
function setHost(host) { wx.setStorageSync(STORAGE_KEY, host); }
function isDemo() {
  try { return wx.getStorageSync(DEMO_KEY) === true; } catch (e) { return false; }
}
function setDemo(on) { wx.setStorageSync(DEMO_KEY, !!on); }
function baseUrl() { return 'http://' + getHost(); }

// ---------- 通用请求 ----------
function request(path, method, params) {
  return new Promise((resolve, reject) => {
    if (isDemo()) {
      setTimeout(() => {
        const data = mockResolve(path, method, params);
        if (data === UNKNOWN) reject(new Error('演示模式不支持该接口'));
        else resolve(data);
      }, 120);
      return;
    }
    if (getMode() === 'ble') {
      bleRoute(path, method, params).then(resolve, reject);
      return;
    }
    let url = baseUrl() + path;
    if (params) {
      const qs = Object.keys(params)
        .filter((k) => params[k] !== undefined && params[k] !== null)
        .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
        .join('&');
      if (qs) url += (url.indexOf('?') >= 0 ? '&' : '?') + qs;
    }
    wx.request({
      url,
      method: method || 'GET',
      timeout: 4000,
      header: { 'content-type': 'application/json' },
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data);
        else if (res.statusCode === 403 && res.data && res.data.error === 'license-required') {
          const e = new Error('设备未激活，请先在「设置 → 设备激活」输入激活码');
          e.code = 'LICENSE_REQUIRED';
          reject(e);
        } else reject(new Error('HTTP ' + res.statusCode));
      },
      fail(err) { reject(new Error(err.errMsg || '连接失败')); },
    });
  });
}

function jget(path, params) { return request(path, 'GET', params); }

// ---------- 本地数据缓存（慢链路秒开：先渲染缓存，后台静默刷新） ----------
const CACHE_PREFIX = 'dat:';

function cacheGet(path) {
  try { return wx.getStorageSync(CACHE_PREFIX + path) || null; } catch (e) { return null; }
}
function cacheSet(path, data) {
  try { wx.setStorageSync(CACHE_PREFIX + path, data); } catch (e) {}
}

/** 把部分字段合并进本地数据缓存（开关切换成功后同步缓存，下次秒开即是新状态） */
function cachePatch(path, patch) {
  try {
    const cur = wx.getStorageSync(CACHE_PREFIX + path) || {};
    wx.setStorageSync(CACHE_PREFIX + path, Object.assign({}, cur, patch));
  } catch (e) {}
}

/**
 * stale-while-revalidate：有缓存先立即回调（页面秒开），拉到新数据再回调一次。
 * 无缓存时等价于 jget；失败且无缓存时走 reject。
 */
function jgetCached(path, onData) {
  const cached = cacheGet(path);
  if (cached) {
    try { onData(cached); } catch (e) {}
  }
  return jget(path).then((data) => {
    cacheSet(path, data);
    try { onData(data); } catch (e) {}
    return data;
  });
}
function jpost(path, params) { return request(path, 'POST', params); }

// ---------- BLE 路由：任意 /api/* 都能通过蓝牙执行 ----------
// 固件把 BLE 命令转交给与网页完全相同的 HTTP handler（同一份校验/存储/响应），
// 所以这里只做协议转换，不需要逐个接口维护映射表。
function bleUnsupported() {
  const e = new Error('该功能需要 Wi-Fi 连接设备');
  e.code = 'BLE_UNSUPPORTED';
  return e;
}

const MORE = '::MORE';   // 6 字节 ASCII（分页标记不用多字节字符，偏移才可靠）

/** 发送命令；若响应被分页，自动按【字节偏移】续拉直至完整。 */
function bleFetch(cmd) {
  // 单次完整尝试：原子锁内"首页 + 全部分页"，期间其他命令排队（防串页）
  const attempt = () => ble.runAtomic(() => ble.rawSend(cmd).then((first) => {
    const text = first.text;
    if (/^410 /.test(text)) throw new Error('410 stale-page');
    if (typeof text !== 'string' || text.indexOf(MORE) < 0) return text;

    const m = /^(\d{3}) ([\s\S]*)$/.exec(text);
    const code = m ? m[1] : '200';
    let body = m ? m[2] : text;
    const hadMore = body.slice(-MORE.length) === MORE;
    if (hadMore) body = body.slice(0, -MORE.length);

    const parts = [body];
    // 固件按 UTF-8 字节分页：offset = 收到的总字节数 - 状态码前缀(4) - 标记(6) - 结尾\n(1)
    let offset = first.bytes - 4 - MORE.length - 1;

    const pull = () => ble.rawSend('PAGE ' + offset).then((seg) => {
      const s = String(seg.text || '');
      if (/^410 /.test(s)) throw new Error('410 stale-page');
      const more = s.slice(-MORE.length) === MORE;
      const segBytes = more ? seg.bytes - MORE.length - 1 : seg.bytes - 1;
      parts.push(more ? s.slice(0, -MORE.length) : s);
      offset += segBytes;
      if (more && parts.length < 30) return pull();
      return code + ' ' + parts.join('');
    });

    return hadMore ? pull() : code + ' ' + parts.join('');
  }));

  // 缓存被清导致的 410（偶发）自动整条重试一次
  return attempt().catch((err) => {
    if (/410|stale-page/.test(String(err && err.message || err))) {
      return attempt().catch((e2) => { throw normalizeBleError(e2); });
    }
    throw normalizeBleError(err);
  });
}

function normalizeBleError(e) {
  if (e && e.code) return e;
  const err = new Error(String(e && e.message || e || '蓝牙请求失败'));
  err.code = 'BLE_ERROR';
  return err;
}


function bleRoute(path, method, params) {
  const rawPath = String(path);
  const qIdx = rawPath.indexOf('?');
  let clean = rawPath.split('?')[0];
  clean = clean.replace(/^\/api\//, '').replace(/^\//, '');

  let qs = params
    ? Object.keys(params)
        .filter((k) => params[k] !== undefined && params[k] !== null)
        .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
        .join('&')
    : '';
  // 路径自带的 query（如 /api/features/door-cancel?enabled=1）不能丢，
  // 丢掉会让这类开关在蓝牙下静默失效。
  if (qIdx >= 0) {
    const extra = rawPath.slice(qIdx + 1);
    qs = qs ? qs + '&' + extra : extra;
  }

  const cmd = (method === 'POST' ? 'POST ' : 'GET ') + clean + (qs ? ' ' + qs : '');

  return bleFetch(cmd).then((text) => {
    const m = /^(\d{3})\s([\s\S]*)$/.exec(text || '');
    if (!m) {
      // 固件层的短错误（ERR xxx / 503 busy 等）
      const err = new Error(String(text || '无响应').replace(/^ERR\s*/, ''));
      err.code = /busy/i.test(text) ? 'BLE_BUSY' : 'BLE_ERROR';
      throw err;
    }
    const code = parseInt(m[1], 10);
    let body = m[2] || '';

    if (body.indexOf('…TRUNC') >= 0) {
      const err = new Error('数据过大，该页面请用 Wi-Fi 连接');
      err.code = 'BLE_TOO_LARGE';
      throw err;
    }

    let data = body;
    if (body && (body[0] === '{' || body[0] === '[')) {
      try { data = JSON.parse(body); } catch (e) { data = body; }
    }

    if (code >= 200 && code < 300) return data;

    if (code === 403 && data && data.error === 'license-required') {
      const e = new Error('设备未激活，请先在「设置 → 设备激活」输入激活码');
      e.code = 'LICENSE_REQUIRED';
      throw e;
    }

    const msg = (data && data.error) ? data.error : ('HTTP ' + code);
    const err = new Error(msg);
    err.code = code === 409 ? 'BLE_UNSUPPORTED' : 'BLE_HTTP_' + code;
    throw err;
  });
}

function probe() {
  if (isDemo()) return Promise.resolve({ ok: true, demo: true });
  if (getMode() === 'ble') {
    if (!ble.isConnected()) return Promise.resolve({ ok: false, error: '蓝牙未连接设备' });
    return ble.ping()
      .then((r) => ({ ok: /^OK/.test(r), ble: true, raw: r }))
      .catch((e) => ({ ok: false, error: e.message }));
  }
  return jget('/api/profile/status').then(() => ({ ok: true })).catch((e) => ({ ok: false, error: e.message }));
}

// ---------- AP 状态 → 主题 ----------
/**
 * ds (dasState) → { theme, word, label, sub }
 * 3/4 自动转向=蓝, 5/6 NOA/FSD=绿, 其余待机=灰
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

// ---------- 演示数据（结构对齐固件 API） ----------
const MOCK = {
  '/api/profile/status': {
    setupMode: false, profile: 1, profileName: 'Model Y · 长续航',
    fwVersion: 'v3.35.3', apState: 5, ds: 5,
  },
  '/api/system/stats': {
    fwVersion: 'v3.35.3', uptime: 38420, freeHeap: 186775,
    canAFrames: 1258034, canBFrames: 887120, canErrors: 0,
    txOk: 4521, txFail: 2, wifiClients: 2,
  },
  '/api/features/status': {
    nag: true, nagMode: 0, s3xy: true, doorCancel: false,
    preheatSupported: true, pedalMapSupported: true, apDriveProfileSupported: true,
    apDriveProfile: false, fsdVisual: false, euUnlock: true,
    continuousAp: false, isaSuppression: true, driverMonitoringDisabled: false,
    visionControl: false, alcEnabled: false, summon: false, tlssc: true,
  },
  '/api/nag/config': {
    enabled: true, method: 0, ignoreApState: false, rightScrollEnabled: true,
    rightScrollIntervalS: 30, rightScrollPattern: 0, tsl9Sequence: 0,
    tsl9Window: false, tsl9InputMode: 0, tsl9RightPeriodic: false,
    tsl9RightPeriodicIntervalS: 30, tsl9LegacyRoute: 0, pauseAtStop: true,
  },
  '/api/nag/stats': { mode: 0, enabled: true, injections: 3842, lastRxAgeMs: 42, torque: 2.1, apActive: true, stoppedGate: false },
  '/api/wifi/status': { ssid: 'P4-CAN-Demo', ip: '192.168.4.1', clients: 2, passwordIsDefault: true },
  '/api/license/status': {
    required: true, activated: true,
    deviceId: 'A1B2C3D4E5F6', deviceCode: 'A1B2-C3D4-E5F6', bootLoaded: true,
  },
  '/api/ota/status': { busy: false, currentVersion: 'v3.35.3', lastResult: 'idle' },
  '/api/smartshift/stats': {
    executionEnabled: false, profileSupported: true, state: 'IDLE', protocol: 'AUTO',
    target: 'NONE', source: 'NONE', reason: 'Disabled',
    config: {
      requireSeatbelt: true, steeringFallback: true, parkSteeringFallback: false, requireSteering: true,
      speedBus: 2, maxSpeedKph: 3, hardCutSpeedKph: 8, cooldownMs: 800,
      obstacleThresholdCm: 120, parkConfirmDeg: 30, driveReverseConfirmDeg: 25, obstacleConfirmDeg: 20,
    },
    engine: { sends: 0, confirmations: 0, failures: 0 },
  },
  '/api/s3xy/stats': { connected: 2, paired: 3, btEnabled: true, autoConnect: true },
  '/api/blinkA/stats': { enabled: true, displayState: 2, dasState: 5, doorCancel: false, noaStabilizationSeconds: 2, cancelPauseSeconds: 30, txMode: 1, delayMs: 0 },
  '/api/country/stats': { countryPreset: 1, mapRegion: 0, txOk: 120, txFail: 0, r79Gate: false },
  '/api/vision-control/stats': { enabled: false, injectionBus: 0, requestState: 'INACTIVE', busName: 'CHASSIS', txOk: 0, txFail: 0 },
  '/api/fsd/stats': { enabled: false, suspendDuringAp: true, values: 0, suspendAp: true, suspendDuringApActive: false, txOk: 0, txFail: 0 },
  '/api/service-mode/stats': { canEnter: true, chinaRestore: false, restoreTxOk: 3, restoreTxFail: 0 },
  '/api/continuous-ap/config': { enabled: false, method: 1 },
  '/api/driver-monitoring/config': { enabled: false },
  '/api/isa-suppression/config': { enabled: true },
  '/api/lab/auto-lane-change/stats': { enabled: false, bus: 1 },
  '/api/ulc/stats': { confirm: false, timing: true, alcOff: false, ulcOff: 'stock', blind: 'stock' },
  '/api/pedalmap/stats': { mode: 'stock', sessionMode: 'stock', txOk: 5, txFail: 0 },
  '/api/preheat/stats': { enabled: false, targetC: 40, active: false, bmsHeating: false },
  '/api/r79/stats': { hw3Enabled: false, bit18Mode: 1, bit19: 1, bit47: 0, txOk: 8921, txFail: 0 },
  '/api/r79/ap-control/stats': { enabled: false, allowManualDriving: false, mode: 0, delaySeconds: 3 },
  '/api/summon/stats': { session: 'IDLE', tlsscEnabled: true, highwayGate: true, noaBlock: false, canState: 'ACTIVE' },
  '/api/researchcapture/stats': { mode: 'SNAPSHOT', preMs: 5000, postMs: 5000, labels: ['A', 'B', 'C', 'D'], captures: 0 },
};

const UNKNOWN = {};
function mockResolve(path, method, params) {
  const clean = path.split('?')[0];
  // POST 更新类：features 做本地变更模拟，其它返回成功
  if (method === 'POST') {
    if (clean === '/api/license/activate') {
      return Object.assign({}, MOCK['/api/license/status'], { activated: true });
    }
    if (clean === '/api/features/s3xy' && params) {
      const b = Object.assign({}, MOCK['/api/features/status']);
      b.s3xy = String(params.enabled) === '1';
      return b;
    }
    if (clean === '/api/features/door-cancel' && params) {
      const b = Object.assign({}, MOCK['/api/features/status']);
      b.doorCancel = String(params.enabled) === '1';
      return b;
    }
    if (clean === '/api/features/ap-drive-profile' && params) {
      const b = Object.assign({}, MOCK['/api/features/status']);
      if (params.enabled !== undefined) b.apDriveProfile = String(params.enabled) === '1';
      return b;
    }
    return { ok: true };
  }
  if (MOCK[clean]) return MOCK[clean];
  return UNKNOWN;
}

module.exports = {
  cachePatch,
  jgetCached,
  getHost, setHost, isDemo, setDemo, baseUrl,
  getMode, setMode,
  jget, jpost, probe, apPresentation, fmtUptime, fmtNum,
  ble,
  DEFAULT_HOST,
};